import { describe, expect, it } from 'vitest'
import { BENCH_PROMPTS, runBenchmark } from '../../src/benchmark'

const TYPO_FIXES: Record<string, string> = {
  authetication: 'authentication', becuase: 'because', plese: 'please', handel: 'handle',
  teh: 'the', wich: 'which', regresion: 'regression', dependancies: 'dependencies',
  somtimes: 'sometimes', arround: 'around',
}
const fixTypos = (s: string) => s.replace(/\b[a-z]+\b/g, (w) => TYPO_FIXES[w] ?? w)

/** A fake NVIDIA: `good` fixes every typo, `broken` returns prose, `slow` is good but slower, `locked` refuses. */
function fakeNvidia(): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/models')) {
      const ids = ['acme/good', 'acme/broken', 'acme/slow', 'acme/embed-v1']
      return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }))
    }
    const body = JSON.parse(String(init?.body))
    const prompt = body.messages[1].content.replace(/^[\s\S]*<prompt>\n|\n<\/prompt>$/g, '')
    if (body.model === 'acme/slow') await new Promise((r) => setTimeout(r, 40))
    const content =
      body.model === 'acme/broken'
        ? 'Sure! Here is your improved prompt.'
        : JSON.stringify({ corrected: fixTypos(prompt), changed: true, confidence: 0.9 })
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }))
  }) as typeof fetch
}

describe('runBenchmark', () => {
  it('skips non-chat models, ranks by quality then speed, and names the winners', async () => {
    const lines: string[] = []
    const r = await runBenchmark({ apiKey: 'k', fetch: fakeNvidia(), gapMs: 0, log: (l) => lines.push(l) })

    expect(r.round1.map((s) => s.model)).toEqual(['acme/broken', 'acme/good', 'acme/slow'])
    expect(r.round1.find((s) => s.model === 'acme/broken')?.details[0].reason).toBe('invalid-response')
    // Round 2 only takes models whose round-1 correction was accepted, and runs every prompt twice.
    expect(r.round2.map((s) => s.model)).toEqual(['acme/good', 'acme/slow'])
    expect(r.round2[0].runs).toBe(BENCH_PROMPTS.length * 2)
    expect(r.round2[0].passRate).toBe(1)
    expect(r.best).toBe('acme/good')
    expect(r.fastestGood).toBe('acme/good')
    expect(lines.some((l) => l.includes('Best overall: acme/good'))).toBe(true)
  })

  it('stops after three models when the key is rejected everywhere', async () => {
    const forbidden = (async (url: string) =>
      String(url).endsWith('/models')
        ? new Response(JSON.stringify({ data: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id })) }))
        : new Response(JSON.stringify({ status: 403, detail: 'Authorization failed' }), { status: 403 })) as typeof fetch
    const r = await runBenchmark({ apiKey: 'bad', fetch: forbidden, gapMs: 0, log: () => undefined })
    expect(r.badKey).toBe(true)
    expect(r.round1).toHaveLength(3)
    expect(r.round2).toEqual([])
  })
})
