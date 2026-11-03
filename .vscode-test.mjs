import { defineConfig } from '@vscode/test-cli'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export default defineConfig({
  files: 'out/test/integration/**/*.test.js',
  // Isolated profile: no other extensions, no user settings.
  launchArgs: ['--disable-extensions'],
  // Throwaway folders, so a test run never touches the real ~/.claude settings or the real
  // ~/.promptpilot bridge file (a test instance once overwrote the live one and left it stale).
  env: {
    CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'promptpilot-claude-')),
    PROMPTPILOT_HOME: mkdtempSync(join(tmpdir(), 'promptpilot-home-')),
  },
  mocha: { ui: 'tdd', timeout: 90000 },
})
