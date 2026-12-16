// Loopback HTTP endpoint the Claude Code mod calls on every submitted prompt.
// Any failure here answers "pass", which makes the mod send the original prompt.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export type BridgeReply = { action: 'send'; text: string } | { action: 'pass' } | { action: 'hold'; reason: string }
/** "Not ready yet: ask again for this job." Only the mod sees it; it is never a final answer. */
type WaitReply = { action: 'wait'; id: string }

/**
 * Claude Code caps one mod request at 30 s, so one request can't wait for a longer correction.
 * Each prompt becomes a job: a request waits up to `waitMs`, then answers "wait", and the mod
 * asks again (/v1/result) until the answer is ready. A job nobody asks about within `abandonMs`
 * is cancelled: Claude Code has already sent the original prompt.
 */
export interface BridgeTiming {
  waitMs: number
  abandonMs: number
}
const DEFAULT_TIMING: BridgeTiming = { waitMs: 25_000, abandonMs: 35_000 }

interface Job {
  answer: Promise<BridgeReply>
  abort: AbortController
  abandon?: NodeJS.Timeout
}
/** `cwd`: the Claude session's project folder, when the mod could read it (pro mode searches only there). */
export type BridgeHandler = (text: string, origin: string, signal: AbortSignal, cwd?: string) => Promise<BridgeReply>

export interface BridgeInfo {
  port: number
  token: string
  /** Public: the mod checks it via /v1/health before sending prompt text, so a stale file can't send a prompt to some other process on a reused port. */
  id: string
  pid: number
}

/** PromptPilot's folder. PROMPTPILOT_HOME moves it, so test instances never overwrite the real bridge file. */
export const PROMPTPILOT_HOME = process.env.PROMPTPILOT_HOME || join(homedir(), '.promptpilot')
export const BRIDGE_FILE = join(PROMPTPILOT_HOME, 'bridge.json')

/** Whether the bridge file still points at this bridge. */
export function ownsBridgeFile(info: BridgeInfo, file = BRIDGE_FILE): boolean {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).token === info.token
  } catch {
    return false
  }
}
export const TOKEN_HEADER = 'x-promptpilot-token'

export interface Bridge {
  info: BridgeInfo
  close(): Promise<void>
}

export function startBridge(handler: BridgeHandler, maxBodyBytes: () => number, timing = DEFAULT_TIMING): Promise<Bridge> {
  const token = randomBytes(32).toString('hex')
  const id = randomBytes(8).toString('hex')
  const expected = Buffer.from(token)
  const jobs = new Map<string, Job>()

  /** Waits up to `waitMs` for the job: its answer, or "wait" with the timer that cancels it if nobody returns. */
  async function waitFor(jobId: string, job: Job, res: ServerResponse): Promise<BridgeReply | WaitReply> {
    clearTimeout(job.abandon)
    let timer: NodeJS.Timeout | undefined
    const pending = new Promise<'wait'>((r) => (timer = setTimeout(() => r('wait'), timing.waitMs)))
    const result = await Promise.race([job.answer, pending])
    clearTimeout(timer)
    if (result !== 'wait' && !res.destroyed) {
      jobs.delete(jobId)
      return result
    }
    job.abandon = setTimeout(() => {
      job.abort.abort()
      jobs.delete(jobId)
    }, timing.abandonMs)
    return { action: 'wait', id: jobId }
  }

  const server = createServer((req, res) => {
    route(req, res).catch(() => reply(res, 200, { action: 'pass' }))
  })

  async function route(req: IncomingMessage, res: ServerResponse) {
    const port = (server.address() as { port: number }).port
    // Browsers always send Origin on cross-site POSTs; a foreign Host means DNS rebinding.
    if (req.headers.origin !== undefined || !isLoopbackHost(req.headers.host, port)) return reply(res, 403, { error: 'forbidden' })
    const given = Buffer.from(String(req.headers[TOKEN_HEADER] ?? ''))
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(res, 401, { error: 'unauthorized' })

    if (req.method === 'GET' && req.url === '/v1/health') return reply(res, 200, { ok: true, id })
    if (req.method === 'GET' && req.url?.startsWith('/v1/result?')) {
      const jobId = new URLSearchParams(req.url.slice('/v1/result?'.length)).get('id') ?? ''
      const job = jobs.get(jobId)
      return reply(res, 200, job ? await waitFor(jobId, job, res) : { action: 'pass' })
    }
    if (req.method !== 'POST' || req.url !== '/v1/correct') return reply(res, 404, { error: 'not found' })

    const body = await readBody(req, maxBodyBytes() * 2 + 4096)
    if (body === null) return reply(res, 413, { error: 'too large' })

    let parsed: { text?: unknown; origin?: unknown; cwd?: unknown }
    try {
      parsed = JSON.parse(body)
    } catch {
      return reply(res, 400, { error: 'bad json' })
    }
    if (typeof parsed.text !== 'string') return reply(res, 400, { error: 'text required' })

    const abort = new AbortController()
    const job: Job = {
      abort,
      answer: handler(parsed.text, String(parsed.origin ?? 'unknown'), abort.signal, typeof parsed.cwd === 'string' ? parsed.cwd : undefined).catch((): BridgeReply => ({ action: 'pass' })),
    }
    const jobId = randomBytes(12).toString('hex')
    jobs.set(jobId, job)
    reply(res, 200, await waitFor(jobId, job, res))
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      resolve({
        info: { port, token, id, pid: process.pid },
        close: () => new Promise((done) => {
          for (const job of jobs.values()) {
            clearTimeout(job.abandon)
            job.abort.abort()
          }
          jobs.clear()
          server.closeAllConnections()
          server.close(() => done())
        }),
      })
    })
  })
}

function isLoopbackHost(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

function reply(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    // Past the limit keep draining but stop buffering, so the 413 still reaches the caller.
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= limit) chunks.push(c)
    })
    req.on('end', () => resolve(size > limit ? null : Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function writeBridgeFile(info: BridgeInfo, file = BRIDGE_FILE) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(info), { mode: 0o600 })
}

/** Removes the file only if it still points at this bridge; another window may own it now. */
export function removeBridgeFile(info: BridgeInfo, file = BRIDGE_FILE) {
  if (ownsBridgeFile(info, file)) rmSync(file, { force: true })
}
