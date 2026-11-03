// Live evaluation against a real provider. Not part of `npm test` (it spends API credits).
//
//   NVIDIA_API_KEY=nvapi-... npm run eval                       # NVIDIA, default model
//   NVIDIA_API_KEY=... npm run eval -- --model z-ai/glm-5.3-flash --limit 40 --mode improve
//   ANTHROPIC_API_KEY=sk-ant-... npm run eval -- --provider anthropic
//
// For every prompt in test/fixtures/prompts.json it checks the acceptance criteria that
// need a real model: must-keep strings survive, already-correct prompts stay unchanged,
// nothing fails. It prints each change for a human to judge intent, and a summary.
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
const require = createRequire(import.meta.url)
const { processPrompt } = require('../out/src/core/promptProcessor.js')
const { OpenAICompatibleProvider, NVIDIA_BASE_URL } = require('../out/src/providers/openaiCompatibleProvider.js')
const { AnthropicProvider } = require('../out/src/providers/anthropicProvider.js')

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}
const providerId = arg('provider', process.env.ANTHROPIC_API_KEY && !process.env.NVIDIA_API_KEY ? 'anthropic' : 'nvidia')
const mode = arg('mode', 'quick')
const limit = Number(arg('limit', '1000'))
// NVIDIA's free tier allows about 40 requests a minute.
const gapMs = Number(arg('gap', providerId === 'nvidia' ? '1600' : '0'))

const provider =
  providerId === 'anthropic'
    ? new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY, model: arg('model', 'claude-opus-5-5'), effort: 'low' })
    : new OpenAICompatibleProvider({
        apiKey: process.env.NVIDIA_API_KEY ?? process.env.OPENAI_API_KEY,
        model: arg('model', 'google/gemma-4-31b-it'),
        baseUrl: arg('base-url', NVIDIA_BASE_URL),
      })

const cases = JSON.parse(readFileSync(new URL('../test/fixtures/prompts.json', import.meta.url), 'utf8')).slice(0, limit)
const rows = []
const problems = []
for (const [i, c] of cases.entries()) {
  const r = await processPrompt(c.p, provider, { mode, maxBytes: 20480, timeoutMs: 25000 })
  const final = r.status === 'corrected' ? r.corrected : r.original
  const lost = c.k.filter((k) => !final.includes(k))
  if (lost.length) problems.push(`#${i} lost ${JSON.stringify(lost)}`)
  if (c.ok && r.status !== 'unchanged') problems.push(`#${i} already-correct prompt came back ${r.status}`)
  if (r.status === 'failed') problems.push(`#${i} failed: ${r.reason}`)
  rows.push({ i, category: c.c, status: r.status, reason: r.reason, ms: r.ms, original: c.p, corrected: r.status === 'corrected' ? r.corrected : undefined })
  console.log(`#${i} [${c.c}] ${r.status}${r.reason ? ' ' + r.reason : ''} ${r.ms ?? 0}ms`)
  if (r.status === 'corrected') console.log(`   - ${c.p.replace(/\n/g, '⏎')}\n   + ${r.corrected.replace(/\n/g, '⏎')}`)
  if (gapMs) await new Promise((res) => setTimeout(res, gapMs))
}

const by = (s) => rows.filter((r) => r.status === s).length
const times = rows.map((r) => r.ms ?? 0).filter(Boolean).sort((a, b) => a - b)
console.log(`\n${rows.length} prompts · corrected ${by('corrected')} · unchanged ${by('unchanged')} · skipped ${by('skipped')} · failed ${by('failed')}`)
if (times.length) console.log(`latency p50 ${times[Math.floor(times.length / 2)]}ms · p95 ${times[Math.floor(times.length * 0.95)]}ms`)
console.log(problems.length ? `\nPROBLEMS (${problems.length}):\n${problems.join('\n')}` : '\nNo acceptance problems found.')
writeFileSync('eval-results.json', JSON.stringify(rows, null, 2))
console.log('Full results in eval-results.json (contains prompt text; delete when done).')
process.exitCode = problems.length ? 1 : 0
