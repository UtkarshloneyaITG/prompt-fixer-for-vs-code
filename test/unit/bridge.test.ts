import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { removeBridgeFile, startBridge, writeBridgeFile, type Bridge, type BridgeHandler } from '../../src/bridge/server'

let bridge: Bridge | undefined
afterEach(async () => {
  await bridge?.close()
  bridge = undefined
})

function call(port: number, opts: { path?: string; method?: string; token?: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1', port, path: opts.path ?? '/v1/correct', method: opts.method ?? 'POST',
        headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-promptpilot-token': opts.token } : {}), ...opts.headers },
      },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }))
      },
    )
    req.on('error', reject)
    req.end(opts.body)
  })
}

async function start(handler: BridgeHandler, maxBytes = 1000, timing?: { waitMs: number; abandonMs: number }) {
  bridge = await startBridge(handler, () => maxBytes, timing)
  return bridge.info
}

describe('bridge: corrections slower than one request', () => {
  // Claude Code caps one mod request at 30 s; longer limits work by asking again for the same job.
  const timing = { waitMs: 40, abandonMs: 150 }
  const slow = (ms: number): BridgeHandler => async (text) => {
    await new Promise((r) => setTimeout(r, ms))
    return { action: 'send', text: `${text}!` }
  }

  it('answers "wait" with a job id, then the result when asked again', async () => {
    const { port, token } = await start(slow(100), 1000, timing)
    const first = await call(port, { token, body: '{"text":"hi"}' })
    expect(first.body).toEqual({ action: 'wait', id: expect.any(String) })
    let r = first
    for (let i = 0; i < 10 && r.body.action === 'wait'; i++) {
      r = await call(port, { token, method: 'GET', path: `/v1/result?id=${first.body.id}` })
    }
    expect(r.body).toEqual({ action: 'send', text: 'hi!' })
  })

  it('answers directly when the correction is fast', async () => {
    const { port, token } = await start(slow(5), 1000, timing)
    expect((await call(port, { token, body: '{"text":"hi"}' })).body).toEqual({ action: 'send', text: 'hi!' })
  })

  it('passes on an unknown job id', async () => {
    const { port, token } = await start(slow(5), 1000, timing)
    expect((await call(port, { token, method: 'GET', path: '/v1/result?id=nope' })).body).toEqual({ action: 'pass' })
  })

  it('cancels a job nobody comes back for', async () => {
    let aborted = false
    const { port, token } = await start(async (_t, _o, signal) => {
      await new Promise((r) => signal.addEventListener('abort', r))
      aborted = true
      return { action: 'pass' }
    }, 1000, timing)
    expect((await call(port, { token, body: '{"text":"hi"}' })).body.action).toBe('wait')
    await new Promise((r) => setTimeout(r, 300))
    expect(aborted).toBe(true)
  })
})

describe('bridge', () => {
  it('returns the handler reply for an authorised request', async () => {
    const { port, token } = await start(async (text) => ({ action: 'send', text: text.toUpperCase() }))
    const r = await call(port, { token, body: JSON.stringify({ text: 'hi', origin: 'composer' }) })
    expect(r).toEqual({ status: 200, body: { action: 'send', text: 'HI' } })
  })

  it('passes the Claude session folder to the handler when the mod sends one', async () => {
    const seen: (string | undefined)[] = []
    const { port, token } = await start(async (_t, _o, _s, cwd) => (seen.push(cwd), { action: 'pass' }))
    await call(port, { token, body: JSON.stringify({ text: 'hi', origin: 'composer', cwd: 'd:/app' }) })
    await call(port, { token, body: JSON.stringify({ text: 'hi', origin: 'composer' }) })
    await call(port, { token, body: JSON.stringify({ text: 'hi', origin: 'composer', cwd: 42 }) })
    expect(seen).toEqual(['d:/app', undefined, undefined])
  })

  it('rejects a missing or wrong token', async () => {
    const { port } = await start(async () => ({ action: 'pass' }))
    expect((await call(port, { body: '{"text":"x"}' })).status).toBe(401)
    expect((await call(port, { token: 'f'.repeat(64), body: '{"text":"x"}' })).status).toBe(401)
  })

  it('rejects browser requests and foreign Host headers', async () => {
    const { port, token } = await start(async () => ({ action: 'pass' }))
    expect((await call(port, { token, headers: { origin: 'https://evil.example' }, body: '{"text":"x"}' })).status).toBe(403)
    expect((await call(port, { token, headers: { host: `evil.example:${port}` }, body: '{"text":"x"}' })).status).toBe(403)
  })

  it('rejects oversized bodies', async () => {
    const { port, token } = await start(async () => ({ action: 'pass' }), 100)
    expect((await call(port, { token, body: JSON.stringify({ text: 'x'.repeat(10000) }) })).status).toBe(413)
  })

  it('answers "pass" when the handler throws', async () => {
    const { port, token } = await start(async () => {
      throw new Error('boom')
    })
    expect((await call(port, { token, body: '{"text":"x"}' })).body).toEqual({ action: 'pass' })
  })

  it('handles concurrent submissions independently', async () => {
    const { port, token } = await start(async (text) => {
      await new Promise((r) => setTimeout(r, text === 'slow' ? 60 : 5))
      return { action: 'send', text: `${text}!` }
    })
    const [a, b] = await Promise.all([
      call(port, { token, body: '{"text":"slow"}' }),
      call(port, { token, body: '{"text":"fast"}' }),
    ])
    expect([a.body.text, b.body.text]).toEqual(['slow!', 'fast!'])
  })

  it('serves a health check', async () => {
    const { port, token } = await start(async () => ({ action: 'pass' }))
    expect(await call(port, { token, method: 'GET', path: '/v1/health' })).toEqual({ status: 200, body: { ok: true, id: bridge!.info.id } })
  })

  it('only removes the bridge file it wrote', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'pp-')), 'bridge.json')
    const mine = await start(async () => ({ action: 'pass' }))
    const other = { port: 1, token: 'other', id: 'x', pid: 2 }
    writeBridgeFile(mine, file)
    writeBridgeFile(other, file)
    removeBridgeFile(mine, file)
    expect(JSON.parse(readFileSync(file, 'utf8')).token).toBe('other')
    removeBridgeFile(other, file)
    expect(existsSync(file)).toBe(false)
  })
})
