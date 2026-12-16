import * as assert from 'node:assert'
import { request } from 'node:http'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as vscode from 'vscode'
import { BRIDGE_FILE, type BridgeInfo } from '../../src/bridge/server'
import { makeFindHints } from '../../src/search/workspaceSearch'
import { readSettings } from '../../src/config'

interface Api {
  bridgeInfo(): BridgeInfo | undefined
}

function post(info: BridgeInfo, body: unknown) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: info.port, path: '/v1/correct', method: 'POST', headers: { 'content-type': 'application/json', 'x-promptpilot-token': info.token } },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }))
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

suite('PromptPilot extension', () => {
  let api: Api

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<Api>('promptpilot.promptpilot')
    assert.ok(ext, 'extension is installed in the test host')
    api = await ext.activate()
  })

  test('pro hints name the parallel login routes and never a secret file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pp-project-'))
    for (const v of ['v1', 'v2', 'v3']) {
      mkdirSync(join(root, 'server', 'routes', v), { recursive: true })
      writeFileSync(join(root, 'server', 'routes', v, 'auth.js'), `router.post('/api/${v}/login', login)\n`)
    }
    writeFileSync(join(root, '.env'), 'LOGIN_SECRET=abc\n')
    writeFileSync(join(root, 'credentials.json'), '{"login":"x"}\n')
    const hints = await makeFindHints(root)([{ term: 'login', kind: 'word', fromUser: false }], new AbortController().signal)
    for (const v of ['v1', 'v2', 'v3']) assert.ok(hints.includes(`server/routes/${v}/auth.js`), hints)
    assert.ok(hints.includes("Several login matches exist; the prompt doesn't say which one."), hints)
    assert.ok(!hints.includes('.env') && !hints.includes('credentials'), hints)
  })

  test('pro waits 15 s by default but keeps a wait the user chose', async () => {
    const c = () => vscode.workspace.getConfiguration('promptpilot')
    try {
      await c().update('mode', 'pro', vscode.ConfigurationTarget.Global)
      assert.strictEqual(readSettings().timeoutMs, 15000)
      await c().update('timeoutMs', 8000, vscode.ConfigurationTarget.Global)
      assert.strictEqual(readSettings().timeoutMs, 8000)
      await c().update('mode', 'quick', vscode.ConfigurationTarget.Global)
      await c().update('timeoutMs', undefined, vscode.ConfigurationTarget.Global)
      assert.strictEqual(readSettings().timeoutMs, 8000)
    } finally {
      await c().update('mode', undefined, vscode.ConfigurationTarget.Global)
      await c().update('timeoutMs', undefined, vscode.ConfigurationTarget.Global)
    }
  })

  test('registers every contributed command', async () => {
    const all = await vscode.commands.getCommands(true)
    for (const id of ['promptpilot.showMenu', 'promptpilot.correctSelection', 'promptpilot.toggleAutoCorrect', 'promptpilot.undoLastCorrection', 'promptpilot.setApiKey', 'promptpilot.testConnection', 'promptpilot.connectClaudeCode']) {
      assert.ok(all.includes(id), `${id} is registered`)
    }
  })

  test('keeps its bridge file out of the real home folder', () => {
    const home = process.env.PROMPTPILOT_HOME
    assert.ok(home, 'PROMPTPILOT_HOME is set for test runs')
    assert.ok(BRIDGE_FILE.startsWith(home!), `bridge file ${BRIDGE_FILE} is inside ${home}`)
  })

  test('starts the bridge and publishes it for the Claude Code mod', () => {
    const info = api.bridgeInfo()
    assert.ok(info && info.port > 0)
    assert.ok(existsSync(BRIDGE_FILE))
    assert.strictEqual(JSON.parse(readFileSync(BRIDGE_FILE, 'utf8')).token, info.token)
  })

  test('passes the original prompt through when no API key is set', async () => {
    const r = await post(api.bridgeInfo()!, { text: 'fix teh bug', origin: 'composer' })
    assert.deepStrictEqual(r, { status: 200, body: { action: 'pass' } })
  })

  test('passes prompts through when automatic correction is off', async () => {
    await vscode.workspace.getConfiguration('promptpilot').update('autoCorrect', false, vscode.ConfigurationTarget.Global)
    try {
      const r = await post(api.bridgeInfo()!, { text: 'fix teh bug', origin: 'composer' })
      assert.deepStrictEqual(r.body, { action: 'pass' })
    } finally {
      await vscode.workspace.getConfiguration('promptpilot').update('autoCorrect', undefined, vscode.ConfigurationTarget.Global)
    }
  })

  test('opens the settings page in one tab, however often it is asked for', async () => {
    await vscode.commands.executeCommand('promptpilot.openSettings')
    await vscode.commands.executeCommand('promptpilot.openSettings')
    const find = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.label === 'PromptPilot Settings')
    // The tab list updates shortly after the panel is created.
    for (let i = 0; i < 30 && !find().length; i++) await new Promise((r) => setTimeout(r, 100))
    const tabs = find()
    assert.strictEqual(tabs.length, 1, `tabs: ${vscode.window.tabGroups.all.flatMap((g) => g.tabs).map((t) => t.label).join(', ')}`)
    await vscode.window.tabGroups.close(tabs)
  })

  test('adds the PromptPilot sidebar view', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.promptpilot')
    await vscode.commands.executeCommand('promptpilot.settingsView.focus')
  })

  test('defaults the output language to keep', () => {
    assert.strictEqual(vscode.workspace.getConfiguration('promptpilot').get('outputLanguage'), 'keep')
  })

  test('Connect installs the mod so Claude Code records it as enabled', async function () {
    // CI machines have no Claude Code; this test needs the real `claude` CLI.
    try {
      execSync('claude --version', { stdio: 'ignore', timeout: 30_000 })
    } catch {
      return this.skip()
    }
    const dir = process.env.CLAUDE_CONFIG_DIR
    assert.ok(dir && !dir.includes('.claude'), 'runs only against the throwaway Claude config folder')
    const settings = join(dir, 'settings.json')
    assert.ok(!existsSync(settings) || !readFileSync(settings, 'utf8').includes('promptpilot@promptpilot'), 'starts unconnected')

    const ok = await vscode.commands.executeCommand<boolean>('promptpilot.connectClaudeCode')
    assert.strictEqual(ok, true)
    assert.strictEqual(JSON.parse(readFileSync(settings, 'utf8')).enabledPlugins['promptpilot@promptpilot'], true)
  })

  test('never writes API keys to settings', async () => {
    const inspect = vscode.workspace.getConfiguration('promptpilot').inspect('apiKey')
    assert.strictEqual(inspect?.globalValue, undefined)
  })
})
