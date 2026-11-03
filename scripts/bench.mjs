// Terminal version of "PromptPilot: Benchmark NVIDIA Models" (that command needs no key typed in).
//
//   PowerShell:  $env:NVIDIA_API_KEY="nvapi-..."; npm run bench
//   options:     -- --mode enhance  --models google/gemma-4-31b-it,openai/gpt-oss-20b  --finalists 6
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
const require = createRequire(import.meta.url)
const { runBenchmark } = require('../out/src/benchmark.js')

// From the shell, or a git-ignored .env read with `node --env-file=.env` (NVIDIA_KEY also accepted).
const key = (process.env.NVIDIA_API_KEY ?? process.env.NVIDIA_KEY ?? '').trim().replace(/^["']|["']$/g, '')
// Describe the key without revealing it, so a placeholder or a cut-off paste is obvious.
const shape = `${key.length} characters, ${key.startsWith('nvapi-') ? 'starts with nvapi-' : 'does NOT start with nvapi-'}`
if (!key || key.includes('...') || key === 'nvapi-your-key') {
  console.error(`NVIDIA_API_KEY is missing or still a placeholder (${shape}).`)
  console.error('Easier: run "PromptPilot: Benchmark NVIDIA Models" in VS Code, which uses the key PromptPilot already has.')
  process.exit(1)
}
console.log(`Using key: ${shape}`)

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}
const result = await runBenchmark({
  apiKey: key,
  mode: arg('mode', 'improve'),
  finalists: Number(arg('finalists', '6')),
  models: arg('models')?.split(','),
  log: (line) => console.log(line),
})
if (result.badKey) {
  console.error(`\nNVIDIA rejected this key (${shape}) for every model, so it is wrong or incomplete.`)
  console.error('Easier: run "PromptPilot: Benchmark NVIDIA Models" in VS Code, which uses the key PromptPilot already has.')
  process.exit(1)
}
writeFileSync('bench-results.json', JSON.stringify(result, null, 2))
console.log('\nFull results in bench-results.json (contains only the fixed test prompts, never your key).')
