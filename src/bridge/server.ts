// Loopback HTTP endpoint the Claude Code mod calls on every submitted prompt.
// Any failure here answers "pass", which makes the mod send the original prompt.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export type BridgeReply = { action: 'send'; text: string } | { action: 'pass' } | { action: 'hold'; reason: string }
export type BridgeHandler = (text: string, origin: string, signal: AbortSignal) => Promise<BridgeReply>

export interface BridgeInfo {
  port: number
  token: string
  /** Public: the mod checks it via /v1/health before sending prompt text, so a stale file can't send a prompt to some other process on a reused port. */
  id: string
  pid: number
}

export const BRIDGE_FILE = join(homedir(), '.promptpilot', 'bridge.json')
export const TOKEN_HEADER = 'x-promptpilot-token'

export interface Bridge {
  info: BridgeInfo
  close(): Promise<void>
}

export function startBridge(handler: BridgeHandler, maxBodyBytes: () => number): Promise<Bridge> {
  const token = randomBytes(32).toString('hex')
  const id = randomBytes(8).toString('hex')
  const expected = Buffer.from(token)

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
    if (req.method !== 'POST' || req.url !== '/v1/correct') return reply(res, 404, { error: 'not found' })

    const body = await readBody(req, maxBodyBytes() * 2 + 4096)
    if (body === null) return reply(res, 413, { error: 'too large' })

    let parsed: { text?: unknown; origin?: unknown }
    try {
      parsed = JSON.parse(body)
    } catch {
      return reply(res, 400, { error: 'bad json' })
    }
    if (typeof parsed.text !== 'string') return reply(res, 400, { error: 'text required' })

    // The mod gives up after its fetch limit; stop working on an answer nobody will read.
    const abort = new AbortController()
    res.on('close', () => abort.abort())
    const answer = await handler(parsed.text, String(parsed.origin ?? 'unknown'), abort.signal).catch((): BridgeReply => ({ action: 'pass' }))
    reply(res, 200, answer)
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      resolve({
        info: { port, token, id, pid: process.pid },
        close: () => new Promise((done) => {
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
  try {
    if (JSON.parse(readFileSync(file, 'utf8')).token === info.token) rmSync(file)
  } catch {
    // Missing or unreadable: nothing of ours to remove.
  }
}
