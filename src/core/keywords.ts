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

function classify(token: string): Keyword | undefined {
  let t = token.trim().replace(/\(\)$/, '')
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

export function modelKeywords(terms: string[]): Keyword[] {
  return dedupe(terms.map((t) => t.trim()).filter(Boolean).map((term) => ({ term, kind: 'word' as const, fromUser: false })), true)
}

function dedupe(list: (Keyword | undefined)[], ignoreCase = false): Keyword[] {
  const seen = new Set<string>()
  return list.filter((k): k is Keyword => {
    if (!k) return false
    const key = ignoreCase ? k.term.toLowerCase() : k.term
    return !seen.has(key) && !!seen.add(key)
  })
}
