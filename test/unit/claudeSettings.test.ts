import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeConnected } from '../../src/integrations/claudeSettings'

const saved = process.env.CLAUDE_CONFIG_DIR
afterEach(() => {
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = saved
})

function configWith(settings: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'pp-claude-'))
  if (settings !== undefined) writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings))
  process.env.CLAUDE_CONFIG_DIR = dir
}

describe('claudeConnected', () => {
  it('is true once Claude Code has the mod enabled', () => {
    configWith({ enabledPlugins: { 'promptpilot@promptpilot': true } })
    expect(claudeConnected()).toBe(true)
  })

  it.each([
    ['no settings file', undefined],
    ['no plugins', { theme: 'dark' }],
    ['the mod disabled', { enabledPlugins: { 'promptpilot@promptpilot': false } }],
    ['another plugin only', { enabledPlugins: { 'other@market': true } }],
  ])('is false with %s', (_n, settings) => {
    configWith(settings)
    expect(claudeConnected()).toBe(false)
  })
})
