// The parts of pro mode's workspace search that need no VS Code API: running ripgrep within a
// time budget, matching file names, and reading git's changed files. Everything stays on this machine.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { Match } from '../core/hints'
import type { Keyword } from '../core/keywords'

/** Never searched or listed: dependencies, build output, lock files, minified files and secrets. */
export const SKIP_GLOBS = [
  '**/node_modules/**', '**/dist/**', '**/build/**', '**/out/**', '**/.git/**',
  '*.lock', 'package-lock.json', '*.min.*', '.env*', '*.pem', '*.key', '*secret*', '*credential*',
]
const MAX_MATCHES = 200
const MAX_NAME_MATCHES = 100

const exe = process.platform === 'win32' ? 'rg.exe' : 'rg'

/** The ripgrep binary that ships inside VS Code, wherever this VS Code version keeps it. */
export function findRipgrep(appRoot: string): string | undefined {
  const platform = `${process.platform}-${process.arch}`
  return [
    join(appRoot, 'node_modules', '@vscode', 'ripgrep', 'bin', exe),
    join(appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', exe),
    join(appRoot, 'node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', platform, exe),
    join(appRoot, 'node_modules', '@vscode', 'ripgrep-universal', 'bin', platform, exe),
  ].map((p) => resolve(p)).find(existsSync)
}

const globArgs = () => SKIP_GLOBS.flatMap((g) => ['--glob', `!${g}`])

/** Runs a program for at most budgetMs; whatever it printed by then is the result. Never rejects. */
function runFor(program: string, args: string[], cwd: string, budgetMs: number): Promise<string> {
  return new Promise((done) => {
    let out = ''
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      child.kill()
      done(out)
    }
    const child = spawn(program, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const timer = setTimeout(finish, budgetMs)
    child.stdout.on('data', (c: Buffer) => (out += c))
    child.on('error', finish) // not installed, not executable
    child.on('close', finish)
  })
}

/** Content search for every keyword that can appear in code text. `prefixArgs` exists for tests. */
export async function runRipgrep(rg: string, root: string, keywords: Keyword[], budgetMs: number, prefixArgs: string[] = []): Promise<Match[]> {
  // Versions ("v2") are matched against paths only; in file text they hit everything.
  const terms = keywords.filter((k) => k.kind !== 'version')
  // The developer's own terms get their own run, so the match cap is never filled by broad model terms first.
  const runs = [terms.filter((k) => k.fromUser), terms.filter((k) => !k.fromUser)].filter((t) => t.length)
  return (await Promise.all(runs.map((t) => searchText(rg, root, t, budgetMs, prefixArgs)))).flat()
}

async function searchText(rg: string, root: string, terms: Keyword[], budgetMs: number, prefixArgs: string[]): Promise<Match[]> {
  const args = [
    ...prefixArgs, '--json', '--max-count', '3', '--max-columns', '200', '--fixed-strings', '--ignore-case',
    ...terms.flatMap((k) => ['-e', k.term]), ...globArgs(), '--', '.',
  ]
  return parseRgJson(await runFor(rg, args, root, budgetMs), root, terms)
}

/** Every file ripgrep would search (it honours .gitignore), minus the skipped globs. */
export async function listFiles(rg: string, root: string, budgetMs: number): Promise<string[]> {
  const out = await runFor(rg, ['--files', ...globArgs(), '--', '.'], root, budgetMs)
  const lines = out.split(/\r?\n/)
  if (!out.endsWith('\n')) lines.pop() // cut off by the budget mid-name
  return lines.filter(Boolean).map((p) => rel(root, p))
}

/** ripgrep's --json output → matches. A line cut off by the budget is ignored. */
export function parseRgJson(stdout: string, root: string, keywords: Keyword[]): Match[] {
  const matches: Match[] = []
  for (const line of stdout.split('\n')) {
    if (matches.length >= MAX_MATCHES) break
    let event: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string }; submatches?: { match?: { text?: string } }[] } }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const d = event.data
    if (event.type !== 'match' || !d?.path?.text || !d.line_number) continue
    const text = (d.lines?.text ?? '').replace(/\r?\n$/, '')
    const hit = (d.submatches?.[0]?.match?.text ?? '').toLowerCase()
    const keyword = keywords.find((k) => k.term.toLowerCase() === hit) ?? keywords.find((k) => text.toLowerCase().includes(k.term.toLowerCase()))
    if (keyword) matches.push({ path: rel(root, d.path.text), line: d.line_number, text, keyword, inPath: false })
  }
  return matches
}

/** Files whose path matches a keyword: a path the user wrote, a word in the file name, a version folder. */
export function nameMatches(files: string[], keywords: Keyword[]): Match[] {
  // What the developer named is never crowded out by a broad model term ("index", "user").
  return [...namesFor(files, keywords.filter((k) => k.fromUser), Infinity), ...namesFor(files, keywords.filter((k) => !k.fromUser), MAX_NAME_MATCHES)]
}

function namesFor(files: string[], keywords: Keyword[], cap: number): Match[] {
  const matches: Match[] = []
  if (!keywords.length) return matches
  for (const file of files) {
    const lower = file.toLowerCase()
    const segments = lower.split('/')
    const name = segments[segments.length - 1].replace(/\.[^.]+$/, '')
    // "app.login", "loginForm", "auth-server" → words; "fixes" is not the word "fix".
    const words = file.split('/').pop()!.replace(/\.[^.]+$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
    for (const k of keywords) {
      const term = k.term.toLowerCase().replace(/\\/g, '/').replace(/^\.?\//, '')
      const hit =
        k.kind === 'path' ? lower === term || lower.endsWith('/' + term) || lower.startsWith(term + '/')
        : k.kind === 'version' ? segments.includes(term)
        : k.kind === 'env' ? false
        : k.kind === 'identifier' ? name.includes(term)
        : words.includes(term) || words.includes(term + 's')
      if (hit) matches.push({ path: file, line: 1, text: '', keyword: k, inPath: true })
      if (matches.length >= cap) return matches
    }
  }
  return matches
}

/** Drops matches for files that aren't there (a path the user mistyped, a file deleted meanwhile). */
export function filterExisting(matches: Match[], root: string): Match[] {
  return matches.filter((m) => existsSync(join(root, m.path)))
}

/** Of the paths a listing didn't find, those really not on disk (a listing can be cut short by its budget). */
export function stillMissing(paths: string[], root: string): string[] {
  return paths.filter((p) => !existsSync(join(root, p)))
}

/** Uncommitted files and those in the last 5 commits; empty outside a git repository. */
export async function gitChanged(root: string, budgetMs = 500): Promise<Set<string>> {
  const git = (args: string[]) =>
    new Promise<string>((done) => execFile('git', args, { cwd: root, timeout: budgetMs, windowsHide: true }, (err, out) => done(err ? '' : out)))
  const [status, log] = await Promise.all([git(['status', '--porcelain']), git(['log', '-n', '5', '--name-only', '--format='])])
  const paths = [
    ...status.split('\n').map((l) => l.slice(3).split(' -> ').pop()!.trim().replace(/^"|"$/g, '')),
    ...log.split('\n').map((l) => l.trim()),
  ]
  return new Set(paths.filter(Boolean))
}

const rel = (root: string, p: string) => relative(root, resolve(root, p)).replace(/\\/g, '/')
