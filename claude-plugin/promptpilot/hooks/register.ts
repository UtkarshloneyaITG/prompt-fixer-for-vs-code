import type { EngineInterface, Register } from 'claude-code'

// Prompts a person typed or sent. Task notifications, scheduled runs and
// messages from other sessions are never rewritten.
const USER_ORIGINS = new Set(['composer', 'sdk', 'bridge'])

type Reply = { action: 'send'; text: string } | { action: 'pass' } | { action: 'hold'; reason: string }

export const register: Register = (on) => {
  on('prompt.submit', async ($, e, next) => {
    // Slash commands and hidden engine prompts don't take a text rewrite; "!" runs a shell command.
    if (e.command || e.isMeta || !USER_ORIGINS.has(e.origin.kind) || !e.text.trim() || e.text.startsWith('!')) {
      return next(e)
    }

    const reply = await askBridge($, e.text, e.origin.kind)
    if (reply?.action === 'hold') return { drop: reply.reason }
    if (reply?.action === 'send' && reply.text.trim() && reply.text !== e.text) {
      $.ui.toast('PromptPilot corrected your prompt')
      return next({ ...e, text: reply.text })
    }
    return next(e)
  })
}

// Any failure (VS Code closed, extension off, timeout, bad JSON) means "send the original".
async function askBridge($: EngineInterface, text: string, origin: string): Promise<Reply | null> {
  try {
    const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
    if (!home) return null
    const { port, token, id } = JSON.parse(await $.fs.read(`${home}/.promptpilot/bridge.json`))
    if (!Number.isInteger(port) || typeof token !== 'string') return null
    const base = `http://127.0.0.1:${port}/v1`
    const headers = { 'content-type': 'application/json', 'x-promptpilot-token': token }

    // A file left behind by a crashed VS Code may name a port another program now owns:
    // confirm it is our bridge before any prompt text leaves this process.
    const health = await $.http.fetch(`${base}/health`, { headers })
    if (!health.ok || JSON.parse(health.text).id !== id) return null

    const res = await $.http.fetch(`${base}/correct`, { method: 'POST', headers, body: JSON.stringify({ text, origin }) })
    if (!res.ok) return null
    const reply = JSON.parse(res.text) as Reply
    if (reply.action === 'send' && typeof reply.text === 'string') return reply
    if (reply.action === 'hold' && typeof reply.reason === 'string') return reply
    return null
  } catch {
    return null
  }
}
