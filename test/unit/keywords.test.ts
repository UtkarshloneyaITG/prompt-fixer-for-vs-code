import { describe, expect, it } from 'vitest'
import { localKeywords, modelKeywords } from '../../src/core/keywords'

describe('localKeywords', () => {
  it('turns protected tokens into typed keywords', () => {
    expect(localKeywords(['src/auth/login.ts', 'handleLogin', 'v2', 'API_BASE_URL', 'https://x.io/api/v2/login'], [])).toEqual([
      { term: 'src/auth/login.ts', kind: 'path', fromUser: true },
      { term: 'handleLogin', kind: 'identifier', fromUser: true },
      { term: 'v2', kind: 'version', fromUser: true },
      { term: 'API_BASE_URL', kind: 'env', fromUser: true },
      { term: '/api/v2/login', kind: 'path', fromUser: true },
    ])
  })

  it('ignores commands, emails, hashes and issue refs', () => {
    expect(localKeywords(['npm run build', 'a@b.com', '3da2da1', '#42'], [])).toEqual([])
  })

  it('pulls file:line references and paths out of a pasted stack trace', () => {
    const trace = 'TypeError: x is undefined\n    at handleLogin (src/auth/login.ts:42:7)\n    at node:internal/process/task_queues:95:5'
    const k = localKeywords([], [trace])
    expect(k).toContainEqual({ term: 'src/auth/login.ts', kind: 'path', fromUser: true })
    expect(k).toContainEqual({ term: 'handleLogin', kind: 'identifier', fromUser: true })
    expect(k.map((x) => x.term).join(' ')).not.toContain('node:internal')
  })

  it('reads a Python traceback too', () => {
    const k = localKeywords([], ['File "app/auth/views.py", line 12, in login_user'])
    expect(k).toContainEqual({ term: 'app/auth/views.py', kind: 'path', fromUser: true })
    expect(k).toContainEqual({ term: 'login_user', kind: 'identifier', fromUser: true })
  })

  it('treats method calls and well-known APIs as code, not file paths', () => {
    expect(localKeywords(['process.env', 'console.log()', 'res.json', 'authService.login()', 'config.json'], [])).toEqual([
      { term: 'authService.login', kind: 'identifier', fromUser: true },
      { term: 'config.json', kind: 'path', fromUser: true },
    ])
  })

  it('deduplicates terms', () => {
    expect(localKeywords(['handleLogin', 'handleLogin'], ['at handleLogin (a.ts:1)']).filter((k) => k.term === 'handleLogin').length).toBe(1)
  })
})

describe('modelKeywords: generic words', () => {
  it('drops words that describe the request rather than the code', () => {
    expect(modelKeywords(['login', 'error', 'fix', 'page', 'bug', 'js', 'auth']).map((k) => k.term)).toEqual(['login', 'auth'])
  })
})

describe('modelKeywords', () => {
  it('marks model terms as plain words not from the user', () => {
    expect(modelKeywords(['login', 'Login', ' auth '])).toEqual([
      { term: 'login', kind: 'word', fromUser: false },
      { term: 'auth', kind: 'word', fromUser: false },
    ])
  })
})
