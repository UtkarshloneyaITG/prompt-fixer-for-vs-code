// Any OpenAI-style /chat/completions endpoint. NVIDIA's free API (integrate.api.nvidia.com) is the default.
import { SYSTEM_PROMPT, userMessage } from '../core/systemPrompt'
import { ProviderError, type AIProvider, type CorrectionResult, type PromptInput } from '../types'
import { abortReason, parseCorrection, providerError, reasonForStatus } from './provider'

export const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1'

export interface OpenAICompatibleOptions {
  apiKey: string
  model: string
  baseUrl: string
  /** Injected in tests. */
  fetch?: typeof fetch
}

export class OpenAICompatibleProvider implements AIProvider {
  constructor(private readonly opts: OpenAICompatibleOptions) {}

  async correctPrompt(input: PromptInput, signal?: AbortSignal): Promise<CorrectionResult> {
    const data = await this.chat(
      [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userMessage(input.original, input.mode, input.language) },
      ],
      // Reasoning models (Nemotron Ultra and similar) think before answering, and that thinking
      // counts against max_tokens; 1k ran out mid-answer on a 148-character prompt.
      // A pro brief is longer than the prompt it rewrites; a long prompt's brief ran out at the plain budget.
      input.mode === 'pro' ? Math.min(16000, 8192 + Math.ceil(input.original.length * 4)) : Math.min(16000, 4096 + Math.ceil(input.original.length * 2)),
      signal,
    )
    const choice = data.choices?.[0]
    if (choice?.finish_reason === 'length') {
      throw new ProviderError('invalid-response', 'The answer was cut off before it finished (the model ran out of tokens, often while reasoning)')
    }
    if (choice?.finish_reason === 'content_filter') throw providerError('refused')
    const content = choice?.message?.content
    if (typeof content !== 'string') throw providerError('invalid-response')
    return parseCorrection(content)
  }

  async testConnection(signal?: AbortSignal): Promise<void> {
    // A one-token request is the only check that covers the key, the model and the account together.
    await this.chat([{ role: 'user', content: 'Reply with OK.' }], 1, signal)
  }

  private async chat(messages: { role: string; content: string }[], maxTokens: number, signal?: AbortSignal) {
    const doFetch = this.opts.fetch ?? fetch
    let res: Response
    try {
      res = await doFetch(`${this.opts.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify({ model: this.opts.model, messages, temperature: 0, max_tokens: maxTokens, stream: false }),
        signal,
      })
    } catch (err) {
      throw providerError(signal?.aborted || (err as Error)?.name === 'AbortError' ? abortReason(signal) : 'network')
    }
    if (!res.ok) throw providerError(reasonForStatus(res.status, await res.text().catch(() => '')))
    try {
      return (await res.json()) as { choices?: { finish_reason?: string; message?: { content?: unknown } }[] }
    } catch {
      throw providerError('invalid-response')
    }
  }
}
