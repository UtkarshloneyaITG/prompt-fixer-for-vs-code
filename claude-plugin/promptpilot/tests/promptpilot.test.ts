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

test('the session project folder is sent with the prompt so the right project is searched', async ($, on) => {
  const bodies: { cwd?: string }[] = []
  on('session.root', () => ({ value: 'd:/work/app' }))
  engine(on, (b) => (bodies.push(b), { action: 'pass' }))
  await $.prompt.submit({ text: 'login is broken', origin: { kind: 'composer' }, wait: false })
  expect(bodies[0]?.cwd).toBe('d:/work/app')
})

test('prompts from the VS Code panel (sdk origin) are corrected too', async ($, on) => {
  const { sent } = engine(on, () => ({ action: 'send', text: 'Fixed.' }))
  await $.prompt.submit({ text: 'fixd', origin: { kind: 'sdk' }, wait: false })
  expect(sent).toEqual(['Fixed.'])
})

test('a slow correction is collected by asking again', async ($, on) => {
  const sent: string[] = []
  const polls: string[] = []
  mock.env(on, { HOME: '/home/dev' })
  on('fs.read', ($, e) => ({ value: /[\\/]\.promptpilot[\\/]bridge\.json$/.test(e.path) ? BRIDGE : '' }))
  on('http.fetch', ($, e) => {
    const json = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } })
    if (e.url.endsWith('/v1/health')) return json({ ok: true, id: 'b1' })
    if (e.url.endsWith('/v1/correct')) return json({ action: 'wait', id: 'job1' })
    polls.push(e.url)
    return json(polls.length < 2 ? { action: 'wait', id: 'job1' } : { action: 'send', text: 'Fix the bug.' })
  })
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', ($, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })
  expect(polls).toEqual(['http://127.0.0.1:4321/v1/result?id=job1', 'http://127.0.0.1:4321/v1/result?id=job1'])
  expect(sent).toEqual(['Fix the bug.'])
})

test('gives up after five rounds and sends the original once', async ($, on) => {
  const { sent } = engine(on, () => ({ action: 'wait', id: 'job1' }))
  await $.prompt.submit({ text: 'fix teh bug', origin: { kind: 'composer' }, wait: false })
  expect(sent).toEqual(['fix teh bug'])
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

test('an attached image stays attached when the text is corrected', async ($, on) => {
  const received: { text: string; attachments?: readonly unknown[] }[] = []
  mock.env(on, { HOME: '/home/dev' })
  on('fs.read', ($, e) => ({ value: /[\\/]\.promptpilot[\\/]bridge\.json$/.test(e.path) ? BRIDGE : '' }))
  on('http.fetch', ($, e) => {
    const json = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } })
    if (e.url.endsWith('/v1/health')) return json({ ok: true, id: 'b1' })
    return json({ action: 'send', text: 'Fix the layout in [Image #1].' })
  })
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', ($, e) => {
    received.push({ text: e.text, attachments: e.attachments })
    return { text: e.text }
  })
  const image = { type: 'image', mediaType: 'image/png', id: 'img1' } as const
  await $.prompt.submit({ text: 'fix teh layout in [Image #1]', attachments: [image], origin: { kind: 'composer' }, wait: false })
  expect(received).toEqual([{ text: 'Fix the layout in [Image #1].', attachments: [image] }])
})

test('an image with no text is passed straight through', async ($, on) => {
  const { sent, fetched } = engine(on, () => ({ action: 'send', text: 'WRONG' }))
  await $.prompt.submit({ text: '', attachments: [{ type: 'image', id: 'img1' }], origin: { kind: 'composer' }, wait: false })
  expect(fetched).toEqual([])
  expect(sent).toEqual([''])
})

test('machine-made prompts are never sent to the bridge', async ($, on) => {
  const { sent, fetched } = engine(on, () => ({ action: 'send', text: 'WRONG' }))
  await $.prompt.submit({ text: 'task finished', origin: { kind: 'task-notification' }, wait: false })
  await $.prompt.submit({ text: 'loop tick', origin: { kind: 'scheduled-trigger' }, wait: false })
  await $.prompt.submit({ text: '!ls -la', origin: { kind: 'composer' }, wait: false })
  expect(sent).toEqual(['task finished', 'loop tick', '!ls -la'])
  expect(fetched).toEqual([])
})
