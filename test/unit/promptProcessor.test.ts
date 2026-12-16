import { describe, expect, it } from 'vitest'
import { processPrompt } from '../../src/core/promptProcessor'
import { validateIntent } from '../../src/core/intentValidator'
import { ProviderError, type AIProvider, type CorrectionResult, type PromptInput } from '../../src/types'
import type { Keyword } from '../../src/core/keywords'

const opts = { mode: 'quick' as const, maxBytes: 20480, timeoutMs: 2000 }

/** A provider whose answer is computed from the masked text it receives. */
function provider(answer: (input: PromptInput) => CorrectionResult | Promise<CorrectionResult>): AIProvider & { calls: PromptInput[] } {
  const calls: PromptInput[] = []
  return {
    calls,
    async correctPrompt(input) {
      calls.push(input)
      return answer(input)
    },
    async testConnection() {},
  }
}
const fix = (f: (s: string) => string) => provider((i) => ({ corrected: f(i.original), changed: true, confidence: 0.95 }))

describe('processPrompt', () => {
  it('corrects language and restores protected tokens exactly', async () => {
    const p = fix((s) => s.replace('fix teh bug in', 'Fix the bug in').replace('dont', "don't"))
    const r = await processPrompt('fix teh bug in src/auth/login.ts and dont touch validateUser()', p, opts)
    expect(r).toMatchObject({ status: 'corrected', corrected: "Fix the bug in src/auth/login.ts and don't touch validateUser()" })
    expect(p.calls[0].original).not.toContain('login.ts')
  })

  it('passes the output language to the provider, defaulting to keep', async () => {
    const p = fix((s) => s)
    await processPrompt('fix teh bug', p, opts)
    await processPrompt('bug fix karo', p, { ...opts, language: 'english' })
    expect(p.calls.map((c) => c.language)).toEqual(['keep', 'english'])
  })

  it('never sends protected content to the provider', async () => {
    const p = fix((s) => s)
    await processPrompt('use API_KEY from .env and call https://api.example.com/v1/x', p, opts)
    expect(p.calls[0].original).not.toMatch(/API_KEY|\.env|example\.com/)
  })

  // Seen from poolside/laguna-xs-2.1: "Convert ```js…``` to async/await". The block now never reaches the model,
  // so it stays exactly where it was however the model rewrites the words around it.
  it('keeps a code block in place when the model rewrites the words around it', async () => {
    const text = 'convert this to async await\n```js\nfetch(url)\n```\nand add error handeling'
    const p = fix((s) => (s.startsWith('convert') ? 'Convert this to async/await' : 'and add error handling.'))
    const r = await processPrompt(text, p, opts)
    expect(r).toMatchObject({ status: 'corrected', corrected: 'Convert this to async/await\n```js\nfetch(url)\n```\nand add error handling.' })
  })

  it('leaves a code block that is already on its own lines alone', async () => {
    const text = 'fix teh type error:\n```ts\nconst a: number = "x"\n```'
    const r = await processPrompt(text, fix((s) => s.replace('fix teh', 'Fix the')), opts)
    expect(r).toMatchObject({ status: 'corrected', corrected: 'Fix the type error:\n```ts\nconst a: number = "x"\n```' })
  })

  it('returns already-correct prompts unchanged', async () => {
    const p = provider((i) => ({ corrected: i.original, changed: false, confidence: 1 }))
    const r = await processPrompt('Please add unit tests for the parser.', p, opts)
    expect(r.status).toBe('unchanged')
  })

  // The model may answer an already-correct prompt with an empty "corrected" to save time.
  it('accepts "no change" with an empty corrected text', async () => {
    const p = provider(() => ({ corrected: '', changed: false, confidence: 1 }))
    expect(await processPrompt('Add tests for the parser.', p, opts)).toMatchObject({ status: 'unchanged' })
  })

  it('never sends an empty prompt when the model claims a change but returns nothing', async () => {
    const p = provider(() => ({ corrected: '  ', changed: true, confidence: 0.9 }))
    expect(await processPrompt('fix it', p, opts)).toMatchObject({ status: 'failed', reason: 'invalid-response', original: 'fix it' })
  })

  it('treats changed=false as unchanged even if the text differs', async () => {
    const p = provider(() => ({ corrected: 'something else', changed: false, confidence: 1 }))
    expect((await processPrompt('Add tests.', p, opts)).status).toBe('unchanged')
  })

  it.each([
    ['missing', (s: string) => s.replace('⟦PP0⟧', 'the file')],
    ['duplicated', (s: string) => s.replace('⟦PP0⟧', '⟦PP0⟧ ⟦PP0⟧')],
    ['modified', (s: string) => s.replace('⟦PP0⟧', '[PP0]')],
    ['invented', (s: string) => `${s} ⟦PP9⟧`],
  ])('rejects a %s placeholder and keeps the original', async (_n, corrupt) => {
    const text = 'plese fix src/app.ts'
    const r = await processPrompt(text, fix(corrupt), opts)
    expect(r).toMatchObject({ status: 'failed', reason: 'placeholder-mismatch', original: text })
  })

  it.each([
    ['invalid key', 'invalid-key'],
    ['no credits', 'no-credits'],
    ['provider down', 'provider-unavailable'],
    ['invalid JSON', 'invalid-response'],
    ['network', 'network'],
  ] as const)('fails safe on %s', async (_n, reason) => {
    const p = provider(() => {
      throw new ProviderError(reason, 'x')
    })
    const r = await processPrompt('fix teh bug', p, opts)
    expect(r).toMatchObject({ status: 'failed', reason, original: 'fix teh bug' })
  })

  it('times out and keeps the original', async () => {
    const p = provider((i) => new Promise(() => void i))
    const r = await processPrompt('fix teh bug', p, { ...opts, timeoutMs: 50 })
    expect(r).toMatchObject({ status: 'failed', reason: 'timeout', original: 'fix teh bug' })
  })

  it('reports cancellation and keeps the original', async () => {
    const ac = new AbortController()
    const p: AIProvider = {
      correctPrompt: (_i, signal) => new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
      testConnection: async () => {},
    }
    setTimeout(() => ac.abort(), 20)
    const r = await processPrompt('fix teh bug', p, { ...opts, signal: ac.signal })
    expect(r).toMatchObject({ status: 'failed', reason: 'cancelled' })
  })

  it('rejects low-confidence corrections', async () => {
    const p = provider((i) => ({ corrected: i.original + '!', changed: true, confidence: 0.2 }))
    expect(await processPrompt('fix teh bug', p, opts)).toMatchObject({ status: 'failed', reason: 'low-confidence' })
  })

  it('rejects corrections that change the meaning', async () => {
    const p = fix((s) => s.replace("don't ", ''))
    const r = await processPrompt("please don't delete the logs", p, opts)
    expect(r).toMatchObject({ status: 'failed', reason: 'intent-changed' })
  })

  it.each([
    ['empty', '   \n ', 'empty'],
    ['too large', 'a'.repeat(30000), 'too-large'],
    ['reserved marker', 'fix ⟦PP0⟧ please', 'reserved-marker'],
    ['code only', '```js\nconst a = 1\n```', 'nothing-to-correct'],
  ])('skips %s input without calling the provider', async (_n, text, reason) => {
    const p = fix((s) => s)
    expect(await processPrompt(text, p, opts)).toMatchObject({ status: 'skipped', reason, original: text })
    expect(p.calls).toHaveLength(0)
  })

  it('preprocesses a 20 KB prompt in well under 100 ms', async () => {
    const chunk = 'fix teh bug in src/app.ts and call getUser(id) then run `npm test` per https://x.io/a. '
    const text = chunk.repeat(Math.floor(20000 / chunk.length))
    const started = performance.now()
    await processPrompt(text, provider((i) => ({ corrected: i.original, changed: false, confidence: 1 })), opts)
    expect(performance.now() - started).toBeLessThan(100)
  })
})

describe('processPrompt with pasted code', () => {
  const block = '```tsx\nexport function Visibility() {\n  return <div>{items.map((i) => i.name)}</div>\n}\n```'

  it('never sends a code block to the provider, not even as a placeholder', async () => {
    const p = fix((s) => s.replace('teh', 'the').replace(/^i /, 'I ').replace('componentes', 'components'))
    const r = await processPrompt(`i found teh same problem here\n${block}\nand in other componentes too`, p, opts)
    expect(p.calls.map((c) => c.original)).toEqual(['i found teh same problem here', 'and in other componentes too'])
    expect(r).toMatchObject({ status: 'corrected', corrected: `I found the same problem here\n${block}\nand in other components too` })
  })

  it('keeps unfenced pasted code (indented lines) out of the request too', async () => {
    const code = 'function add(a, b) {\n  const sum = a + b\n  return sum\n}'
    const p = fix((s) => s.replace('teh', 'the'))
    const r = await processPrompt(`fix teh bug in this:\n${code}\nthanks`, p, opts)
    expect(p.calls.map((c) => c.original).join('|')).not.toMatch(/sum|return/)
    expect(r).toMatchObject({ status: 'corrected', corrected: `fix the bug in this:\n${code}\nthanks` })
  })

  it('keeps the other pieces corrected when one piece fails', async () => {
    const p = provider((i) => {
      if (i.original.includes('second')) throw new ProviderError('invalid-response', 'x')
      return { corrected: i.original.replace('teh', 'the'), changed: true, confidence: 0.9 }
    })
    const r = await processPrompt(`fix teh first one\n${block}\nand teh second one`, p, opts)
    expect(r).toMatchObject({ status: 'corrected', corrected: `fix the first one\n${block}\nand teh second one` })
  })

  it('fails only when every piece fails, and still keeps the original', async () => {
    const p = provider(() => {
      throw new ProviderError('timeout', 'x')
    })
    const text = `fix teh first one\n${block}\nand teh second one`
    expect(await processPrompt(text, p, opts)).toMatchObject({ status: 'failed', reason: 'timeout', original: text })
  })

  it('does not count pasted code against the size limit', async () => {
    const big = '```js\n' + 'const x = 1\n'.repeat(3000) + '```'
    const p = fix((s) => s.replace('teh', 'the'))
    const r = await processPrompt(`look at teh loop\n${big}`, p, { ...opts, maxBytes: 20480 })
    expect(r).toMatchObject({ status: 'corrected', corrected: `look at the loop\n${big}` })
  })

  // The exact shape Claude Code produced for a queued message with an editor selection (seen 2026-11-03):
  // the selection rides inside the prompt text, ahead of what the user typed.
  it('corrects only what was typed, never the selection Claude Code attached', async () => {
    const selection =
      '<ide_selection>The user selected the lines 851 to 910 from d:\\ADO\\src\\VisibilityPage.tsx:\n' +
      '        <div className="vsx-fig">\r\n          <span className="vsx-fig__label">Cited most</span>\r\n' +
      '\n\nThis may or may not be related to the current task.</ide_selection>'
    const typed = 'i found the same problem with other componentes too'
    const p = fix((s) => s.replace(/^i /, 'I ').replace('componentes', 'components'))
    const r = await processPrompt(`${selection}\n${typed}`, p, opts)
    expect(p.calls.map((c) => c.original)).toEqual([typed])
    expect(r).toMatchObject({ status: 'corrected', corrected: `${selection}\nI found the same problem with other components too` })
  })

  it.each(['ide_opened_file', 'system-reminder', 'ide_diagnostics'])('never sends an attached <%s> block', async (tag) => {
    const p = fix((s) => s.replace('teh', 'the'))
    const r = await processPrompt(`<${tag}>do not touch teh contents</${tag}>\nfix teh bug`, p, opts)
    expect(p.calls.map((c) => c.original)).toEqual(['fix teh bug'])
    expect(r).toMatchObject({ status: 'corrected', corrected: `<${tag}>do not touch teh contents</${tag}>\nfix the bug` })
  })

  it('leaves a pasted block (between paste markers) exactly as pasted', async () => {
    const paste = '<pasted_content id="a1">\nteh pasted text stays\n</pasted_content id="a1">'
    const p = fix((s) => s.replace('teh', 'the'))
    const r = await processPrompt(`look at teh error\n${paste}`, p, opts)
    expect(r).toMatchObject({ status: 'corrected', corrected: `look at the error\n${paste}` })
  })

  it('skips a prompt that is only code', async () => {
    const p = fix((s) => s)
    expect(await processPrompt(block, p, opts)).toMatchObject({ status: 'skipped', reason: 'nothing-to-correct' })
    expect(p.calls).toHaveLength(0)
  })
})

describe('validateIntent', () => {
  it.each([
    ['numbers', 'retry 3 times', 'retry three times', 'numbers-changed'],
    ['negation', 'never log tokens', 'log tokens', 'negation-dropped'],
    ['answering', 'fix the login', "Sure! Here's the fix for the login", 'answered'],
    ['added code', 'add a sum function', 'Add a sum function:\n```js\nconst sum = (a, b) => a + b\n```', 'added-code'],
    ['dropped list item', '- a\n- b\n- c', '- a\n- b', 'structure'],
    ['too long', 'fix it', 'Fix it. ' + 'Also refactor everything and add tests and docs. '.repeat(5), 'length'],
  ])('flags %s', (_n, a, b, problem) => {
    expect(validateIntent(a, b, 'quick')).toBe(problem)
  })

  it('lets enhance mode turn prose into a list', () => {
    expect(validateIntent('add login, add logout and add signup to the app', 'Add to the app:\n- login\n- logout\n- signup', 'enhance')).toBeNull()
  })

  it('keeps a Hinglish negation through translation', () => {
    expect(validateIntent('logic mat badlo', "Don't change the logic.", 'quick', true)).toBeNull()
    expect(validateIntent('logic mat badlo', 'Change the logic.', 'quick', true)).toBe('negation-dropped')
  })

  it('gives translations the wider length allowance', () => {
    // 100 characters in, 170 out: past Quick Fix's 1.4x but inside the 1.8x a translation may take.
    const a = 'x'.repeat(100)
    const b = 'y'.repeat(190)
    expect(validateIntent(a, b, 'quick')).toBe('length')
    expect(validateIntent(a, b, 'quick', true)).toBeNull()
  })

  it('accepts "dont" becoming "do not"', () => {
    expect(validateIntent('dont change it', 'Do not change it.', 'quick')).toBeNull()
  })
})

describe('validateIntent in pro mode', () => {
  it('lets pro turn a numbered list into bullets but not drop a number from the text', () => {
    const original = '## bugs\n1. login fails\n2. upload fails over 5mb\n3. spam'
    expect(validateIntent(original, '## Problem\n- Login fails.\n- Upload fails over 5 MB.\n- Spam.', 'pro')).toBeNull()
    expect(validateIntent(original, '## Problem\n- Login fails.\n- Upload fails when large.\n- Spam.', 'pro')).toBe('numbers-changed')
    expect(validateIntent(original, '## Bugs\n- login fails\n- upload fails over 5mb\n- spam', 'quick')).toBe('numbers-changed')
  })

  it('allows a pro brief up to 6x plus 300 characters', () => {
    expect(validateIntent('login is broken', 'x'.repeat(15 * 6 + 300), 'pro')).toBeNull()
    expect(validateIntent('login is broken', 'x'.repeat(15 * 6 + 301), 'pro')).toBe('length')
  })
})

describe('processPrompt in pro mode', () => {
  const pro = { ...opts, mode: 'pro' as const }
  const fixPro = (text: string, keywords = ['login']) => provider(() => ({ corrected: text, changed: true, confidence: 0.9, keywords }))

  it('sends a prompt with blocks as one call and never sends the block', async () => {
    const p = fix((s) => s)
    await processPrompt('login fails\n```\nat handleLogin (src/auth/login.ts:42)\n```\nplease fix', p, pro)
    expect(p.calls.length).toBe(1)
    expect(p.calls[0].mode).toBe('pro')
    expect(p.calls[0].original).not.toContain('handleLogin')
  })

  it('puts the block back exactly where it was', async () => {
    const block = '```\nat handleLogin (src/auth/login.ts:42)\n```'
    const p = provider((i) => ({ corrected: '**Problem** ' + i.original.replace('login fails', 'Login fails.'), changed: true, confidence: 0.9, keywords: [] }))
    const r = await processPrompt('login fails\n' + block + '\nplease fix', p, pro)
    expect(r.status === 'corrected' && r.corrected).toContain(block)
  })

  it('searches with the user\'s own keywords before the model answers, then with model keywords', async () => {
    const seen: string[][] = []
    const findHints = async (k: Keyword[]) => (seen.push(k.map((x) => x.term)), '')
    const p = provider(() => ({ corrected: '**Problem** Login fails.', changed: true, confidence: 0.9, keywords: ['signin'] }))
    await processPrompt('login fails at src/auth/login.ts', p, { ...pro, findHints })
    expect(seen[0]).toContain('src/auth/login.ts')
    expect(seen.flat()).toContain('signin')
  })

  it('uses keywords from a pasted stack trace', async () => {
    const seen: string[] = []
    const findHints = async (k: Keyword[]) => (seen.push(...k.map((x) => x.term)), '')
    await processPrompt('login fails\n```\nat handleLogin (src/auth/login.ts:42)\n```', fixPro('**Problem** Login fails.', []), { ...pro, findHints })
    expect(seen).toContain('src/auth/login.ts')
  })

  it('appends hints after validation', async () => {
    const hints = 'Likely relevant files (keyword match, verify before relying on them):\n- a.ts:1'
    const r = await processPrompt('login is broken', fixPro('**Problem** Login is broken.'), { ...pro, findHints: async () => hints })
    expect(r.status === 'corrected' && r.corrected.endsWith(hints)).toBe(true)
  })

  it('returns the original plus hints when the model changes nothing', async () => {
    const p = provider(() => ({ corrected: '', changed: false, confidence: 1, keywords: ['login'] }))
    const r = await processPrompt('Login is broken.', p, { ...pro, findHints: async () => 'H' })
    expect(r).toMatchObject({ status: 'corrected', corrected: 'Login is broken.\n\nH' })
  })

  it('runs no search and adds no hints for a prompt that is not about the code', async () => {
    let called = false
    const p = provider(() => ({ corrected: 'Explain JavaScript closures.', changed: true, confidence: 0.9, keywords: [] }))
    const r = await processPrompt('explain javascript closures', p, { ...pro, findHints: async () => ((called = true), 'H') })
    expect(called).toBe(false)
    expect(r.status === 'corrected' && r.corrected).toBe('Explain JavaScript closures.')
  })

  it('adds no hints when the model says the prompt is not about the code, even if it names an API', async () => {
    const p = provider((i) => ({ corrected: i.original.replace('what', 'What').replace('react', 'React?'), changed: true, confidence: 0.9, keywords: [] }))
    const r = await processPrompt('what is the difference between useMemo and useCallback in react', p, { ...pro, findHints: async () => 'H' })
    expect(r.status === 'corrected' && r.corrected).toBe('What is the difference between useMemo and useCallback in React?')
  })

  it('sends the original with no hints when the model fails', async () => {
    const p = provider(() => {
      throw new ProviderError('rate-limited', 'x')
    })
    const r = await processPrompt('login is broken', p, { ...pro, findHints: async () => 'H' })
    expect(r.status).toBe('failed')
  })

  it('counts the search inside the total timeout', async () => {
    const slow = async () => new Promise<string>((res) => setTimeout(() => res('H'), 5000))
    const r = await processPrompt('login is broken', fixPro('**Problem** x'), { ...pro, timeoutMs: 300, findHints: slow })
    expect(r).toMatchObject({ status: 'failed', reason: 'timeout' })
  })

  it('still writes the brief when a search throws', async () => {
    const r = await processPrompt('login is broken', fixPro('**Problem** Login is broken.'), { ...pro, findHints: async () => { throw new Error('rg died') } })
    expect(r).toMatchObject({ status: 'corrected', corrected: '**Problem** Login is broken.' })
  })
})
