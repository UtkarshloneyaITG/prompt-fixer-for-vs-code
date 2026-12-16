import { describe, expect, it } from 'vitest'
import { focusMatches, formatHints, missingPaths, pickSearchRoot, rankHints, type Match, type Signals } from '../../src/core/hints'
import type { Keyword } from '../../src/core/keywords'

const kw = (term: string): Keyword => ({ term, kind: 'word', fromUser: false })
const m = (path: string, line: number, text: string, keyword = kw('login'), inPath = false): Match => ({ path, line, text, keyword, inPath })
const empty: Signals = { open: new Set(), changed: new Set() }
const fixture = [
  m('server/routes/v1/auth.js', 15, "router.post('/api/v1/login', login)"),
  m('server/routes/v2/auth.js', 22, "router.post('/api/v2/login', login)"),
  m('server/routes/v3/auth.ts', 9, "router.post('/api/v3/login', login)"),
  m('README.md', 3, 'Users can login with email.'),
]
const v2UserKeywordMatch = m('server/routes/v2/auth.js', 22, "router.post('/api/v2/login', login)", { term: 'v2', kind: 'version', fromUser: true }, true)
const manyMatches = (n: number) => Array.from({ length: n }, (_, i) => m(`src/mod${i}/file${i}.ts`, 1, 'login()'))

describe('rankHints / formatHints', () => {
  it('groups parallel versions and flags the ambiguity', () => {
    const r = rankHints(fixture, { open: new Set(['server/routes/v2/auth.js']), changed: new Set() })
    expect(r.groups[0].items.map((i) => i.path)).toEqual(['server/routes/v2/auth.js', 'server/routes/v1/auth.js', 'server/routes/v3/auth.ts'])
    expect(r.ambiguousOn).toBe('login')
    const text = formatHints(r)
    expect(text).toMatch(/^Likely relevant files \(keyword match, verify before relying on them\):/)
    expect(text).toContain("Several login matches exist; the prompt doesn't say which one.")
    expect(text).toContain('- v2: server/routes/v2/auth.js:22')
    expect(text).toContain('(open in editor)')
  })

  it('a version the user wrote picks the match and removes the ambiguity', () => {
    const r = rankHints([...fixture, v2UserKeywordMatch], empty)
    expect(r.groups[0].items[0].path).toBe('server/routes/v2/auth.js')
    expect(r.ambiguousOn).toBeUndefined()
  })

  it('ranks a changed file and a file-name hit above a plain mention', () => {
    const r = rankHints([m('src/notes.ts', 1, 'login'), m('src/auth/login.ts', 1, 'x', kw('login'), true), m('src/session.ts', 4, 'login')], { open: new Set(), changed: new Set(['src/session.ts']) })
    expect(r.groups.map((g) => g.items[0].path)).toEqual(['src/session.ts', 'src/auth/login.ts', 'src/notes.ts'])
  })

  it('keeps at most 5 groups and returns "" for none', () => {
    expect(rankHints(manyMatches(20), empty).groups.length).toBe(5)
    expect(formatHints({ groups: [] })).toBe('')
  })

  it('drops a label that holds a secret but keeps the path', () => {
    const r = rankHints([m('src/config.ts', 4, 'const API_KEY = "nvapi-abcdefghijklmnop"', kw('api'))], empty)
    expect(r.groups[0].items[0]).toMatchObject({ path: 'src/config.ts', line: 4 })
    expect(r.groups[0].items[0].label).toBeUndefined()
  })

  it('keeps a label with a long plain path or name', () => {
    const r = rankHints([m('src/a.ts', 1, "import x from '../components/authentication_and_session/LoginForm'")], empty)
    expect(r.groups[0].items[0].label).toBeDefined()
  })

  it.each([
    'const DB_PASSWORD = "Sup3rS3cret!"',
    "password: 'hunter2hunter2'",
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'url = postgres://admin:s3cretPw@db.internal:5432/app',
    "const githubToken = 'abcdefABCDEFabcdefABCDEFxyz'",
  ])('drops the label of a line that holds a secret: %s', (text) => {
    expect(rankHints([m('src/config.ts', 1, text, kw('login'))], empty).groups[0].items[0].label).toBeUndefined()
  })

  it('a version alone never makes a file a hint', () => {
    const v2 = { term: 'v2', kind: 'version' as const, fromUser: true }
    const r = rankHints([...fixture, m('server/v2/mailer.js', 1, '', v2, true), m('server/routes/v2/auth.js', 1, '', v2, true)], empty)
    const paths = r.groups.flatMap((g) => g.items.map((i) => i.path))
    expect(paths).not.toContain('server/v2/mailer.js')
    expect(paths[0]).toBe('server/routes/v2/auth.js')
  })

  it('leaves documentation out unless the user named it', () => {
    const r = rankHints([
      m('CLAUDE.md', 9, 'login flow notes', kw('login')),
      m('docs/auth.md', 1, '', kw('login'), true),
      m('app/routes/app.login.jsx', 1, '', kw('login'), true),
      m('README.md', 1, '', { term: 'README.md', kind: 'path', fromUser: true }, true),
    ], { open: new Set(['CLAUDE.md']), changed: new Set() })
    expect(r.groups.flatMap((g) => g.items.map((i) => i.path)).sort()).toEqual(['README.md', 'app/routes/app.login.jsx'])
  })

  it('names a file the user wrote that is not in the project, even with no other hints', () => {
    const user = { term: 'src/auth/login.ts', kind: 'path' as const, fromUser: true }
    expect(missingPaths([user, { term: '/api/v2/login', kind: 'path', fromUser: true }, kw('login')], [])).toEqual(['src/auth/login.ts'])
    expect(missingPaths([user], [m('src/auth/login.ts', 1, '', user, true)])).toEqual([])
    const text = formatHints({ groups: [], missing: ['src/auth/login.ts'] })
    expect(text).toMatch(/^Likely relevant files/)
    expect(text).toContain('Not found in this project: src/auth/login.ts')
  })

  it('leaves translation files out', () => {
    const r = rankHints([m('app/locales/ar.json', 1603, '"pickProvider": "x"', kw('provider')), m('src/i18n/en.json', 3, 'provider', kw('provider')), m('src/llm/provider.ts', 4, 'export class Provider {', kw('provider'))], empty)
    expect(r.groups.flatMap((g) => g.items.map((i) => i.path))).toEqual(['src/llm/provider.ts'])
  })

  it('lists nothing from the AI\'s other words when its most specific word matched nothing', () => {
    const user = { term: 'config/settings.py', kind: 'path' as const, fromUser: true }
    const keywords = [user, kw('nvidia'), kw('provider')]
    const providerHit = m('src/llm/provider.ts', 4, 'export class Provider {', kw('provider'))
    const userHit = m('config/settings.py', 1, '', user, true)
    expect(focusMatches(keywords, [providerHit, userHit])).toEqual([userHit])
    const nvidiaHit = m('src/llm/nvidia.ts', 1, 'nvidia', kw('nvidia'))
    expect(focusMatches(keywords, [providerHit, nvidiaHit])).toEqual([providerHit, nvidiaHit])
    expect(focusMatches([kw('login')], [])).toEqual([])
  })

  it('trims a long label to 60 characters', () => {
    const r = rankHints([m('src/a.ts', 1, `export function login() { ${'x'.repeat(100)} }`)], empty)
    expect(r.groups[0].items[0].label!.length).toBeLessThanOrEqual(60)
  })
})

describe('pickSearchRoot', () => {
  it('picks the search root only when the session folder is inside the window', () => {
    expect(pickSearchRoot('d:/app/server', ['d:/app'])).toBe('d:/app')
    expect(pickSearchRoot('d:/other', ['d:/app'])).toBeUndefined()
    expect(pickSearchRoot('d:/application', ['d:/app'])).toBeUndefined()
    expect(pickSearchRoot(undefined, ['d:/app'])).toBe('d:/app')
    expect(pickSearchRoot(undefined, ['d:/app', 'd:/lib'])).toBeUndefined()
    expect(pickSearchRoot(undefined, [])).toBeUndefined()
  })
})
