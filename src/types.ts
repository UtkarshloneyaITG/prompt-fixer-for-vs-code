export type CorrectionMode = 'quick' | 'improve' | 'enhance' | 'pro'

export const MODES: readonly CorrectionMode[] = ['quick', 'improve', 'enhance', 'pro']

/** `keep`: fix only the English, leave other languages as written. `english`: translate everything to English. */
export type OutputLanguage = 'keep' | 'english'

export interface PromptInput {
  /** The text to correct. Protected tokens are already replaced by placeholders. */
  original: string
  mode: CorrectionMode
  language?: OutputLanguage
}

export interface CorrectionResult {
  corrected: string
  changed: boolean
  confidence: number
  /** Pro mode only: 0–6 search terms for the project's code. Absent in other modes. */
  keywords?: string[]
}

export interface AIProvider {
  correctPrompt(input: PromptInput, signal?: AbortSignal): Promise<CorrectionResult>
  /** Checks the key and model without spending tokens. */
  testConnection(signal?: AbortSignal): Promise<void>
}

/** Every failure the pipeline can report. The original prompt is preserved for all of them. */
export type FailureReason =
  | 'invalid-key'
  | 'no-credits'
  | 'permission'
  | 'model-not-found'
  | 'rate-limited'
  | 'provider-unavailable'
  | 'timeout'
  | 'cancelled'
  | 'network'
  | 'refused'
  | 'invalid-response'
  | 'low-confidence'
  | 'placeholder-mismatch'
  | 'intent-changed'
  | 'unknown'

export class ProviderError extends Error {
  constructor(readonly reason: FailureReason, message: string) {
    super(message)
    this.name = 'ProviderError'
  }
}

export type ProcessResult =
  | { status: 'corrected'; original: string; corrected: string; ms: number }
  | { status: 'unchanged'; original: string; ms: number }
  | { status: 'skipped'; original: string; reason: 'empty' | 'too-large' | 'nothing-to-correct' | 'reserved-marker' }
  | { status: 'failed'; original: string; reason: FailureReason; message: string; ms: number }
