import { expect, mock, test, type TestBody } from 'claude-code/testing'

const BRIDGE = JSON.stringify({ port: 4321, token: 't0ken', id: 'b1', pid: 1 })

// Stands in for Claude Code: what reaches the bottom of the chain is what gets sent.
// `fetched` records only the calls that carry prompt text.
function engine(on: Parameters<TestBody>[1], bridgeReply: (body: { text: string }) => unknown, healthId = 'b1') {
  const sent: string[] = []
  const toasts: string[] = []
  const fetched: { url: string; headers?: Record<string, string> }[] = []
  mock.env(on, { HOME: '/home/dev' })
  on('fs.read', ($, e) => ({ value: /[\\/]\.promptpilot[\\/]bridge\.json$/.test(e.path) ? BRIDGE : '' }))
  on('http.fetch', ($, e) => {
    if (e.url.endsWith('/v1/health')) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ ok: true, id: healthId }) } }
    fetched.push({ url: e.url, headers: e.init?.headers })
    const body = bridgeReply(JSON.parse(e.init?.body ?? '{}'))
    if (body instanceof Error) return { deny: body.message }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', ($, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  return { sent, toasts, fetched }
}

test('a typed prompt is replaced by the corrected text', async ($, on) => {
  const { sent, toasts, fetched } = engine(on, (b) => ({ action: 'send', text: b.text.replace('teh', 'the') }))
  const result = await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })

  expect(sent).toEqual(['fix the bug'])
  expect(result).toMatchObject({ text: 'fix the bug' })
  expect(fetched[0]?.url).toBe('http://127.0.0.1:4321/v1/correct')
  expect(fetched[0]?.headers?.['x-promptpilot-token']).toBe('t0ken')
  expect(toasts).toEqual(['PromptPilot corrected your prompt'])
})

test('prompts from the VS Code panel (sdk origin) are corrected too', async ($, on) => {
  const { sent } = engine(on, () => ({ action: 'send', text: 'Fixed.' }))
  await $.prompt.submit({ text: 'fixd', origin: { kind: 'sdk' }, wait: false })
  expect(sent).toEqual(['Fixed.'])
})

test('"pass" sends the original exactly once', async ($, on) => {
  const { sent, toasts } = engine(on, () => ({ action: 'pass' }))
  await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })
  expect(sent).toEqual(['fix teh bug'])
  expect(toasts).toEqual([])
})

test('an unreachable bridge sends the original', async ($, on) => {
  const { sent } = engine(on, () => new Error('connection refused'))
  await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })
  expect(sent).toEqual(['fix teh bug'])
})

test('a stale bridge file never receives prompt text', async ($, on) => {
  const { sent, fetched } = engine(on, () => ({ action: 'send', text: 'WRONG' }), 'someone-else')
  await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })
  expect(fetched).toEqual([])
  expect(sent).toEqual(['fix teh bug'])
})

test('a malformed bridge reply sends the original', async ($, on) => {
  const { sent } = engine(on, () => ({ action: 'send', text: 42 }))
  await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })
  expect(sent).toEqual(['fix teh bug'])
})

test('"hold" drops the prompt and sends nothing', async ($, on) => {
  const { sent } = engine(on, () => ({ action: 'hold', reason: 'Edit and resend' }))
  const result = await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })
  expect(sent).toEqual([])
  expect(result).toMatchObject({ drop: 'Edit and resend' })
})

test('machine-made prompts are never sent to the bridge', async ($, on) => {
  const { sent, fetched } = engine(on, () => ({ action: 'send', text: 'WRONG' }))
  await $.prompt.submit({ text: 'task finished', origin: { kind: 'task-notification' }, wait: false })
  await $.prompt.submit({ text: 'loop tick', origin: { kind: 'scheduled-trigger' }, wait: false })
  await $.prompt.submit({ text: '!ls -la', origin: { kind: 'composer' }, wait: false })
  expect(sent).toEqual(['task finished', 'loop tick', '!ls -la'])
  expect(fetched).toEqual([])
})
