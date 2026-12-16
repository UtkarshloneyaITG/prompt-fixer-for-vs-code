// Search terms for pro mode's file hints, taken from what the developer wrote themselves: the tokens
// codeProtector masked (paths, identifiers, versions…) and pasted blocks such as stack traces.
// Nothing here leaves the machine; the blocks are read locally only.
import { EXTENSIONS } from './codeProtector'

export type KeywordKind = 'path' | 'identifier' | 'version' | 'env' | 'word'

export interface Keyword {
  term: string
  kind: KeywordKind
  /** Written by the developer (or found in what they pasted), not suggested by the model. */
  fromUser: boolean
}

const FILE_RE = new RegExp(String.raw`^[\w.@-]+\.(?:${EXTENSIONS})$`, 'i')
// A path:line reference inside free text (stack traces, compiler output).
const PATH_IN_TEXT_RE = new RegExp(String.raw`(?:[\w.@-]+[\\/])*[\w.@-]+\.(?:${EXTENSIONS})(?=$|[^\w.])`, 'gi')
// "at handleLogin (" in JS traces, "in login_user" at the end of a Python frame line.
const FRAME_RE = /\bat\s+(?:async\s+)?(?:new\s+)?([\w$.<>]+)\s*\(|,\s*in\s+([\w$]+)\s*$/gm

// Objects whose members developers name in prompts ("process.env", "res.json"): language and framework
// APIs, not this project's files, unless the part after the dot is a source-file extension ("app.js").
const COMMON_RECEIVERS = new Set(['console', 'process', 'window', 'document', 'globalThis', 'this', 'self', 'res', 'req', 'request', 'response', 'ctx', 'app', 'router', 'JSON', 'Math', 'Object', 'Array', 'Promise', 'Date', 'Number', 'String', 'os', 'fs', 'path', 'util', 'module', 'exports', 'require', 'navigator', 'location', 'localStorage', 'sessionStorage'])
const SOURCE_EXT_RE = /^(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|cs|cpp|cc|c|h|hpp|php|swift|dart|vue|svelte|astro|scala)$/i
const MEMBER_RE = /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/

function classify(token: string): Keyword | undefined {
  const call = /\(\)$/.test(token.trim())
  let t = token.trim().replace(/\(\)$/, '')
  if (MEMBER_RE.test(t)) {
    const [head, tail] = t.split('.')
    if (COMMON_RECEIVERS.has(head) && !SOURCE_EXT_RE.test(tail)) return undefined
    if (call) return { term: t, kind: 'identifier', fromUser: true }
  }
  if (/\s|@|^#|^node:/.test(t)) return undefined // commands, emails, issue refs, Node internals
  const url = /^[a-z][\w+.-]*:\/\/[^/\s]+(\/[^\s?#]*)?/i.exec(t)
  if (url) return url[1] && url[1] !== '/' ? { term: url[1], kind: 'path', fromUser: true } : undefined
  t = t.replace(/^['"`]|['"`]$/g, '')
  if (/[\\/]/.test(t) || FILE_RE.test(t)) return /node_modules/.test(t) ? undefined : { term: t, kind: 'path', fromUser: true }
  if (/^v\d+(?:\.\d+)*$/i.test(t)) return { term: t, kind: 'version', fromUser: true }
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(t)) return { term: t, kind: 'env', fromUser: true }
  if (/^[a-z][a-z0-9]*[A-Z]\w*$/.test(t) || /^[A-Z][a-z0-9]+[A-Z]\w*$/.test(t) || /^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(t)) {
    return { term: t, kind: 'identifier', fromUser: true }
  }
  return undefined // plain words, hashes and the rest: the model's keywords cover words
}

export function localKeywords(tokens: string[], blocks: string[]): Keyword[] {
  const found: (Keyword | undefined)[] = tokens.map(classify)
  for (const block of blocks) {
    for (const m of block.matchAll(FRAME_RE)) {
      const name = (m[1] ?? m[2]).split('.').pop()
      if (name) found.push(classify(name))
    }
    for (const m of block.matchAll(PATH_IN_TEXT_RE)) {
      if (!/node:|node_modules/.test(block.slice(Math.max(0, m.index - 14), m.index + m[0].length))) found.push(classify(m[0]))
    }
  }
  return dedupe(found)
}

// Words that describe the request, not the code: models suggest them, and they match half of any project.
const GENERIC_TERMS = new Set([
  'fix', 'fixes', 'fixed', 'error', 'errors', 'bug', 'bugs', 'issue', 'issues', 'problem', 'problems', 'page', 'pages',
  'broken', 'break', 'work', 'working', 'works', 'crash', 'crashes', 'fail', 'fails', 'failed', 'failing', 'failure',
  'help', 'change', 'changes', 'update', 'add', 'remove', 'make', 'check', 'code', 'file', 'files', 'function',
  'feature', 'thing', 'stuff', 'please', 'new', 'old', 'not', 'wrong', 'happen', 'happens', 'try',
])

export function modelKeywords(terms: string[]): Keyword[] {
  const useful = terms.map((t) => t.trim()).filter((t) => t.length >= 3 && !GENERIC_TERMS.has(t.toLowerCase()))
  return dedupe(useful.map((term) => ({ term, kind: 'word' as const, fromUser: false })), true)
}

function dedupe(list: (Keyword | undefined)[], ignoreCase = false): Keyword[] {
  const seen = new Set<string>()
  return list.filter((k): k is Keyword => {
    if (!k) return false
    const key = ignoreCase ? k.term.toLowerCase() : k.term
    return !seen.has(key) && !!seen.add(key)
  })
}
