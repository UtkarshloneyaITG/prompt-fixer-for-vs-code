// The PromptPilot settings page. The same page runs as an editor tab and as the sidebar view.
// The API key only ever travels webview → extension: the page is told whether a key exists, never what it is.
import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROVIDER_LABELS, readSettings, update, type ProviderId } from '../config'
import { claudeConnected } from '../integrations/claudeSettings'

export interface SettingsDeps {
  hasKey(provider: ProviderId): Promise<boolean>
  saveKey(provider: ProviderId, key: string): Thenable<void>
  removeKey(provider: ProviderId): Thenable<void>
  testConnection(): Promise<{ ok: boolean; message: string }>
  listModels(): Promise<string[]>
  connectClaude(): Promise<void>
  /** Corrects text without recording it as the last correction or in history. */
  tryCorrect(text: string): Promise<{ ok: boolean; text: string; protected: string[]; message: string }>
}

// Every setting the page may change, with the values it may take. Anything else is ignored.
const WRITABLE: Record<string, 'boolean' | 'string' | 'number' | readonly string[]> = {
  enabled: 'boolean',
  autoCorrect: 'boolean',
  mode: ['quick', 'improve', 'enhance', 'pro'],
  outputLanguage: ['keep', 'english'],
  provider: ['nvidia', 'anthropic', 'openai-compatible'],
  model: 'string',
  baseUrl: 'string',
  effort: ['low', 'medium', 'high', ''],
  preview: 'boolean',
  timeoutMs: 'number',
  maxPromptBytes: 'number',
  'history.enabled': 'boolean',
}

const ANTHROPIC_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']

function validValue(key: string, value: unknown): boolean {
  const rule = WRITABLE[key]
  if (!rule) return false
  if (Array.isArray(rule)) return rule.includes(value as string)
  if (rule === 'number') return typeof value === 'number' && Number.isFinite(value) && value > 0
  return typeof value === rule && (rule !== 'string' || (value as string).length < 500)
}

export class SettingsUI implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'promptpilot.settingsView'
  private readonly webviews = new Set<vscode.Webview>()
  private panel: vscode.WebviewPanel | undefined
  private models = new Map<ProviderId, string[]>()
  private readonly disposables: vscode.Disposable[] = []

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly deps: SettingsDeps,
    /** Shown as the version chip next to the title. */
    private readonly version: string,
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('promptpilot') && this.refresh(true)),
      vscode.window.onDidChangeWindowState((w) => w.focused && this.refresh()),
    )
  }

  /** Opens (or focuses) the settings page in an editor tab. */
  open() {
    if (this.panel) return this.panel.reveal()
    this.panel = vscode.window.createWebviewPanel('promptpilot.settings', 'PromptPilot Settings', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    })
    this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'logo.svg')
    // Keep the webview itself: a disposed panel throws when its .webview is read.
    const webview = this.panel.webview
    this.attach(webview, 'page')
    this.panel.onDidDispose(() => {
      this.webviews.delete(webview)
      this.panel = undefined
    })
  }

  resolveWebviewView(view: vscode.WebviewView) {
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] }
    this.attach(view.webview, 'sidebar')
    view.onDidDispose(() => this.webviews.delete(view.webview))
    view.onDidChangeVisibility(() => view.visible && this.refresh())
  }

  private attach(webview: vscode.Webview, layout: 'page' | 'sidebar') {
    const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', f)).toString()
    const nonce = randomBytes(16).toString('base64')
    webview.html = readFileSync(join(this.extensionUri.fsPath, 'media', 'settings.html'), 'utf8')
      .replaceAll('{{csp}}', webview.cspSource)
      .replaceAll('{{nonce}}', nonce)
      .replaceAll('{{css}}', media('settings.css'))
      .replaceAll('{{js}}', media('settings.js'))
      .replaceAll('{{layout}}', layout)
      .replaceAll('{{version}}', this.version.replace(/[^\w.+-]/g, ''))
    this.webviews.add(webview)
    // A failed action must say so: a silent failure here once left Claude Code unconnected with no sign of it.
    webview.onDidReceiveMessage((m) =>
      this.onMessage(webview, m).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        void vscode.window.showErrorMessage(`PromptPilot: ${message}`)
        void webview.postMessage({ type: 'error', message })
      }),
    )
  }

  private async onMessage(webview: vscode.Webview, m: { type?: string; key?: string; value?: unknown; text?: unknown }) {
    const provider = readSettings().provider
    switch (m.type) {
      case 'ready':
        return this.refresh(true)
      case 'set':
        if (typeof m.key === 'string' && validValue(m.key, m.value)) {
          await update(m.key, m.value)
          if (m.key === 'provider') await update('model', '')
        }
        return
      case 'saveKey':
        if (typeof m.value !== 'string' || m.value.trim().length < 8) {
          return webview.postMessage({ type: 'keyResult', ok: false, message: 'That key looks too short.' })
        }
        await this.deps.saveKey(provider, m.value)
        this.models.delete(provider)
        await webview.postMessage({ type: 'keyResult', ok: true, message: 'Key saved.' })
        return this.refresh(true)
      case 'removeKey':
        await this.deps.removeKey(provider)
        return this.refresh()
      case 'test':
        return webview.postMessage({ type: 'testResult', ...(await this.deps.testConnection()) })
      case 'connect':
        await this.deps.connectClaude()
        return this.refresh()
      case 'try':
        if (typeof m.text !== 'string') return
        return webview.postMessage({ type: 'tryResult', ...(await this.deps.tryCorrect(m.text)) })
      case 'openJson':
        return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:promptpilot.promptpilot')
      default:
        return
    }
  }

  /** Sends the current state to every open copy of the page. */
  async refresh(loadModels = false) {
    if (!this.webviews.size) return
    const s = readSettings()
    const hasKey = await this.deps.hasKey(s.provider)
    if (loadModels && hasKey && !this.models.has(s.provider)) {
      this.models.set(s.provider, s.provider === 'anthropic' ? ANTHROPIC_MODELS : await this.deps.listModels())
    }
    const state = {
      type: 'state',
      settings: s,
      hasKey,
      providerLabel: PROVIDER_LABELS[s.provider],
      claudeConnected: claudeConnected(),
      models: this.models.get(s.provider) ?? (s.provider === 'anthropic' ? ANTHROPIC_MODELS : []),
    }
    for (const w of this.webviews) void w.postMessage(state)
  }

  dispose() {
    this.panel?.dispose()
    for (const d of this.disposables) d.dispose()
  }
}
