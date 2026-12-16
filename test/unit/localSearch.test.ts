import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { filterExisting, findRipgrep, gitChanged, listFiles, nameMatches, parseRgJson, runRipgrep } from '../../src/search/localSearch'
import type { Match } from '../../src/core/hints'
import type { Keyword } from '../../src/core/keywords'

const kw = (term: string, kind: Keyword['kind'] = 'word', fromUser = false): Keyword => ({ term, kind, fromUser })
const match = (path: string): Match => ({ path, line: 1, text: '', keyword: kw('x'), inPath: false })

// The VS Code that the integration tests download, if present on this machine.
const testHost = existsSync('.vscode-test') ? readdirSync('.vscode-test').find((d) => d.startsWith('vscode-')) : undefined
const appRoot = testHost && readdirSync(join('.vscode-test', testHost)).map((d) => join('.vscode-test', testHost, d, 'resources', 'app')).find(existsSync)
const rg = appRoot ? findRipgrep(appRoot) : undefined

describe('local search', () => {
  it('parses ripgrep --json match lines into workspace-relative matches', () => {
    // A native absolute root, so the test means the same on Windows and on Linux CI.
    const root = join(tmpdir(), 'app')
    const out = JSON.stringify({ type: 'match', data: { path: { text: join(root, 'src', 'auth', 'login.ts') }, line_number: 42, lines: { text: 'export function handleLogin() {\n' }, submatches: [{ match: { text: 'handleLogin' } }] } })
    const [m] = parseRgJson(out + '\n{"type":"end"}\n{"type":"mat', root, [kw('handleLogin', 'identifier', true)])
    expect(m).toMatchObject({ path: 'src/auth/login.ts', line: 42, text: 'export function handleLogin() {', inPath: false })
    expect(m.keyword.term).toBe('handleLogin')
  })

  it('stops a slow search at the budget and returns what it has', async () => {
    const started = Date.now()
    // node stands in for a hung rg: it runs the script, and `--` hands the rg arguments to it unread.
    const r = await runRipgrep(process.execPath, '.', [kw('x')], 200, ['-e', 'setTimeout(()=>{},5000)', '--'])
    expect(Date.now() - started).toBeLessThan(600)
    expect(r).toEqual([])
  })

  it('returns no matches when the program is missing', async () => {
    expect(await runRipgrep('definitely-not-rg-xyz', '.', [kw('x')], 500)).toEqual([])
  })

  it('drops matches whose file does not exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    writeFileSync(join(dir, 'real.ts'), 'login')
    expect(filterExisting([match('real.ts'), match('src/nope.ts')], dir).map((m) => m.path)).toEqual(['real.ts'])
  })

  it('matches file names: a path the user wrote, a word in the name, a version folder', () => {
    const files = ['src/auth/login.ts', 'src/user.ts', 'server/routes/v2/auth.js', 'server/routes/v1/auth.js']
    const r = nameMatches(files, [kw('src/auth/login.ts', 'path', true), kw('login'), kw('v2', 'version', true)])
    expect(r.map((m) => [m.path, m.keyword.term]).sort()).toEqual([
      ['server/routes/v2/auth.js', 'v2'],
      ['src/auth/login.ts', 'login'],
      ['src/auth/login.ts', 'src/auth/login.ts'],
    ])
    expect(r.every((m) => m.inPath && m.line === 1)).toBe(true)
  })

  it('reads changed files from git status and the last commits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir })
    git('init', '-q')
    writeFileSync(join(dir, 'old.ts'), 'a')
    git('add', '.')
    git('commit', '-qm', 'one')
    writeFileSync(join(dir, 'new.ts'), 'b')
    const changed = await gitChanged(dir)
    expect([...changed].sort()).toEqual(['new.ts', 'old.ts'])
  })

  it('reads no changes outside a git repository', async () => {
    expect((await gitChanged(mkdtempSync(join(tmpdir(), 'pp-')))).size).toBe(0)
  })

  it.skipIf(!rg)('lists project files without secret files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    writeFileSync(join(dir, 'a.ts'), '')
    writeFileSync(join(dir, 'server.pem'), '')
    expect(await listFiles(rg!, dir, 1000)).toEqual(['a.ts'])
  })

  it('always matches the file the user named, however many other names match', () => {
    const files = [...Array.from({ length: 150 }, (_, i) => `src/m${i}/index.ts`), 'src/zeta/login.ts']
    const r = nameMatches(files, [kw('index'), kw('src/zeta/login.ts', 'path', true)])
    expect(r.map((x) => x.path)).toContain('src/zeta/login.ts')
  })

  it.skipIf(!rg)('always finds the identifier the user named, however many other lines match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    for (let i = 0; i < 120; i++) writeFileSync(join(dir, `a${i}.ts`), 'auth\nauth\nauth\n')
    writeFileSync(join(dir, 'zz.ts'), 'export function handleLogin() {}\n')
    const r = await runRipgrep(rg!, dir, [kw('auth'), kw('handleLogin', 'identifier', true)], 1000)
    expect(r.map((x) => x.path)).toContain('zz.ts')
  })

  it.skipIf(!rg)('finds content with the real ripgrep and skips secret files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pp-'))
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'login.ts'), 'export function handleLogin() {}\n')
    writeFileSync(join(dir, 'credentials.json'), '{"login":"x"}\n')
    const r = await runRipgrep(rg!, dir, [kw('handleLogin'), kw('login')], 1000)
    expect(r.map((m) => m.path)).toContain('src/login.ts')
    expect(r.map((m) => m.path)).not.toContain('credentials.json')
  })
})
