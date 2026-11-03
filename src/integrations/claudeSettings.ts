// Reads Claude Code's documented user settings file. No VS Code imports, so it is unit-testable.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const PLUGIN_ID = 'promptpilot@promptpilot'

/** Whether Claude Code has the PromptPilot mod enabled. Without it, no prompt is ever corrected. */
export function claudeConnected(): boolean {
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
    return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).enabledPlugins?.[PLUGIN_ID] === true
  } catch {
    return false
  }
}
