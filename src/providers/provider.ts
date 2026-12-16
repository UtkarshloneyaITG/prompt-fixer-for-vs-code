// Pieces every provider shares: strict parsing of the model's answer and user-facing failure text.
import { ProviderError, type CorrectionResult, type FailureReason } from '../types'

/**
 * Never trust model output: anything but the exact shape is rejected.
 * Models without structured output may wrap the JSON in reasoning or a code fence,
 * so the outermost object is extracted first.
 */
export function parseCorrection(text: string): CorrectionResult {
  const json = firstObject(text.replace(/<think>[\s\S]*?<\/think>/gi, ''))
  let data: unknown
  try {
    data = JSON.parse(json ?? '')
  } catch {
    // Shape only, never content: enough to tell a cut-off answer from prose or broken JSON.
    const shape = json === undefined ? 'no complete JSON object' : 'object did not parse'
    throw new ProviderError('invalid-response', `The model did not return valid JSON (${text.length} chars, ${shape})`)
  }
  const d = data as Record<string, unknown>
  if (
    typeof d !== 'object' || d === null ||
    typeof d.corrected !== 'string' ||
    typeof d.changed !== 'boolean' ||
    typeof d.confidence !== 'number' || !(d.confidence >= 0 && d.confidence <= 1)
  ) {
    throw new ProviderError('invalid-response', 'The model returned an unexpected JSON shape')
  }
  const result: CorrectionResult = { corrected: d.corrected, changed: d.changed, confidence: d.confidence }
  // Search terms are a hint, never a reason to fail: anything malformed becomes "no terms".
  if ('keywords' in d) {
    result.keywords = Array.isArray(d.keywords)
      ? d.keywords.flatMap((k) => (typeof k === 'string' && k.trim() ? [k.trim()] : [])).slice(0, 6)
      : []
  }
  return result
}

const CONTROL_ESCAPES: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' }

/**
 * The first complete `{…}` object in the text, found by a scanner that knows when it is inside a string,
 * so braces in the prompt or in a note after the JSON don't confuse it. Raw line breaks and tabs inside
 * strings, which small models write when the prompt has several lines, are escaped on the way.
 * Nothing else is altered: anything still malformed fails JSON.parse as before.
 */
function firstObject(text: string): string | undefined {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  let out = ''
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') {
        out += ch + (text[++i] ?? '')
        continue
      }
      if (ch === '"') inString = false
      out += CONTROL_ESCAPES[ch] ?? ch
      continue
    }
    out += ch
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return out
  }
  return undefined
}

const MESSAGES: Record<FailureReason, string> = {
  'invalid-key': 'The API key was rejected. Run "PromptPilot: Set API Key".',
  'no-credits': 'Your provider account has run out of credits.',
  permission: 'This API key is not allowed to use the configured model.',
  'model-not-found': 'The configured model was not found. Check "promptpilot.model".',
  'rate-limited': 'Provider rate limit reached. Try again shortly.',
  'provider-unavailable': 'The provider is temporarily unavailable or overloaded.',
  timeout: 'The correction timed out.',
  cancelled: 'The correction was cancelled.',
  network: 'Could not reach the provider. Check your network connection.',
  refused: 'The model declined to correct this prompt.',
  'invalid-response': 'The model returned an invalid response.',
  'low-confidence': 'The model was not confident the correction kept your meaning.',
  'placeholder-mismatch': 'The correction altered protected code or identifiers, so it was discarded.',
  'intent-changed': 'The correction looked like it changed your meaning, so it was discarded.',
  unknown: 'The correction failed unexpectedly.',
}

export const describeFailure = (reason: FailureReason) => MESSAGES[reason]

// Provider error bodies are never forwarded, only the classified reason, so a key can't leak through them.
export const providerError = (reason: FailureReason) => new ProviderError(reason, MESSAGES[reason])

/** An aborted request: a deadline (AbortSignal.timeout) is a timeout, anything else a cancellation. */
export const abortReason = (signal?: AbortSignal): FailureReason =>
  (signal?.reason as Error | undefined)?.name === 'TimeoutError' ? 'timeout' : 'cancelled'

export function reasonForStatus(status: number, body = ''): FailureReason {
  if (status === 402 || /credit|quota|billing/i.test(body)) return 'no-credits'
  // NVIDIA rejects a wrong key with 403 "Authorization failed" rather than 401.
  if (status === 401 || (status === 403 && /authoriz|api key|invalid key/i.test(body))) return 'invalid-key'
  if (status === 403) return 'permission'
  if (status === 404) return 'model-not-found'
  if (status === 429) return 'rate-limited'
  if (status >= 500) return 'provider-unavailable'
  return 'invalid-response'
}
