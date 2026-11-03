import { defineConfig } from '@vscode/test-cli'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export default defineConfig({
  files: 'out/test/integration/**/*.test.js',
  // Isolated profile: no other extensions, no user settings.
  launchArgs: ['--disable-extensions'],
  // Claude Code reads and writes this folder instead of ~/.claude, so the Connect test never touches real settings.
  env: { CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'promptpilot-claude-')) },
  mocha: { ui: 'tdd', timeout: 90000 },
})
