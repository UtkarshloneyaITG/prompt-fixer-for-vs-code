import * as vscode from 'vscode'
import { processPrompt } from './core/promptProcessor'
import { pickSearchRoot } from './core/hints'
import { makeFindHints } from './search/workspaceSearch'
import { DEFAULT_MODELS, PROVIDER_LABELS, makeProvider, readSettings, update, type ProviderId, type Settings } from './config'
import { describeFailure } from './providers/provider'
import { SecretManager } from './security/secretManager'
import { redact } from './security/redaction'
import { StatusBar } from './ui/statusBar'
import { DiffDocuments, askPreview } from './ui/previewPanel'
import { SettingsUI } from './ui/settingsPanel'
import { protect } from './core/codeProtector'
import { runBenchmark } from './benchmark'
import { connectClaudeCode, openInClaudeCode, pluginCopyExists, syncPluginCopy } from './integrations/claudeCodeAdapter'
import { claudeConnected } from './integrations/claudeSettings'
import { ownsBridgeFile, removeBridgeFile, startBridge, writeBridgeFile, type Bridge, type BridgeReply } from './bridge/server'
import { MODES, type CorrectionMode, type ProcessResult } from './types'

// The mod asks the bridge for up to five 25 s rounds (~125 s) before sending the original;
// a preview decision has to fit in what is left of that, and never takes longer than a minute.
const MOD_BUDGET_MS = 120_000
const PREVIEW_MAX_MS = 60_000
const HISTORY_KEY = 'promptpilot.history'
const HISTORY_MAX = 50
const SKIP_MESSAGES = {
  empty: 'Type a prompt first.',
  'too-large': 'This prompt is over your size limit, so it would be sent unchanged.',
  'nothing-to-correct': 'Only code or technical content: it would be sent unchanged.',
  'reserved-marker': 'This prompt contains ⟦ or ⟧, so it would be sent unchanged.',
} as const

interface LastCorrection {
  original: string
  corrected: string
  source: 'claude' | 'editor'
  /** For editor corrections: where the corrected text now sits. */
  uri?: vscode.Uri
  range?: vscode.Range
}

interface HistoryEntry {
  at: number
  mode: CorrectionMode
  original: string
  corrected: string
}

let bridge: Bridge | undefined

export async function activate(context: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel('PromptPilot', { log: true })
  const info = (s: string) => log.info(redact(s))
  const secrets = new SecretManager(context.secrets)
  const status = new StatusBar(() => {
    const s = readSettings()
    if (!s.enabled || !s.autoCorrect) return 'off'
    return claudeConnected() ? 'on' : 'disconnected'
  })
  const docs = new DiffDocuments()
  let last: LastCorrection | undefined
  let lastFailureNotice = 0

  context.subscriptions.push(log, status, docs)

  /**
   * Runs the pipeline with the current settings. Never throws; logs metadata only.
   * `trial`: a test from the settings page, which shows its own messages and is never recorded.
   */
  async function correct(text: string, signal?: AbortSignal, trial = false, sessionCwd?: string): Promise<ProcessResult> {
    const s = readSettings()
    const notify = trial ? () => undefined : notifyFailure
    const key = await secrets.get(s.provider)
    if (!key) {
      notify('No API key is set. Open PromptPilot settings to add one.', true)
      return { status: 'failed', original: text, reason: 'invalid-key', message: 'Add an API key first.', ms: 0 }
    }
    const provider = makeProvider(s, key)
    if (typeof provider === 'string') {
      notify(provider, true)
      return { status: 'failed', original: text, reason: 'model-not-found', message: provider, ms: 0 }
    }

    status.begin()
    // Pro mode searches the project only when it is sure which one Claude is working in.
    const root = s.mode === 'pro' ? pickSearchRoot(sessionCwd, (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)) : undefined
    const findHints = root ? makeFindHints(root) : undefined
    const result = await processPrompt(text, provider, { mode: s.mode, language: s.outputLanguage, maxBytes: s.maxPromptBytes, timeoutMs: s.timeoutMs, signal, findHints })
    status.end(result.status === 'corrected' ? 'corrected' : result.status === 'failed' ? 'failed' : 'rest')

    const detail = result.status === 'failed' ? `${result.reason} (${result.message})` : result.status === 'skipped' ? result.reason : ''
    info(`correction ${result.status} ${detail} mode=${s.mode} provider=${s.provider} chars=${text.length} ms=${'ms' in result ? result.ms : 0}`)

    if (result.status === 'failed' && result.reason === 'timeout') {
      if (!trial) notifyTimeout(s.timeoutMs, PROVIDER_LABELS[s.provider])
    } else if (result.status === 'failed' && result.reason !== 'cancelled') notify(describeFailure(result.reason))
    if (result.status === 'skipped' && result.reason === 'too-large') {
      notify(`The prompt is over ${s.maxPromptBytes} bytes, so it was sent unchanged.`)
    }
    if (result.status === 'corrected' && s.historyEnabled && !trial) {
      const history = context.globalState.get<HistoryEntry[]>(HISTORY_KEY, [])
      const entry: HistoryEntry = { at: Date.now(), mode: s.mode, original: result.original, corrected: result.corrected }
      await context.globalState.update(HISTORY_KEY, [entry, ...history].slice(0, HISTORY_MAX))
    }
    return result
  }

  // Free provider tiers (NVIDIA's especially) vary from 1 s to well past 8 s, so a timeout comes with the fix one click away:
  // first a longer wait (15 s, then the one-minute maximum), then a faster model.
  function notifyTimeout(timeoutMs: number, provider: string) {
    if (Date.now() - lastFailureNotice < 30_000) return
    lastFailureNotice = Date.now()
    const next = timeoutMs < 15_000 ? 15_000 : timeoutMs < 60_000 ? 60_000 : undefined
    const label = next === 60_000 ? '1 minute' : '15 seconds'
    const action = next ? `Wait up to ${label}` : 'Choose a Faster Model'
    void vscode.window
      .showWarningMessage(`PromptPilot: ${provider} took longer than ${Math.round(timeoutMs / 1000)} s, so your original prompt was sent unchanged.`, action)
      .then(async (a) => {
        if (!a) return
        if (next) {
          await update('timeoutMs', next)
          void vscode.window.showInformationMessage(`PromptPilot will now wait up to ${label} for a correction.`)
        } else void vscode.commands.executeCommand('promptpilot.selectModel')
      })
  }

  // Failures are shown at most every 30 s so a flaky network doesn't bury the user in toasts.
  function notifyFailure(message: string, actionable = false) {
    if (Date.now() - lastFailureNotice < 30_000) return
    lastFailureNotice = Date.now()
    const actions = actionable ? ['Set API Key', 'Open Settings'] : []
    void vscode.window.showWarningMessage(`PromptPilot: ${message} Your original prompt was kept.`, ...actions).then((a) => {
      if (a === 'Set API Key') void vscode.commands.executeCommand('promptpilot.setApiKey')
      if (a === 'Open Settings') void vscode.commands.executeCommand('promptpilot.openSettings')
    })
  }

  // --- Claude Code bridge -------------------------------------------------

  async function onSubmittedPrompt(text: string, origin: string, signal: AbortSignal, cwd?: string): Promise<BridgeReply> {
    const s = readSettings()
    if (!s.enabled || !s.autoCorrect) return { action: 'pass' }
    const started = Date.now()
    const r = await correct(text, signal, false, cwd)
    if (r.status !== 'corrected') return { action: 'pass' }
    info(`claude prompt corrected (origin ${origin})`)

    if (s.preview) {
      const choice = await askPreview(docs, r.original, r.corrected, Math.max(3000, Math.min(PREVIEW_MAX_MS, MOD_BUDGET_MS - (Date.now() - started))), signal)
      if (choice === 'original') return { action: 'pass' }
      if (choice === 'edit') {
        await vscode.env.clipboard.writeText(r.corrected)
        return { action: 'hold', reason: 'PromptPilot copied the corrected prompt to your clipboard. Paste it, edit it, and press Send.' }
      }
    }
    last = { original: r.original, corrected: r.corrected, source: 'claude' }
    return { action: 'send', text: r.corrected }
  }

  try {
    bridge = await startBridge(onSubmittedPrompt, () => readSettings().maxPromptBytes)
    writeBridgeFile(bridge.info)
    info(`bridge listening on 127.0.0.1:${bridge.info.port}`)
  } catch (err) {
    log.error(`bridge failed to start: ${err instanceof Error ? err.message : 'unknown'}`)
  }
  // The window you are typing in should be the one that corrects (and shows progress).
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((w) => {
      if (!w.focused) return
      if (bridge) writeBridgeFile(bridge.info)
      // Claude Code's plugins can change outside VS Code (e.g. /plugin in a terminal).
      status.refresh()
    }),
  )
  // Another VS Code instance (or one that crashed) can leave its own bridge file behind while this window
  // keeps focus; reclaim it so prompts typed here keep reaching a live bridge.
  const reclaim = setInterval(() => {
    if (bridge && vscode.window.state.focused && !ownsBridgeFile(bridge.info)) {
      writeBridgeFile(bridge.info)
      info('bridge file reclaimed')
    }
  }, 15_000)
  context.subscriptions.push({ dispose: () => clearInterval(reclaim) })
  if (pluginCopyExists()) {
    try {
      syncPluginCopy(context.extensionPath)
    } catch {
      log.warn('could not refresh the Claude Code mod copy')
    }
  }

  // --- Editor commands ------------------------------------------------------

  async function correctSelection(): Promise<{ text: string } | undefined> {
    const editor = vscode.window.activeTextEditor
    if (!editor) {
      void vscode.window.showInformationMessage('PromptPilot: open an editor and select the text to correct.')
      return
    }
    const range = editor.selection.isEmpty ? editor.document.lineAt(editor.selection.active.line).range : editor.selection
    const original = editor.document.getText(range)
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'PromptPilot: correcting…', cancellable: true },
      (_p, token) => {
        const ac = new AbortController()
        token.onCancellationRequested(() => ac.abort())
        return correct(original, ac.signal)
      },
    )
    // A failed correction still hands back the original, so the user can always send it.
    if (r.status !== 'corrected') {
      if (r.status === 'unchanged') void vscode.window.showInformationMessage('PromptPilot: no corrections needed.')
      return { text: original }
    }
    const ok = await editor.edit((e) => e.replace(range, r.corrected))
    if (!ok) return
    const start = range.start
    const end = editor.document.positionAt(editor.document.offsetAt(start) + r.corrected.length)
    last = { original, corrected: r.corrected, source: 'editor', uri: editor.document.uri, range: new vscode.Range(start, end) }
    return { text: r.corrected }
  }

  async function undoLast() {
    if (!last) return void vscode.window.showInformationMessage('PromptPilot: there is no correction to undo.')
    if (last.source === 'claude') {
      await vscode.env.clipboard.writeText(last.original)
      return void vscode.window.showInformationMessage('PromptPilot: that prompt was already sent to Claude. Your original text is on the clipboard.')
    }
    const doc = await vscode.workspace.openTextDocument(last.uri!)
    if (doc.getText(last.range) !== last.corrected) {
      await vscode.env.clipboard.writeText(last.original)
      return void vscode.window.showInformationMessage('PromptPilot: the text has changed since the correction. Your original text is on the clipboard.')
    }
    const edit = new vscode.WorkspaceEdit()
    edit.replace(doc.uri, last.range!, last.original)
    await vscode.workspace.applyEdit(edit)
    last = undefined
  }

  // --- Settings commands -----------------------------------------------------

  async function setApiKey() {
    const s = readSettings()
    const key = await vscode.window.showInputBox({
      title: `PromptPilot: ${PROVIDER_LABELS[s.provider]} API key`,
      prompt: s.provider === 'nvidia' ? 'Create a free key at build.nvidia.com (starts with nvapi-). Stored in your OS keychain.' : 'Stored in your OS keychain via VS Code SecretStorage.',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim().length < 8 ? 'That key looks too short.' : undefined),
    })
    if (!key) return
    await secrets.set(s.provider, key)
    const test = await vscode.window.showInformationMessage(
      `PromptPilot: key saved. Prompts you correct will be sent to ${PROVIDER_LABELS[s.provider]}, with code, paths and identifiers masked.`,
      'Test Connection',
    )
    if (test) await testConnection()
  }

  async function checkConnection(): Promise<{ ok: boolean; message: string }> {
    const s = readSettings()
    const key = await secrets.get(s.provider)
    if (!key) return { ok: false, message: 'Add an API key first.' }
    const provider = makeProvider(s, key)
    if (typeof provider === 'string') return { ok: false, message: provider }
    try {
      await provider.testConnection(AbortSignal.timeout(Math.max(s.timeoutMs, 15_000)))
      return { ok: true, message: `Connected to ${PROVIDER_LABELS[s.provider]} using ${s.model}.` }
    } catch (err) {
      const reason = (err as { reason?: Parameters<typeof describeFailure>[0] }).reason ?? 'unknown'
      info(`connection test failed: ${reason}`)
      return { ok: false, message: describeFailure(reason) }
    }
  }

  async function testConnection() {
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'PromptPilot: testing connection…' }, checkConnection)
    if (r.ok) void vscode.window.showInformationMessage(`PromptPilot: ${r.message}`)
    else void vscode.window.showErrorMessage(`PromptPilot: ${r.message}`, 'Open Settings').then((a) => a && settingsUI.open())
  }

  /** Chat models the provider lists; empty when it lists none or can't be reached. */
  async function listModels(): Promise<string[]> {
    const s = readSettings()
    const key = await secrets.get(s.provider)
    if (!key || s.provider === 'anthropic' || !s.baseUrl) return []
    try {
      const res = await fetch(`${s.baseUrl.replace(/\/+$/, '')}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) })
      const data = (await res.json()) as { data?: { id: string }[] }
      return (data.data ?? []).map((m) => m.id).filter((id) => !/embed|rerank|safety|guard|reward|parse|vision|vl\b|clip|ocr/i.test(id)).sort()
    } catch {
      return []
    }
  }

  async function selectProvider() {
    const pick = await vscode.window.showQuickPick(
      (Object.keys(PROVIDER_LABELS) as ProviderId[]).map((id) => ({ label: PROVIDER_LABELS[id], id, picked: id === readSettings().provider })),
      { title: 'PromptPilot: AI provider' },
    )
    if (!pick) return
    await update('provider', pick.id)
    await update('model', '')
    if (pick.id === 'openai-compatible' && !readSettings().baseUrl) {
      const url = await vscode.window.showInputBox({ title: 'Base URL of the OpenAI-compatible API', value: 'https://api.openai.com/v1', ignoreFocusOut: true })
      if (url) await update('baseUrl', url.trim())
    }
    if (!(await secrets.get(pick.id))) await setApiKey()
  }

  async function selectModel() {
    const s = readSettings()
    const ids = await listModels()
    const typed = '$(edit) Enter a model ID…'
    const choice = ids.length
      ? await vscode.window.showQuickPick([typed, ...ids], { title: `PromptPilot: model (current: ${s.model})`, matchOnDescription: true })
      : typed
    if (!choice) return
    const model = choice === typed
      ? await vscode.window.showInputBox({ title: 'Model ID', value: s.model || DEFAULT_MODELS[s.provider], ignoreFocusOut: true })
      : choice
    if (model) await update('model', model.trim())
  }

  async function setMode() {
    const current = readSettings().mode
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Quick Fix', description: 'spelling, grammar, punctuation', mode: 'quick' as const },
        { label: 'Improve', description: 'also clarity and readability', mode: 'improve' as const },
        { label: 'Enhance', description: 'also organizes long instructions', mode: 'enhance' as const },
        { label: 'Pro', description: 'brief + likely files', mode: 'pro' as const },
      ].map((i) => ({ ...i, picked: i.mode === current })),
      { title: `PromptPilot: correction mode (current: ${current})` },
    )
    if (pick && MODES.includes(pick.mode)) await update('mode', pick.mode)
  }

  async function showMenu() {
    const s = readSettings()
    const items: (vscode.QuickPickItem & { run?: () => unknown })[] = [
      { label: '$(settings-gear) Open PromptPilot settings', run: () => settingsUI.open() },
      { label: s.autoCorrect ? '$(circle-slash) Turn automatic correction off' : '$(check) Turn automatic correction on', run: () => update('autoCorrect', !s.autoCorrect) },
      { label: `$(symbol-misc) Mode: ${s.mode}`, run: setMode },
      { label: `$(server) Provider: ${PROVIDER_LABELS[s.provider]}`, run: selectProvider },
      { label: `$(hubot) Model: ${s.model || '(not set)'}`, run: selectModel },
      { label: s.preview ? '$(eye-closed) Preview before sending: on' : '$(eye) Preview before sending: off', run: () => update('preview', !s.preview) },
      { label: '$(key) Set API key', run: setApiKey },
      { label: '$(plug) Test API connection', run: testConnection },
      { label: '$(link) Connect to Claude Code', run: () => vscode.commands.executeCommand('promptpilot.connectClaudeCode') },
      { label: '$(diff) Show last correction', run: () => vscode.commands.executeCommand('promptpilot.showLastCorrection') },
      { label: '$(discard) Undo last correction', run: undoLast },
    ]
    if (!s.enabled) items.unshift({ label: '$(power) Enable PromptPilot', run: () => update('enabled', true) })
    const pick = await vscode.window.showQuickPick(items, { title: `PromptPilot ${s.enabled && s.autoCorrect ? 'ON' : 'OFF'}` })
    await pick?.run?.()
  }

  async function connect() {
    const ok = await connectClaudeCode(context.extensionPath, info)
    status.refresh()
    await settingsUI.refresh()
    return ok
  }

  const settingsUI = new SettingsUI(context.extensionUri, {
    hasKey: async (p) => Boolean(await secrets.get(p)),
    saveKey: (p, k) => secrets.set(p, k),
    removeKey: (p) => secrets.delete(p),
    testConnection: checkConnection,
    listModels,
    connectClaude: async () => {
      await connect()
    },
    async tryCorrect(text) {
      const r = await correct(text, undefined, true)
      const tokens = protect(text).tokens
      if (r.status === 'corrected') return { ok: true, text: r.corrected, protected: tokens, message: `Corrected in ${(r.ms / 1000).toFixed(1)} s.` }
      if (r.status === 'unchanged') return { ok: true, text: r.original, protected: tokens, message: 'Already correct: Claude receives it as written.' }
      if (r.status === 'skipped') return { ok: false, text: '', protected: [], message: SKIP_MESSAGES[r.reason] }
      return { ok: false, text: '', protected: [], message: `${r.reason === 'invalid-key' && r.ms === 0 ? r.message : describeFailure(r.reason)} Claude would receive your original prompt.` }
    },
  }, String(context.extension.packageJSON.version ?? ''))
  context.subscriptions.push(settingsUI, vscode.window.registerWebviewViewProvider(SettingsUI.viewId, settingsUI))

  const register = (id: string, fn: (...a: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn))
  register('promptpilot.showMenu', showMenu)
  register('promptpilot.correctSelection', correctSelection)
  register('promptpilot.correctSelectionToClaude', async () => {
    const r = await correctSelection()
    if (!r) return
    await vscode.env.clipboard.writeText(r.text)
    await openInClaudeCode(r.text)
  })
  register('promptpilot.toggleAutoCorrect', async () => {
    const s = readSettings()
    await update('autoCorrect', !s.autoCorrect)
    void vscode.window.showInformationMessage(`PromptPilot: automatic correction ${s.autoCorrect ? 'off' : 'on'}.`)
  })
  register('promptpilot.undoLastCorrection', undoLast)
  register('promptpilot.showLastCorrection', () =>
    last ? docs.show(last.original, last.corrected) : vscode.window.showInformationMessage('PromptPilot: no correction yet in this window.'),
  )
  register('promptpilot.setMode', setMode)
  register('promptpilot.setApiKey', setApiKey)
  register('promptpilot.removeApiKey', async () => {
    const s = readSettings()
    await secrets.delete(s.provider)
    void vscode.window.showInformationMessage(`PromptPilot: ${PROVIDER_LABELS[s.provider]} API key removed.`)
  })
  register('promptpilot.testConnection', testConnection)
  register('promptpilot.selectProvider', selectProvider)
  register('promptpilot.selectModel', selectModel)
  register('promptpilot.connectClaudeCode', connect)
  register('promptpilot.showHistory', async () => {
    if (!readSettings().historyEnabled) return void vscode.window.showInformationMessage('PromptPilot: history is off. Enable "promptpilot.history.enabled" to keep corrections.')
    const history = context.globalState.get<HistoryEntry[]>(HISTORY_KEY, [])
    const pick = await vscode.window.showQuickPick(
      history.map((h) => ({ label: h.corrected.replace(/\s+/g, ' ').slice(0, 80), description: `${new Date(h.at).toLocaleString()} · ${h.mode}`, h })),
      { title: 'PromptPilot: correction history', placeHolder: history.length ? 'Pick one to compare' : 'No corrections recorded yet' },
    )
    if (pick) await docs.show(pick.h.original, pick.h.corrected)
  })
  register('promptpilot.clearHistory', async () => {
    await context.globalState.update(HISTORY_KEY, undefined)
    void vscode.window.showInformationMessage('PromptPilot: history cleared.')
  })
  register('promptpilot.openSettings', () => settingsUI.open())
  register('promptpilot.benchmarkModels', async () => {
    const s = readSettings()
    if (s.provider === 'anthropic') {
      return void vscode.window.showInformationMessage('PromptPilot: the benchmark tests NVIDIA (or OpenAI-compatible) models. Switch the provider first.')
    }
    // The key never leaves SecretStorage: the benchmark runs here, with the same key corrections use.
    const key = await secrets.get(s.provider)
    if (!key) return void vscode.window.showWarningMessage('PromptPilot: add your API key first.', 'Open Settings').then((a) => a && settingsUI.open())

    log.show(true)
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'PromptPilot: benchmarking models (about 5–10 minutes)', cancellable: true },
      (progress, token) => {
        const ac = new AbortController()
        token.onCancellationRequested(() => ac.abort())
        return runBenchmark({
          apiKey: key,
          baseUrl: s.baseUrl,
          // The benchmark grades corrections; pro's brief and keywords aren't what it scores.
          mode: s.mode === 'pro' ? 'enhance' : s.mode,
          signal: ac.signal,
          log: (line) => {
            info(`bench ${line}`)
            progress.report({ message: line.trim().slice(0, 90) })
          },
        })
      },
    )

    if (result.badKey) return void vscode.window.showErrorMessage(`PromptPilot: ${PROVIDER_LABELS[s.provider]} rejected the saved API key for every model.`)
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? context.globalStorageUri
    await vscode.workspace.fs.createDirectory(folder)
    const file = vscode.Uri.joinPath(folder, 'bench-results.json')
    await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(result, null, 2)))
    info(`bench results written to ${file.fsPath}`)
    if (!result.best) return void vscode.window.showWarningMessage('PromptPilot: no model completed the benchmark. See the PromptPilot output for details.')

    const picks = [...new Set([result.best, result.fastestGood].filter((m): m is string => Boolean(m)))]
    const fastNote = result.fastestGood && result.fastestGood !== result.best ? ` Fastest reliable: ${result.fastestGood}.` : ''
    const choice = await vscode.window.showInformationMessage(
      `PromptPilot benchmark done. Best: ${result.best}.${fastNote} Results are in bench-results.json.`,
      ...picks.map((m) => `Use ${m}`),
    )
    if (choice) {
      const model = choice.slice('Use '.length)
      await update('model', model)
      void vscode.window.showInformationMessage(`PromptPilot now uses ${model}.`)
    }
  })

  // A first run with no key goes straight to the place to paste one.
  const startup = readSettings()
  const hasKey = Boolean(await secrets.get(startup.provider))
  if (!context.globalState.get('promptpilot.welcomed') && !hasKey) {
    void context.globalState.update('promptpilot.welcomed', true)
    void vscode.window
      .showInformationMessage('PromptPilot: add your free NVIDIA API key to start correcting prompts.', 'Open Settings')
      .then((a) => a && settingsUI.open())
  } else if (hasKey && startup.enabled && startup.autoCorrect && !claudeConnected()) {
    // Set up but not connected: nothing gets corrected, so say so plainly, with the fix one click away.
    void vscode.window
      .showWarningMessage("PromptPilot isn't connected to Claude Code yet, so the prompts you send aren't corrected.", 'Connect Now')
      .then((a) => a && connect())
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('promptpilot')) return
      status.refresh()
      // Turning history off deletes what was kept.
      if (e.affectsConfiguration('promptpilot.history.enabled') && !readSettings().historyEnabled) {
        await context.globalState.update(HISTORY_KEY, undefined)
      }
    }),
  )

  return { bridgeInfo: () => bridge?.info, settings: (): Settings => readSettings() }
}

export async function deactivate() {
  if (!bridge) return
  removeBridgeFile(bridge.info)
  await bridge.close()
  bridge = undefined
}
