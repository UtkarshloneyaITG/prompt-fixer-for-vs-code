// The correction pipeline. It never throws and never loses the original:
// every outcome carries `original`, and only `corrected` carries new text.
import { placeholder, protect, restore, splitBlocks, unprotectedText, validatePlaceholders, RESERVED_RE, type Segment } from './codeProtector'
import { validateIntent } from './intentValidator'
import { localKeywords, modelKeywords, type Keyword } from './keywords'
import { ProviderError, type AIProvider, type CorrectionMode, type CorrectionResult, type OutputLanguage, type ProcessResult } from '../types'

export interface ProcessOptions {
  mode: CorrectionMode
  language?: OutputLanguage
  maxBytes: number
  timeoutMs: number
  signal?: AbortSignal
  /**
   * Pro mode only: searches the developer's project for these keywords and returns the formatted
   * hints section ('' when nothing is found). Runs on this machine; nothing it reads is sent anywhere.
   */
  findHints?: (keywords: Keyword[], signal: AbortSignal) => Promise<string>
}

/** Below this the model is asked to keep its hands off; the result is treated as unchanged. */
export const MIN_CONFIDENCE = 0.5

const bytes = (s: string) => Buffer.byteLength(s, 'utf8')

export async function processPrompt(text: string, provider: AIProvider, opts: ProcessOptions): Promise<ProcessResult> {
  const original = text
  if (!text.trim()) return { status: 'skipped', original, reason: 'empty' }
  if (RESERVED_RE.test(text)) return { status: 'skipped', original, reason: 'reserved-marker' }

  const segments = splitBlocks(text)
  if (opts.mode === 'pro') return writeBrief(original, segments, provider, opts)
  if (segments.some((s) => s.block)) return correctAround(original, segments, provider, opts)
  if (bytes(text) > opts.maxBytes) return { status: 'skipped', original, reason: 'too-large' }
  return correctText(text, provider, opts)
}

/**
 * A prompt with blocks in it (an attached selection, pasted code): only the user's own words
 * between the blocks are corrected, each piece on its own; the blocks are never sent anywhere
 * and are put back exactly as they were. A piece that fails keeps its original wording, so one
 * bad answer no longer costs the whole correction.
 */
async function correctAround(original: string, segments: Segment[], provider: AIProvider, opts: ProcessOptions): Promise<ProcessResult> {
  const started = Date.now()
  const pieces = segments.map((s) => {
    if (s.block) return undefined
    const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(s.text)!
    return { lead, core, trail }
  })
  const words = pieces.filter((p): p is NonNullable<typeof p> => !!p && /\p{L}{2,}/u.test(unprotectedText(protect(p.core).masked)))
  if (!words.length) return { status: 'skipped', original, reason: 'nothing-to-correct' }
  // Only the words leave the machine, so only they count toward the size limit.
  if (words.reduce((n, p) => n + bytes(p.core), 0) > opts.maxBytes) return { status: 'skipped', original, reason: 'too-large' }

  const results = new Map<(typeof words)[number], ProcessResult>()
  for (let i = 0; i < words.length; i += 3) {
    const batch = words.slice(i, i + 3) // NVIDIA's free tier allows about 40 requests a minute
    const done = await Promise.all(batch.map((p) => correctText(p.core, provider, opts)))
    batch.forEach((p, k) => results.set(p, done[k]))
  }

  const corrected = segments
    .map((s, i) => {
      const p = pieces[i]
      if (!p) return s.text
      const r = results.get(p)
      return p.lead + (r?.status === 'corrected' ? r.corrected : p.core) + p.trail
    })
    .join('')
  const ms = Date.now() - started
  if ([...results.values()].some((r) => r.status === 'corrected') && corrected !== original) return { status: 'corrected', original, corrected, ms }
  const failure = [...results.values()].find((r) => r.status === 'failed')
  if (failure?.status === 'failed') return { ...failure, original, ms }
  return { status: 'unchanged', original, ms }
}

async function correctText(text: string, provider: AIProvider, opts: ProcessOptions): Promise<ProcessResult> {
  const original = text
  const { masked, tokens } = protect(text)
  if (!/\p{L}{2,}/u.test(unprotectedText(masked))) return { status: 'skipped', original, reason: 'nothing-to-correct' }

  const started = Date.now()
  const ms = () => Date.now() - started
  const fail = (reason: ProviderError['reason'], message: string): ProcessResult => ({ status: 'failed', original, reason, message, ms: ms() })

  const outcome = await withDeadline(opts, (signal) => provider.correctPrompt({ original: masked, mode: opts.mode, language: opts.language ?? 'keep' }, signal))
  if (!outcome.ok) return fail(outcome.reason, outcome.message)
  const result = outcome.value

  if (!result.changed || result.corrected === masked) return { status: 'unchanged', original, ms: ms() }
  // A "change" to nothing would send Claude an empty prompt.
  if (!result.corrected.trim()) return fail('invalid-response', 'The model returned an empty correction')
  if (result.confidence < MIN_CONFIDENCE) return fail('low-confidence', `Model confidence ${result.confidence}`)

  const problem = validatePlaceholders(masked, result.corrected, tokens.length)
  if (problem) return fail('placeholder-mismatch', `Protected content came back ${problem}`)

  const corrected = restore(result.corrected, tokens)
  if (corrected === original) return { status: 'unchanged', original, ms: ms() }

  const intent = validateIntent(original, corrected, opts.mode, opts.language === 'english')
  if (intent) return fail('intent-changed', `Correction rejected: ${intent}`)

  return { status: 'corrected', original, corrected, ms: ms() }
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: ProviderError['reason']; message: string }

/** Runs work under the configured timeout and the caller's cancel signal, and classifies any failure. */
async function withDeadline<T>(opts: ProcessOptions, work: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T>> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), opts.timeoutMs)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal
  try {
    // Race the abort too: a provider that ignores its signal must not hold the prompt past the timeout.
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error('aborted'))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    aborted.catch(() => {}) // an abort after the answer arrived is nobody's error
    return { ok: true, value: await Promise.race([work(signal), aborted]) }
  } catch (err) {
    if (timeout.signal.aborted) return { ok: false, reason: 'timeout', message: `No correction within ${opts.timeoutMs} ms` }
    if (opts.signal?.aborted) return { ok: false, reason: 'cancelled', message: 'Correction cancelled' }
    if (err instanceof ProviderError) return { ok: false, reason: err.reason, message: err.message }
    return { ok: false, reason: 'unknown', message: err instanceof Error ? err.name : 'Unexpected error' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Pro mode: the prose goes to the model as one piece, each block (pasted code, an attached selection)
 * replaced by a placeholder, so the block itself is never sent. The developer's own tokens and what the
 * blocks contain (stack-trace paths) are searched locally while the model writes; the model's keywords
 * refine the search afterwards. The hints are added after validation, so the checks judge only the brief.
 */
async function writeBrief(original: string, segments: Segment[], provider: AIProvider, opts: ProcessOptions): Promise<ProcessResult> {
  const blocks = segments.filter((s) => s.block).map((s) => s.text)
  const marker = (k: number) => `⟦BK${k}⟧`
  let k = 0
  const { masked: withMarkers, tokens } = protect(segments.map((s) => (s.block ? marker(k++) : s.text)).join(''))
  const userTokens = tokens.slice()
  let masked = withMarkers
  for (let i = 0; i < blocks.length; i++) {
    // A rule that swallowed a marker would let a block leak or vanish: send the prompt unchanged instead.
    if (!masked.includes(marker(i))) return { status: 'skipped', original, reason: 'nothing-to-correct' }
    masked = masked.replace(marker(i), placeholder(tokens.length))
    tokens.push(blocks[i])
  }
  if (!/\p{L}{2,}/u.test(unprotectedText(masked))) return { status: 'skipped', original, reason: 'nothing-to-correct' }
  if (bytes(masked) > opts.maxBytes) return { status: 'skipped', original, reason: 'too-large' }

  const started = Date.now()
  const ms = () => Date.now() - started
  const fail = (reason: ProviderError['reason'], message: string): ProcessResult => ({ status: 'failed', original, reason, message, ms: ms() })
  const local = localKeywords(userTokens, blocks)
  const search = (keywords: Keyword[], signal: AbortSignal) =>
    opts.findHints && keywords.length ? opts.findHints(keywords, signal).catch(() => '') : Promise.resolve('')

  const outcome = await withDeadline(opts, async (signal): Promise<[CorrectionResult, string]> => {
    const early = search(local, signal)
    const result = await provider.correctPrompt({ original: masked, mode: 'pro', language: opts.language ?? 'keep' }, signal)
    // An empty list is the model saying "not about this project": no hints, even if the prompt names an API.
    // Absent keywords (a provider that ignored the schema) fall back to the developer's own terms.
    if (result.keywords === undefined) return [result, await early]
    const suggested = modelKeywords(result.keywords)
    return [result, suggested.length ? await search([...local, ...suggested], signal) : '']
  })
  if (!outcome.ok) return fail(outcome.reason, outcome.message)
  const [result, hints] = outcome.value
  const withHints = (text: string) => (hints ? `${text}\n\n${hints}` : text)

  if (!result.changed || result.corrected === masked) {
    return hints ? { status: 'corrected', original, corrected: withHints(original), ms: ms() } : { status: 'unchanged', original, ms: ms() }
  }
  if (!result.corrected.trim()) return fail('invalid-response', 'The model returned an empty correction')
  if (result.confidence < MIN_CONFIDENCE) return fail('low-confidence', `Model confidence ${result.confidence}`)

  const problem = validatePlaceholders(masked, result.corrected, tokens.length)
  if (problem) return fail('placeholder-mismatch', `Protected content came back ${problem}`)
  const brief = restore(result.corrected, tokens)
  const intent = validateIntent(original, brief, 'pro', opts.language === 'english')
  if (intent) return fail('intent-changed', `Correction rejected: ${intent}`)
  if (brief === original && !hints) return { status: 'unchanged', original, ms: ms() }
  return { status: 'corrected', original, corrected: withHints(brief), ms: ms() }
}
