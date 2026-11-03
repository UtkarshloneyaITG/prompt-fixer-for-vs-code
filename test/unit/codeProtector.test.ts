import { describe, expect, it } from 'vitest'
import { placeholder, protect, restore, validatePlaceholders } from '../../src/core/codeProtector'

const tokensOf = (s: string) => protect(s).tokens

describe('protect', () => {
  it('protects the spec example exactly', () => {
    const text = 'fix the bug in src/auth/login.ts and dont change\nthe function validateUser() or the /api/auth/login endpoint'
    const { masked, tokens } = protect(text)
    expect(tokens).toEqual(expect.arrayContaining(['src/auth/login.ts', 'validateUser()', '/api/auth/login']))
    expect(masked).not.toMatch(/login\.ts|validateUser|\/api/)
    expect(masked).toContain('dont change')
  })

  it.each([
    ['fenced code', 'fix this\n```ts\nconst a = 1\n```\nthanks', '```ts\nconst a = 1\n```'],
    ['unterminated fence', 'see\n```\nnpm run x', '```\nnpm run x'],
    ['inline code', 'rename `oldName` please', '`oldName`'],
    ['url', 'read https://example.com/docs?a=1. then fix', 'https://example.com/docs?a=1'],
    ['windows path', 'open C:\\Users\\me\\app\\main.py now', 'C:\\Users\\me\\app\\main.py'],
    ['env var', 'set DATABASE_URL and $HOME and ${API_KEY}', 'DATABASE_URL'],
    ['scoped package', 'install @tanstack/react-query@5.2.0 now', '@tanstack/react-query@5.2.0'],
    ['package version', 'upgrade react@18.3.1 pls', 'react@18.3.1'],
    ['version', 'we are on v2.4.1-beta.3 now', 'v2.4.1-beta.3'],
    ['git hash', 'revert commit 3f2a9c1d please', '3f2a9c1d'],
    ['member access', 'read process.env.NODE_ENV first', 'process.env'],
    ['camelCase', 'the getUserById helper is slow', 'getUserById'],
    ['PascalCase', 'the UserService class breaks', 'UserService'],
    ['snake_case', 'the user_id column is null', 'user_id'],
    ['function call with args', 'call res.json(data) at the end', 'res.json(data)'],
    ['dotfile', 'add it to .gitignore and .env.local', '.gitignore'],
    ['route with params', 'the GET /users/:id/posts route', '/users/:id/posts'],
    ['shell line', 'run this:\n$ rm -rf node_modules && npm i', '$ rm -rf node_modules && npm i'],
    ['cli with flags', 'then run git commit -m "fix login" and push', 'git commit -m "fix login"'],
    ['cli subcommand', 'run npm install and then fix it', 'npm install'],
    ['email', 'mail dev@example.com about it', 'dev@example.com'],
    ['issue ref', 'this fixes #123 i think', '#123'],
  ])('protects %s', (_name, text, token) => {
    expect(tokensOf(text)).toContain(token)
  })

  // Markers Claude Code itself writes into the prompt: changing one breaks the image, file or paste it points at.
  it.each([
    ['an attached image', 'look at [Image #1] and fix teh layout', '[Image #1]'],
    ['a collapsed paste', '[Pasted text #1 +12 lines] fix teh bug', '[Pasted text #1 +12 lines]'],
    ['a file mention', 'see @README.md for teh details', '@README.md'],
    ['a file mention with a path and lines', 'see @src/utils/date.ts#5-10 pls', '@src/utils/date.ts#5-10'],
    ['a paste marker', 'fix this:\n<pasted_content id="a1b2">\nboom\n</pasted_content id="a1b2">', '<pasted_content id="a1b2">'],
    ['a closing paste marker', 'fix this:\n<pasted_content id="a1b2">\nboom\n</pasted_content id="a1b2">', '</pasted_content id="a1b2">'],
    ['an HTML tag', 'the <button type="submit"> does nothing', '<button type="submit">'],
  ])('protects %s whole', (_name, text, token) => {
    expect(tokensOf(text)).toContain(token)
  })

  it.each([
    ['a line ending in a brace or semicolon', 'this is broken\nfunction add(a, b) { return a - b }\nplese fix', 'function add(a, b) { return a - b }'],
    ['a declaration', 'why is this NaN\nconst total = price * qty\nthanks', 'const total = price * qty'],
    ['an arrow function', 'simplify this\nitems.map(x => x * 2)\npls', 'items.map(x => x * 2)'],
    ['a SQL statement', 'too slow:\nSELECT * FROM orders WHERE total > 10\nhelp', 'SELECT * FROM orders WHERE total > 10'],
  ])('protects unfenced code: %s', (_name, text, line) => {
    expect(tokensOf(text)).toContain(line)
  })

  it.each([
    'if the user is offline, queue the request',
    'return the list sorted by date',
    'import the data from the old system',
    'select the best option for the user',
  ])('does not mistake English for code: %s', (text) => {
    expect(tokensOf(text)).toEqual([])
  })

  it('leaves everyday English that looks like a command alone', () => {
    const { tokens } = protect('make sure it works and go to the settings page, then code review it')
    expect(tokens).toEqual([])
  })

  it('does not swallow sentence punctuation after a path', () => {
    const { masked, tokens } = protect('look at src/app.ts.')
    expect(tokens).toEqual(['src/app.ts'])
    expect(masked.endsWith('.')).toBe(true)
  })

  it('round-trips every input exactly', () => {
    const samples = [
      'create a api for user login and make sure it validate email and password and store token in local storage also add error handeling',
      'in `utils.ts` the fn formatDate(d) returns NaN for 2024-01-01, check moment@2.29.4 vs dayjs',
      '## Tasks\n- fix src/a.ts\n- run `npm test`\n\n```py\nprint("hi")\n```',
    ]
    for (const s of samples) {
      const { masked, tokens } = protect(s)
      expect(restore(masked, tokens)).toBe(s)
    }
  })
})

describe('validatePlaceholders', () => {
  const sent = `fix ${placeholder(0)} and ${placeholder(1)}`

  it('accepts every placeholder exactly once, in any order', () => {
    expect(validatePlaceholders(sent, `Fix ${placeholder(1)} and ${placeholder(0)}.`, 2)).toBeNull()
  })
  it('rejects a missing placeholder', () => {
    expect(validatePlaceholders(sent, `Fix ${placeholder(0)}.`, 2)).toBe('missing')
  })
  it('rejects a duplicated placeholder', () => {
    expect(validatePlaceholders(sent, `Fix ${placeholder(0)}, ${placeholder(0)} and ${placeholder(1)}.`, 2)).toBe('duplicated')
  })
  it('rejects an invented placeholder', () => {
    expect(validatePlaceholders(sent, `Fix ${placeholder(0)}, ${placeholder(1)}, ${placeholder(2)}.`, 2)).toBe('unknown')
  })
  it.each([
    ['brackets changed', `Fix [PP0] and ${placeholder(1)}.`],
    ['space inserted', `Fix ⟦PP 0⟧ and ${placeholder(1)}.`],
  ])('rejects a modified placeholder (%s)', (_n, received) => {
    expect(validatePlaceholders(sent, received, 2)).not.toBeNull()
  })
  it('rejects stray marker characters', () => {
    expect(validatePlaceholders(sent, `Fix ${placeholder(0)} and ${placeholder(1)} ⟧`, 2)).toBe('malformed')
  })
})
