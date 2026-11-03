// Runs every prompt in the dataset through the real pipeline against a hostile
// simulated model: it fixes known typos, capitalizes sentences, and mangles every
// technical-looking word it can still see. If protection works, nothing technical
// is ever visible to it, so "[MANGLED]" never appears and every must-keep string survives.
import { describe, expect, it } from 'vitest'
import dataset from '../fixtures/prompts.json'
import { protect, restore } from '../../src/core/codeProtector'
import { processPrompt } from '../../src/core/promptProcessor'
import type { AIProvider } from '../../src/types'

interface Case { c: string; p: string; k: string[]; ok?: boolean }
const cases = dataset as Case[]

const TYPOS: Record<string, string> = {
  teh: 'the', plese: 'please', pls: 'please', dosent: "doesn't", dont: "don't", handeling: 'handling', paramter: 'parameter',
  recieved: 'received', enviroment: 'environment', seperate: 'separate', retreive: 'retrieve', adress: 'address',
  functon: 'function', lenght: 'length', definately: 'definitely', untill: 'until', authetication: 'authentication',
  becuase: 'because', occured: 'occurred', sucessful: 'successful', varible: 'variable', wich: 'which',
  implmentation: 'implementation', thier: 'their', accesible: 'accessible', i: 'I', its: "it's", cant: "can't", whats: "what's",
}
// Plain acronyms (API, DOM, POST) are not technical tokens a model would rewrite; these shapes are.
const TECHNICAL = /[/\\`$_=@]|\w\(|[a-z][A-Z]|\.[A-Za-z]\w/

const hostile: AIProvider = {
  async correctPrompt({ original }) {
    let out = original.replace(/[^\s]+/g, (word) => {
      if (/⟦PP\d+⟧/.test(word)) return word
      const bare = word.replace(/[.,;:!?)]+$/, '')
      if (TECHNICAL.test(bare)) return '[MANGLED]'
      const fixed = TYPOS[bare.toLowerCase()]
      return fixed ? fixed + word.slice(bare.length) : word
    })
    out = out.replace(/(^|[.!?]\s+)([a-z])/g, (_m, pre: string, ch: string) => pre + ch.toUpperCase())
    return { corrected: out, changed: out !== original, confidence: 0.9 }
  },
  async testConnection() {},
}

const opts = { mode: 'quick' as const, maxBytes: 20480, timeoutMs: 2000 }

describe('dataset', () => {
  it('has at least 200 prompts across 16 categories', () => {
    expect(cases.length).toBeGreaterThanOrEqual(200)
    expect(new Set(cases.map((x) => x.c)).size).toBe(16)
  })

  it.each(cases.map((x, i) => [i, x.c, x] as const))('#%i %s: technical content survives exactly', async (_i, _c, x) => {
    const { masked, tokens } = protect(x.p)
    expect(restore(masked, tokens)).toBe(x.p)

    const r = await processPrompt(x.p, hostile, opts)
    const final = r.status === 'corrected' ? r.corrected : r.original
    expect(final).not.toContain('[MANGLED]')
    for (const k of x.k) expect(final).toContain(k)

    if (x.ok) expect(r.status).toBe('unchanged')
  })

  it('corrects most prompts rather than passing by rejecting them', async () => {
    const results = await Promise.all(cases.filter((x) => !x.ok).map((x) => processPrompt(x.p, hostile, opts)))
    const failed = results.filter((r) => r.status === 'failed')
    expect(failed).toEqual([])
    const corrected = results.filter((r) => r.status === 'corrected').length
    expect(corrected / results.length).toBeGreaterThan(0.8)
  })
})
