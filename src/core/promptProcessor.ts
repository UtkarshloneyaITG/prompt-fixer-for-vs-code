// The correction pipeline. It never throws and never loses the original:
// every outcome carries `original`, and only `corrected` carries new text.
import { protect, restore, unprotectedText, validatePlaceholders, RESERVED_RE } from './codeProtector'
import { validateIntent } from './intentValidator'
import { ProviderError, type AIProvider, type CorrectionMode, type OutputLanguage, type ProcessResult } from '../types'

export interface ProcessOptions {
  mode: CorrectionMode
  language?: OutputLanguage
  maxBytes: number
  timeoutMs: number
  signal?: AbortSignal
}

/** Below this the model is asked to keep its hands off; the result is treated as unchanged. */
export const MIN_CONFIDENCE = 0.5

export async function processPrompt(text: string, provider: AIProvider, opts: ProcessOptions): Promise<ProcessResult> {
  const original = text
  if (!text.trim()) return { status: 'skipped', original, reason: 'empty' }
  if (Buffer.byteLength(text, 'utf8') > opts.maxBytes) return { status: 'skipped', original, reason: 'too-large' }
  if (RESERVED_RE.test(text)) return { status: 'skipped', original, reason: 'reserved-marker' }

  const { masked, tokens } = protect(text)
  if (!/\p{L}{2,}/u.test(unprotectedText(masked))) return { status: 'skipped', original, reason: 'nothing-to-correct' }

  const started = Date.now()
  const ms = () => Date.now() - started
  const fail = (reason: ProviderError['reason'], message: string): ProcessResult => ({ status: 'failed', original, reason, message, ms: ms() })

  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), opts.timeoutMs)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal

  let result
  try {
    // Race the abort too: a provider that ignores its signal must not hold the prompt past the timeout.
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error('aborted'))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    aborted.catch(() => {}) // an abort after the answer arrived is nobody's error
    result = await Promise.race([provider.correctPrompt({ original: masked, mode: opts.mode, language: opts.language ?? 'keep' }, signal), aborted])
  } catch (err) {
    if (timeout.signal.aborted) return fail('timeout', `No correction within ${opts.timeoutMs} ms`)
    if (opts.signal?.aborted) return fail('cancelled', 'Correction cancelled')
    if (err instanceof ProviderError) return fail(err.reason, err.message)
    return fail('unknown', err instanceof Error ? err.name : 'Unexpected error')
  } finally {
    clearTimeout(timer)
  }

  if (!result.changed || result.corrected === masked) return { status: 'unchanged', original, ms: ms() }
  if (result.confidence < MIN_CONFIDENCE) return fail('low-confidence', `Model confidence ${result.confidence}`)

  const problem = validatePlaceholders(masked, result.corrected, tokens.length)
  if (problem) return fail('placeholder-mismatch', `Protected content came back ${problem}`)

  const corrected = restore(result.corrected, tokens)
  if (corrected === original) return { status: 'unchanged', original, ms: ms() }

  const intent = validateIntent(original, corrected, opts.mode, opts.language === 'english')
  if (intent) return fail('intent-changed', `Correction rejected: ${intent}`)

  return { status: 'corrected', original, corrected, ms: ms() }
}
