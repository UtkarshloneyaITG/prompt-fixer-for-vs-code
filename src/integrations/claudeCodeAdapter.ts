// Installs the PromptPilot mod into Claude Code with the documented `claude plugin` CLI,
// and the documented pre-fill URI as the fallback when the mod can't be used.
import * as vscode from 'vscode'
import { execFile } from 'node:child_process'
import { cpSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { PLUGIN_ID, claudeConnected } from './claudeSettings'
import { PROMPTPILOT_HOME } from '../bridge/server'

/** A stable copy outside the versioned extension folder, so updates don't break the marketplace path. */
export const PLUGIN_HOME = join(PROMPTPILOT_HOME, 'claude-plugin')

export function installCommands(): string[][] {
  return [
    ['plugin', 'marketplace', 'add', PLUGIN_HOME],
    ['plugin', 'install', PLUGIN_ID],
  ]
}

/** Refreshes the stable copy; a marketplace added from a folder is read in place, so the mod follows extension updates. */
export function syncPluginCopy(extensionPath: string) {
  cpSync(join(extensionPath, 'claude-plugin'), PLUGIN_HOME, { recursive: true, force: true })
}

export const pluginCopyExists = () => existsSync(PLUGIN_HOME)

function runClaude(args: string[]): Promise<{ ok: boolean; output: string; missing: boolean }> {
  return new Promise((resolve) => {
    // npm installs `claude` as a .cmd shim on Windows, which needs a shell; the arguments are fixed, quoted strings.
    const win = process.platform === 'win32'
    const argv = win ? args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : args
    execFile('claude', argv, { shell: win, timeout: 60_000, windowsHide: true }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim()
      const missing = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' || (/not recognized|not found/i.test(stderr) && !stdout)
      resolve({ ok: !err, output, missing })
    })
  })
}

/**
 * Installs the mod. The Connect button that calls this is the user's go-ahead: a second confirmation
 * pop-up was easy to dismiss, which left people with PromptPilot "ON" but never connected.
 * Returns whether Claude Code now has the mod enabled.
 */
export async function connectClaudeCode(extensionPath: string, log: (s: string) => void): Promise<boolean> {
  log('connecting to Claude Code')
  syncPluginCopy(extensionPath)

  const failure = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'PromptPilot: connecting to Claude Code…' },
    async () => {
      for (const args of installCommands()) {
        const r = await runClaude(args)
        log(`claude ${args.join(' ')}: ${r.ok ? 'ok' : 'failed'}`)
        if (r.missing) return 'missing'
        if (!r.ok) return `"claude ${args.join(' ')}" failed. ${r.output.slice(0, 300)}`
      }
      return claudeConnected() ? undefined : 'Claude Code did not record the plugin as enabled.'
    },
  )

  if (failure === 'missing') {
    await showManualSteps('The `claude` command was not found on your PATH.')
    return claudeConnected()
  }
  if (failure) {
    log(`connect failed: ${failure}`)
    const pick = await vscode.window.showErrorMessage(`PromptPilot could not connect to Claude Code. ${failure}`, 'Show Manual Steps')
    if (pick) await showManualSteps()
    return false
  }
  void vscode.window.showInformationMessage(
    'PromptPilot is connected to Claude Code. Run /reload-plugins in Claude Code (or start a new chat) so it takes effect.',
  )
  return true
}

async function showManualSteps(why?: string) {
  const steps = `/plugin marketplace add ${PLUGIN_HOME}\n/plugin install ${PLUGIN_ID}\n/reload-plugins`
  const copy = await vscode.window.showInformationMessage(
    `${why ? why + ' ' : ''}Type these into the Claude Code chat to finish connecting PromptPilot:`,
    { modal: true, detail: steps },
    'Copy Commands',
  )
  if (copy) await vscode.env.clipboard.writeText(steps)
}

/** Opens a new Claude Code tab with the prompt pre-filled (documented URI handler; it never auto-submits). */
export function openInClaudeCode(prompt: string) {
  const uri = vscode.Uri.parse(`${vscode.env.uriScheme}://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`)
  return vscode.env.openExternal(uri)
}
