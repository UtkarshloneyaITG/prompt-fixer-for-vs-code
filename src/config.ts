import * as vscode from 'vscode'
import type { AIProvider, CorrectionMode, OutputLanguage } from './types'
import { AnthropicProvider, type Effort } from './providers/anthropicProvider'
import { NVIDIA_BASE_URL, OpenAICompatibleProvider } from './providers/openaiCompatibleProvider'

export type ProviderId = 'nvidia' | 'anthropic' | 'openai-compatible'

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  nvidia: 'NVIDIA (build.nvidia.com)',
  anthropic: 'Anthropic',
  'openai-compatible': 'OpenAI-compatible endpoint',
}

export const DEFAULT_MODELS: Record<ProviderId, string> = {
  nvidia: 'google/gemma-4-31b-it',
  anthropic: 'claude-opus-5-5',
  'openai-compatible': '',
}

export interface Settings {
  enabled: boolean
  autoCorrect: boolean
  mode: CorrectionMode
  outputLanguage: OutputLanguage
  provider: ProviderId
  model: string
  baseUrl: string
  effort: Effort
  preview: boolean
  timeoutMs: number
  maxPromptBytes: number
  historyEnabled: boolean
}

export function readSettings(): Settings {
  const c = vscode.workspace.getConfiguration('promptpilot')
  const provider = c.get<ProviderId>('provider', 'nvidia')
  return {
    enabled: c.get('enabled', true),
    autoCorrect: c.get('autoCorrect', true),
    mode: c.get<CorrectionMode>('mode', 'quick'),
    outputLanguage: c.get<OutputLanguage>('outputLanguage', 'keep'),
    provider,
    model: c.get<string>('model', '').trim() || DEFAULT_MODELS[provider],
    baseUrl: provider === 'nvidia' ? NVIDIA_BASE_URL : c.get<string>('baseUrl', '').trim(),
    effort: c.get<Effort>('effort', 'low'),
    preview: c.get('preview', false),
    timeoutMs: timeoutFor(c),
    maxPromptBytes: c.get('maxPromptBytes', 20480),
    historyEnabled: c.get('history.enabled', false),
  }
}

/** Pro writes a brief and searches the project, so it waits longer unless the user chose a wait. */
export const PRO_DEFAULT_TIMEOUT_MS = 15_000

function timeoutFor(c: vscode.WorkspaceConfiguration): number {
  const set = c.inspect<number>('timeoutMs')
  const chosen = set?.workspaceFolderValue ?? set?.workspaceValue ?? set?.globalValue
  if (chosen !== undefined) return chosen
  return c.get<string>('mode') === 'pro' ? PRO_DEFAULT_TIMEOUT_MS : c.get('timeoutMs', 8000)
}

export const update = (key: string, value: unknown) =>
  vscode.workspace.getConfiguration('promptpilot').update(key, value, vscode.ConfigurationTarget.Global)

/** Returns a reason the provider can't be built, or the provider. */
export function makeProvider(s: Settings, apiKey: string): AIProvider | string {
  if (!s.model) return 'Set "promptpilot.model" to a model ID.'
  if (s.provider === 'anthropic') return new AnthropicProvider({ apiKey, model: s.model, effort: s.effort })
  if (!/^https?:\/\//.test(s.baseUrl)) return 'Set "promptpilot.baseUrl" to your endpoint, for example https://api.openai.com/v1.'
  return new OpenAICompatibleProvider({ apiKey, model: s.model, baseUrl: s.baseUrl })
}
