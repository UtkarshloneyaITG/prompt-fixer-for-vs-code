import { describe, expect, it } from 'vitest'
import { processPrompt } from '../../src/core/promptProcessor'
import { validateIntent } from '../../src/core/intentValidator'
import { ProviderError, type AIProvider, type CorrectionResult, type PromptInput } from '../../src/types'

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

  it('returns already-correct prompts unchanged', async () => {
    const p = provider((i) => ({ corrected: i.original, changed: false, confidence: 1 }))
    const r = await processPrompt('Please add unit tests for the parser.', p, opts)
    expect(r.status).toBe('unchanged')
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
