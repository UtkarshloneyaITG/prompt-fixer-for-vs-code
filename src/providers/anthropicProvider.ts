import Anthropic from '@anthropic-ai/sdk'
import { CORRECTION_SCHEMA, SYSTEM_PROMPT, userMessage } from '../core/systemPrompt'
import type { AIProvider, CorrectionResult, FailureReason, PromptInput } from '../types'
import { abortReason, parseCorrection, providerError, reasonForStatus } from './provider'

export type Effort = 'low' | 'medium' | 'high' | ''

export interface AnthropicOptions {
  apiKey: string
  model: string
  effort: Effort
  /** Injected in tests. */
  fetch?: typeof fetch
}

export class AnthropicProvider implements AIProvider {
  private readonly client: Anthropic

  constructor(private readonly opts: AnthropicOptions) {
    // ponytail: no SDK retries; a correction that needs a retry is already too slow, so we fail open instead.
    this.client = new Anthropic({ apiKey: opts.apiKey, maxRetries: 0, fetch: opts.fetch })
  }

  async correctPrompt(input: PromptInput, signal?: AbortSignal): Promise<CorrectionResult> {
    let message: Anthropic.Message
    try {
      message = await this.client.messages.create(
        {
          model: this.opts.model,
          // Room for adaptive thinking plus the corrected prompt; enhance mode may lengthen it.
          max_tokens: Math.min(32000, 4096 + Math.ceil(input.original.length * 1.5)),
          system: SYSTEM_PROMPT,
          messages: [{ role: 'user', content: userMessage(input.original, input.mode, input.language) }],
          output_config: {
            format: { type: 'json_schema', schema: CORRECTION_SCHEMA },
            ...(this.opts.effort ? { effort: this.opts.effort } : {}),
          },
        },
        { signal },
      )
    } catch (err) {
      throw providerError(classify(err, signal))
    }

    if (message.stop_reason === 'refusal') throw providerError('refused')
    if (message.stop_reason === 'max_tokens') throw providerError('invalid-response')
    return parseCorrection(message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(''))
  }

  async testConnection(signal?: AbortSignal): Promise<void> {
    try {
      await this.client.models.retrieve(this.opts.model, {}, { signal })
    } catch (err) {
      throw providerError(classify(err, signal))
    }
  }
}

function classify(err: unknown, signal?: AbortSignal): FailureReason {
  if (err instanceof Anthropic.APIUserAbortError) return abortReason(signal)
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'timeout'
  if (err instanceof Anthropic.APIConnectionError) return 'network'
  if (err instanceof Anthropic.APIError && err.status !== undefined) {
    const type = (err.error as { error?: { type?: string } } | undefined)?.error?.type
    if (type === 'billing_error') return 'no-credits'
    if (type === 'overloaded_error') return 'provider-unavailable'
    return reasonForStatus(err.status, err.message)
  }
  return 'unknown'
}
