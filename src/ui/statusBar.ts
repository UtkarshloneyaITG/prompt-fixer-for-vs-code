import * as vscode from 'vscode'

export type Status = 'on' | 'off' | 'disconnected' | 'correcting' | 'corrected' | 'failed'
export type RestStatus = 'on' | 'off' | 'disconnected'

const LOOK: Record<Status, { text: string; label: string }> = {
  on: { text: '$(check) PromptPilot: ON', label: 'PromptPilot is on' },
  off: { text: '$(circle-slash) PromptPilot: OFF', label: 'PromptPilot is off' },
  disconnected: {
    text: '$(warning) PromptPilot: not connected',
    label: 'PromptPilot is not connected to Claude Code, so prompts are not corrected. Click to connect.',
  },
  correcting: { text: '$(sync~spin) Correcting...', label: 'PromptPilot is correcting your prompt' },
  corrected: { text: '$(pass-filled) Corrected', label: 'PromptPilot corrected your prompt' },
  failed: { text: '$(error) Correction failed', label: 'PromptPilot correction failed; the original prompt was kept' },
}

/**
 * Shows ON / OFF / not connected at rest; correcting/corrected/failed are momentary and fall back after a few seconds.
 * "ON" is only shown when prompts really are corrected, so it is never ON while Claude Code isn't connected.
 */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  private inFlight = 0
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly rest: () => RestStatus) {
    this.show(rest())
    this.item.show()
  }

  begin() {
    this.inFlight++
    this.show('correcting')
  }

  end(outcome: 'corrected' | 'failed' | 'rest') {
    this.inFlight = Math.max(0, this.inFlight - 1)
    if (this.inFlight) return
    if (outcome === 'rest') return this.refresh()
    this.show(outcome)
    this.timer = setTimeout(() => this.refresh(), 4000)
  }

  refresh() {
    if (!this.inFlight) this.show(this.rest())
  }

  private show(s: Status) {
    clearTimeout(this.timer)
    const disconnected = s === 'disconnected'
    this.item.command = disconnected ? 'promptpilot.connectClaudeCode' : 'promptpilot.showMenu'
    this.item.tooltip = disconnected ? 'Prompts are not corrected yet. Click to connect PromptPilot to Claude Code.' : 'PromptPilot: click for options'
    this.item.text = LOOK[s].text
    this.item.accessibilityInformation = { label: LOOK[s].label, role: 'button' }
    this.item.backgroundColor = s === 'failed' || disconnected ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
  }

  dispose() {
    clearTimeout(this.timer)
    this.item.dispose()
  }
}
