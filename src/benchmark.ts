// Benchmarks every chat model an OpenAI-compatible provider lists (NVIDIA by default) on
// PromptPilot's real correction pipeline. Shared by `npm run bench` and the
// "PromptPilot: Benchmark NVIDIA Models" command, which uses the key already in SecretStorage.
//
// Round 1 sends one long, typo-filled prompt to every model, to drop broken or very slow ones.
// Round 2 sends all three prompts twice to the best finalists, for a stable median time.
// A model passes a prompt when PromptPilot accepts its correction, every protected item comes
// back exactly, and every planted typo is gone.
import { processPrompt } from './core/promptProcessor'
import { NVIDIA_BASE_URL, OpenAICompatibleProvider } from './providers/openaiCompatibleProvider'
import type { CorrectionMode } from './types'

export const BENCH_PROMPTS = [
  {
    name: 'auth refactor',
    text: 'i want to refactor the authetication flow in src/auth/session.ts becuase right now the token is not refreshed when it expire and user get logged out randomly. plese make sure the function refreshToken() is called before every request in api/client.ts, and dont change the public interface of createSession(). also we need to handel the case where the refresh endpoint /api/auth/refresh return 401, in that case redirect user to /login and clear the localStorage key AUTH_TOKEN. add unit test for all of this using vitest and make sure existing test in test/auth.test.ts still pass',
    typos: ['authetication', 'becuase', 'plese', 'handel'],
    keep: ['src/auth/session.ts', 'refreshToken()', 'api/client.ts', 'createSession()', '/api/auth/refresh', '401', '/login', 'AUTH_TOKEN', 'test/auth.test.ts'],
  },
  {
    name: 'markdown task list',
    text: '## task\n- fix teh bug in the checkout page wich make the total price wrong when user apply two coupon\n- the calculation is in utils/price.js, function calcTotal(items, coupons)\n- dont round the price before applying tax, round only at the end to 2 decimals\n- add a regresion test\n\n## constraints\n- no new dependancies\n- keep the API response format of POST /orders the same',
    typos: ['teh', 'wich', 'regresion', 'dependancies'],
    keep: ['utils/price.js', 'calcTotal(items, coupons)', '/orders', '2'],
  },
  {
    name: 'sql with code block',
    text: "can you optimise this query its very slow on big tables and somtimes timeout after 30 seconds:\n```sql\nSELECT * FROM orders o JOIN users u ON u.id = o.user_id WHERE o.created_at > NOW() - INTERVAL '30 days'\n```\nwe are using PostgreSQL 15 and the orders table have arround 20 million rows. i think we need a index on created_at but im not sure if it should be composite with user_id. also explain what EXPLAIN ANALYZE output mean so i can check it myself next time, and dont suggest switching database becuase that is not possible for us right now",
    typos: ['somtimes', 'arround', 'becuase'],
    keep: ["```sql\nSELECT * FROM orders o JOIN users u ON u.id = o.user_id WHERE o.created_at > NOW() - INTERVAL '30 days'\n```", 'PostgreSQL', '15', '20', '30'],
  },
] as const

const NOT_CHAT =
  /embed|rerank|safety|guard|reward|parse|vision|-vl|vila|neva|clip|ocr|deplot|fuyu|kosmos|cosmos|calibration|riva-translate|diffusion|video-detector|starcoder|codegemma|codellama|llama2-70b|gemma-2b|recurrentgemma|zamba|sea-lion|mixtral-8x22b-v0\.1|chatqa|palmyra-med|palmyra-fin/i
const TIMEOUT_MS = 30_000
const GAP_MS = 1_600 // NVIDIA's free tier allows about 40 requests a minute

export interface BenchRun {
  prompt: string
  status: string
  reason?: string
  ms: number
  fixed: number
  lost: string[]
  typosLeft: string[]
  pass: boolean
  output?: string
}
export interface BenchSummary {
  model: string
  runs: number
  passRate: number
  typoFix: number
  medianMs: number
  failures: string[]
  details: BenchRun[]
}
export interface BenchResult {
  date: string
  mode: CorrectionMode
  round1: BenchSummary[]
  round2: BenchSummary[]
  best?: string
  fastestGood?: string
  /** Set when every model rejected the key, so the run stopped early. */
  badKey?: boolean
}

export interface BenchOptions {
  apiKey: string
  baseUrl?: string
  mode?: CorrectionMode
  finalists?: number
  models?: string[]
  log: (line: string) => void
  signal?: AbortSignal
  /** Injected in tests. */
  fetch?: typeof fetch
  gapMs?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : Infinity
}
const rank = (a: BenchSummary, b: BenchSummary) => b.passRate - a.passRate || b.typoFix - a.typoFix || a.medianMs - b.medianMs

function summarize(model: string, runs: BenchRun[]): BenchSummary {
  return {
    model,
    runs: runs.length,
    passRate: runs.filter((x) => x.pass).length / runs.length,
    typoFix: runs.reduce((a, x) => a + x.fixed, 0) / runs.length,
    medianMs: median(runs.filter((x) => x.status === 'corrected').map((x) => x.ms)),
    failures: [...new Set(runs.filter((x) => x.status !== 'corrected').map((x) => x.reason ?? x.status))],
    details: runs,
  }
}

export async function runBenchmark(opts: BenchOptions): Promise<BenchResult> {
  const baseUrl = opts.baseUrl ?? NVIDIA_BASE_URL
  const mode = opts.mode ?? 'improve'
  const { log, signal } = opts

  async function run(model: string, prompt: (typeof BENCH_PROMPTS)[number]): Promise<BenchRun> {
    const provider = new OpenAICompatibleProvider({ apiKey: opts.apiKey, model, baseUrl, fetch: opts.fetch })
    const once = () => processPrompt(prompt.text, provider, { mode, language: 'keep', maxBytes: 20480, timeoutMs: TIMEOUT_MS, signal })
    let r = await once()
    if (r.status === 'failed' && r.reason === 'rate-limited') {
      await sleep(20_000)
      r = await once()
    }
    const out = r.status === 'corrected' ? r.corrected : r.original
    const lower = out.toLowerCase()
    const typosLeft = prompt.typos.filter((t) => new RegExp(`\\b${t}\\b`).test(lower))
    const lost = prompt.keep.filter((k) => !out.includes(k))
    return {
      prompt: prompt.name,
      status: r.status,
      reason: 'reason' in r ? r.reason : undefined,
      ms: 'ms' in r ? r.ms : 0,
      fixed: (prompt.typos.length - typosLeft.length) / prompt.typos.length,
      lost,
      typosLeft,
      pass: r.status === 'corrected' && !lost.length && !typosLeft.length,
      output: r.status === 'corrected' ? r.corrected : undefined,
    }
  }

  let models = opts.models
  if (!models) {
    const res = await (opts.fetch ?? fetch)(`${baseUrl.replace(/\/+$/, '')}/models`, { headers: { authorization: `Bearer ${opts.apiKey}` }, signal })
    models = ((await res.json()) as { data: { id: string }[] }).data.map((m) => m.id).filter((id) => !NOT_CHAT.test(id)).sort()
  }
  const result: BenchResult = { date: new Date().toISOString(), mode, round1: [], round2: [] }

  log(`Round 1: ${models.length} models, prompt "${BENCH_PROMPTS[0].name}", mode ${mode}`)
  for (const [i, model] of models.entries()) {
    if (signal?.aborted) return result
    const r = await run(model, BENCH_PROMPTS[0])
    result.round1.push(summarize(model, [r]))
    const verdict = r.pass
      ? 'PASS'
      : r.status === 'corrected'
        ? `partial (typos left: ${r.typosLeft.join(', ') || '-'}; lost: ${r.lost.join(', ') || '-'})`
        : `${r.status} ${r.reason ?? ''}`
    log(`${String(i + 1).padStart(2)}/${models.length} ${model.padEnd(48)} ${String(r.ms).padStart(6)} ms  ${verdict}`)
    // A wrong key fails every model the same way; stop instead of spending the free tier's requests.
    if (i === 2 && result.round1.every((s) => s.details[0].reason === 'invalid-key')) {
      result.badKey = true
      return result
    }
    await sleep(opts.gapMs ?? GAP_MS)
  }

  const finalists = result.round1
    .filter((s) => s.details[0].status === 'corrected')
    .sort(rank)
    .slice(0, opts.finalists ?? 6)
    .map((s) => s.model)
  log(`Round 2: ${finalists.length} finalists × ${BENCH_PROMPTS.length} prompts × 2`)
  for (const model of finalists) {
    const runs: BenchRun[] = []
    for (let pass = 0; pass < 2; pass++) {
      for (const prompt of BENCH_PROMPTS) {
        if (signal?.aborted) return result
        runs.push(await run(model, prompt))
        await sleep(opts.gapMs ?? GAP_MS)
      }
    }
    const s = summarize(model, runs)
    result.round2.push(s)
    log(`${model.padEnd(48)} pass ${Math.round(s.passRate * 100)}%  typos fixed ${Math.round(s.typoFix * 100)}%  median ${s.medianMs} ms`)
  }

  result.round2.sort(rank)
  result.best = result.round2[0]?.model
  result.fastestGood = [...result.round2].filter((s) => s.passRate >= 0.8).sort((a, b) => a.medianMs - b.medianMs)[0]?.model
  log('Ranking (quality first, then speed):')
  for (const [i, s] of result.round2.entries()) {
    log(`${i + 1}. ${s.model.padEnd(48)} pass ${Math.round(s.passRate * 100)}%  typos ${Math.round(s.typoFix * 100)}%  median ${s.medianMs} ms${s.failures.length ? '  failures: ' + s.failures.join(',') : ''}`)
  }
  if (result.best) log(`Best overall: ${result.best}`)
  if (result.fastestGood) log(`Fastest with at least 80% pass: ${result.fastestGood}`)
  return result
}
