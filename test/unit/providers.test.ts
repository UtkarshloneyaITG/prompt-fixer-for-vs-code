import { describe, expect, it } from 'vitest'
import { AnthropicProvider } from '../../src/providers/anthropicProvider'
import { NVIDIA_BASE_URL, OpenAICompatibleProvider } from '../../src/providers/openaiCompatibleProvider'
import { parseCorrection } from '../../src/providers/provider'
import { processPrompt } from '../../src/core/promptProcessor'
import { redact } from '../../src/security/redaction'
import type { ProviderError } from '../../src/types'

const NV_KEY = 'nvapi-SECRET1234567890abcdef'
const ANT_KEY = 'sk-ant-SECRET1234567890abcdef'
const input = { original: 'fix teh bug', mode: 'quick' as const }

type Captured = { url: string; init: RequestInit }
function fakeFetch(status: number, body: unknown, captured: Captured[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

const chat = (content: string, finish = 'stop') => ({ choices: [{ finish_reason: finish, message: { content } }] })
const answer = JSON.stringify({ corrected: 'Fix the bug.', changed: true, confidence: 0.9 })

const reasonOf = async (p: Promise<unknown>) => ((await p.then(() => null, (e) => e)) as ProviderError | null)?.reason

describe('OpenAICompatibleProvider (NVIDIA)', () => {
  const make = (f: typeof fetch) => new OpenAICompatibleProvider({ apiKey: NV_KEY, model: 'google/gemma-4-31b-it', baseUrl: NVIDIA_BASE_URL, fetch: f })

  it('sends a chat completion and parses the JSON answer', async () => {
    const captured: Captured[] = []
    const r = await make(fakeFetch(200, chat(answer), captured)).correctPrompt(input)
    expect(r).toEqual({ corrected: 'Fix the bug.', changed: true, confidence: 0.9 })
    expect(captured[0].url).toBe('https://integrate.api.nvidia.com/v1/chat/completions')
    expect((captured[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${NV_KEY}`)
    const body = JSON.parse(String(captured[0].init.body))
    expect(body.model).toBe('google/gemma-4-31b-it')
    expect(body.messages[1].content).toContain('<prompt>\nfix teh bug\n</prompt>')
  })

  it('gives a pro brief more room to answer than a correction', async () => {
    const captured: Captured[] = []
    const long = { ...input, original: 'x'.repeat(1000) }
    await make(fakeFetch(200, chat(answer), captured)).correctPrompt(long)
    await make(fakeFetch(200, chat(answer), captured)).correctPrompt({ ...long, mode: 'pro' })
    const [plain, pro] = captured.map((c) => JSON.parse(String(c.init.body)).max_tokens)
    expect(plain).toBe(4096 + 2000)
    expect(pro).toBe(8192 + 4000)
  })

  it('tells the model which output language to use', async () => {
    const captured: Captured[] = []
    await make(fakeFetch(200, chat(answer), captured)).correctPrompt({ ...input, language: 'english' })
    expect(JSON.parse(String(captured[0].init.body)).messages[1].content).toContain('OUTPUT LANGUAGE: english')
  })

  it('extracts JSON wrapped in reasoning and a code fence', async () => {
    const r = await make(fakeFetch(200, chat(`<think>hmm</think>\n\`\`\`json\n${answer}\n\`\`\``))).correctPrompt(input)
    expect(r.corrected).toBe('Fix the bug.')
  })

  it.each([
    [401, {}, 'invalid-key'],
    [402, {}, 'no-credits'],
    [403, { detail: 'insufficient credits' }, 'no-credits'],
    // NVIDIA answers a wrong key with 403, not 401 (checked against the live API).
    [403, { status: 403, title: 'Forbidden', detail: 'Authorization failed' }, 'invalid-key'],
    [403, {}, 'permission'],
    [404, {}, 'model-not-found'],
    [429, {}, 'rate-limited'],
    [503, {}, 'provider-unavailable'],
  ])('maps HTTP %i to a clear reason', async (status, body, reason) => {
    expect(await reasonOf(make(fakeFetch(status, body)).correctPrompt(input))).toBe(reason)
  })

  it.each([
    ['not JSON', chat('Sure, here is your fix')],
    ['wrong shape', chat(JSON.stringify({ corrected: 1 }))],
    ['confidence out of range', chat(JSON.stringify({ corrected: 'x', changed: true, confidence: 7 }))],
    ['truncated', chat(answer, 'length')],
    ['no choices', {}],
  ])('rejects an invalid response (%s)', async (_n, body) => {
    expect(await reasonOf(make(fakeFetch(200, body)).correctPrompt(input))).toBe('invalid-response')
  })

  it('reports a timed-out request as a timeout, not a cancellation', async () => {
    const hang = ((_u: string, init?: RequestInit) =>
      new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch
    expect(await reasonOf(make(hang).testConnection(AbortSignal.timeout(20)))).toBe('timeout')
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 10)
    expect(await reasonOf(make(hang).testConnection(ac.signal))).toBe('cancelled')
  })

  // Reasoning models spend tokens thinking; running out shows up as finish_reason "length".
  it('says so when the answer was cut off, and leaves room for reasoning', async () => {
    const captured: Captured[] = []
    const err = await make(fakeFetch(200, chat('{"corrected": "Fix', 'length'), captured)).correctPrompt(input).catch((e) => e)
    expect(err).toMatchObject({ reason: 'invalid-response', message: expect.stringMatching(/cut off/) })
    expect(JSON.parse(String(captured[0].init.body)).max_tokens).toBeGreaterThanOrEqual(4096)
  })

  it('reports network failure', async () => {
    const f = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    expect(await reasonOf(make(f).correctPrompt(input))).toBe('network')
  })
})

describe('AnthropicProvider', () => {
  const make = (f: typeof fetch) => new AnthropicProvider({ apiKey: ANT_KEY, model: 'claude-opus-5-5', effort: 'low', fetch: f })
  const message = (text: string, stop = 'end_turn') => ({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: stop, stop_sequence: null,
    content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 },
  })

  it('requests structured JSON output and parses it', async () => {
    const captured: Captured[] = []
    const r = await make(fakeFetch(200, message(answer), captured)).correctPrompt(input)
    expect(r.corrected).toBe('Fix the bug.')
    const body = JSON.parse(String(captured[0].init.body))
    expect(body.output_config.format.type).toBe('json_schema')
    expect(body.output_config.effort).toBe('low')
    expect(body.model).toBe('claude-opus-5-5')
  })

  it.each([
    [401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'invalid-key'],
    [400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } }, 'no-credits'],
    [529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'provider-unavailable'],
    [404, { type: 'error', error: { type: 'not_found_error', message: 'model: x' } }, 'model-not-found'],
  ])('maps HTTP %i to a clear reason', async (status, body, reason) => {
    expect(await reasonOf(make(fakeFetch(status, body)).correctPrompt(input))).toBe(reason)
  })

  it('reports a timed-out request as a timeout, not a cancellation', async () => {
    const hang = ((_u: string, init?: RequestInit) =>
      new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch
    expect(await reasonOf(make(hang).testConnection(AbortSignal.timeout(20)))).toBe('timeout')
  })

  it('sends the keywords schema in pro mode only', async () => {
    const captured: Captured[] = []
    await make(fakeFetch(200, message(answer), captured)).correctPrompt({ ...input, mode: 'pro' })
    await make(fakeFetch(200, message(answer), captured)).correctPrompt(input)
    expect(JSON.parse(String(captured[0].init.body)).output_config.format.schema.required).toContain('keywords')
    expect(JSON.parse(String(captured[1].init.body)).output_config.format.schema.required).not.toContain('keywords')
  })

  it('treats a refusal as a failure', async () => {
    expect(await reasonOf(make(fakeFetch(200, message('', 'refusal'))).correctPrompt(input))).toBe('refused')
  })
})

describe('secrets never leak', () => {
  it('provider errors carry no key or response text', async () => {
    const leaky = { error: { message: `bad key ${NV_KEY}` } }
    const p = new OpenAICompatibleProvider({ apiKey: NV_KEY, model: 'm', baseUrl: NVIDIA_BASE_URL, fetch: fakeFetch(401, leaky) })
    const r = await processPrompt('fix teh bug', p, { mode: 'quick', maxBytes: 20480, timeoutMs: 2000 })
    expect(JSON.stringify(r)).not.toContain(NV_KEY)
  })

  it('redacts anything key-shaped from log lines', () => {
    const line = redact(`failed with ${NV_KEY} and ${ANT_KEY} and Bearer abc.def and sk-proj-${'x'.repeat(20)}`)
    expect(line).not.toMatch(/SECRET|abc\.def|xxxxxxxx/)
  })
})

describe('parseCorrection', () => {
  it('accepts the exact shape', () => {
    expect(parseCorrection(answer)).toEqual({ corrected: 'Fix the bug.', changed: true, confidence: 0.9 })
  })

  // Small models in enhance mode write the multi-line prompt with real line breaks inside the JSON string.
  it('repairs raw line breaks and tabs inside the JSON string', () => {
    const raw = '{"corrected": "Build the app:\n- login\n\t- signup", "changed": true, "confidence": 0.9}'
    expect(parseCorrection(raw).corrected).toBe('Build the app:\n- login\n\t- signup')
  })

  it('ignores a note after the JSON, even one with braces', () => {
    const raw = `${answer}\n\nNote: I kept {placeholders} unchanged.`
    expect(parseCorrection(raw).corrected).toBe('Fix the bug.')
  })

  it('keeps braces and escaped quotes that are inside the string', () => {
    const raw = '{"corrected": "Use {id} and say \\"hi\\" } done", "changed": true, "confidence": 0.8}'
    expect(parseCorrection(raw).corrected).toBe('Use {id} and say "hi" } done')
  })

  it.each([
    ['plain prose', 'Sure, here is the corrected prompt.'],
    ['an unterminated object', '{"corrected": "Fix the bug.", "changed": true'],
  ])('still rejects %s', (_n, raw) => {
    expect(() => parseCorrection(raw)).toThrow(/valid JSON/)
  })
})

describe('parseCorrection keywords', () => {
  it('reads pro keywords and caps them at 6', () => {
    const r = parseCorrection('{"corrected":"x","changed":true,"confidence":0.9,"keywords":["login","auth","a","b","c","d","e"]}')
    expect(r.keywords).toEqual(['login', 'auth', 'a', 'b', 'c', 'd'])
  })
  it('treats bad keywords as none, not a failure', () => {
    expect(parseCorrection('{"corrected":"x","changed":true,"confidence":0.9,"keywords":"login"}').keywords).toEqual([])
    expect(parseCorrection('{"corrected":"x","changed":true,"confidence":0.9,"keywords":[" auth ",3,""]}').keywords).toEqual(['auth'])
    expect(parseCorrection('{"corrected":"x","changed":true,"confidence":0.9}').keywords).toBeUndefined()
  })
})
