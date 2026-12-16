// Pro mode's "likely relevant files": ranks keyword-search matches, groups the same thing found in
// parallel places (v1/v2/v3), and formats the section appended to the brief. Pure: the search itself
// and the editor/git signals are gathered by src/search/workspaceSearch.ts.
import { redact } from '../security/redaction'
import type { Keyword } from './keywords'

export interface Match {
  /** Workspace-relative, '/'-separated. */
  path: string
  line: number
  /** The matched line. */
  text: string
  keyword: Keyword
  /** The keyword is in the file's path rather than (only) its text. */
  inPath: boolean
}

export interface Signals {
  /** Workspace-relative paths open in the editor. */
  open: Set<string>
  /** Workspace-relative paths changed in `git status` or the last few commits. */
  changed: Set<string>
}

export interface HintItem {
  path: string
  line: number
  label?: string
  open: boolean
}

export interface HintGroup {
  items: HintItem[]
}

export interface RankedHints {
  groups: HintGroup[]
  /** Files the user named that aren't in the project. */
  missing?: string[]
  /** Set when the top group holds parallel matches and nothing the user wrote picks one. */
  ambiguousOn?: string
}

export const HINTS_HEADER = 'Likely relevant files (keyword match, verify before relying on them):'
const MAX_GROUPS = 5
const MAX_ITEMS = 5
const LABEL_MAX = 60
const VERSION_SEGMENT = /^v\d+$/i
// Notes, plans and READMEs: hints point at code unless the user named the document.
const DOC_RE = /(?:^|\/)docs?\/|\.(?:md|mdx|markdown|txt|rst|adoc)$/i
// UI text in other languages: it mentions every feature by name but holds no code.
const TRANSLATION_RE = /(?:^|\/)(?:locales?|i18n|l10n|lang|langs|translations|messages)\//i
const DEFINITION_RE = /\b(?:function|def|class|interface|router\.\w+|app\.(?:get|post|put|patch|delete)|export)\b/
// A long run with a digit in it looks like a key or token; long plain words (paths, snake_case) don't.
const RANDOM_RUN_RE = /[A-Za-z0-9+=_-]{24,}/g
// A value assigned to a secret-looking name, or credentials inside a URL.
const SECRET_ASSIGN_RE = /\w*(?:pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|credential)\w*['"]?\s*[:=]/i
const URL_CREDENTIALS_RE = /:\/\/[^\s/:@]+:[^\s@]+@/

// Score parts, in the spec's order of importance.
const USER_KEYWORD = 100
const OPEN = 50
const CHANGED = 30
const IN_PATH = 20
const DEFINITION = 10

const caseKey = (p: string) => {
  const s = p.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' || /^[a-z]:\//i.test(s) ? s.toLowerCase() : s
}

/** Matches of the same file collapse into one item; parallel files (v1/v2/v3) share a group. */
export function rankHints(matches: Match[], signals: Signals): RankedHints {
  const open = new Set([...signals.open].map(caseKey))
  const changed = new Set([...signals.changed].map(caseKey))

  const files = new Map<string, { best: Match; bestScore: number; perKeyword: Map<string, number>; userHit: boolean; realHit: boolean }>()
  for (const match of matches) {
    const key = caseKey(match.path)
    const score = (match.keyword.fromUser ? USER_KEYWORD : 0) + (match.inPath ? IN_PATH : 0) + (DEFINITION_RE.test(match.text) ? DEFINITION : 0) + 1
    const f = files.get(key) ?? { best: match, bestScore: -1, perKeyword: new Map(), userHit: false, realHit: false }
    f.realHit ||= match.keyword.kind !== 'version'
    f.perKeyword.set(match.keyword.term, Math.max(f.perKeyword.get(match.keyword.term) ?? 0, score))
    if (score > f.bestScore && !match.inPath) {
      f.best = match
      f.bestScore = score
    } else if (f.bestScore < 0) f.best = match // a file-name-only hit still needs a line
    f.userHit ||= match.keyword.fromUser
    files.set(key, f)
  }

  // A version ("v2") only boosts; a file it alone matched is just another file under v2/.
  const scored = [...files].filter(([key, f]) => f.realHit && (f.userHit || !(DOC_RE.test(key) || TRANSLATION_RE.test(key)))).map(([key, f]) => ({
    key,
    match: f.best,
    userHit: f.userHit,
    score: [...f.perKeyword.values()].reduce((a, b) => a + b, 0) + (open.has(key) ? OPEN : 0) + (changed.has(key) ? CHANGED : 0),
    item: { path: f.best.path, line: f.best.line, label: label(f.best.text), open: open.has(key) } as HintItem,
  }))
  scored.sort((a, b) => b.score - a.score || a.match.path.localeCompare(b.match.path))

  const groups = new Map<string, typeof scored>()
  for (const s of scored) {
    const g = groupKey(s.key)
    groups.set(g, [...(groups.get(g) ?? []), s])
  }
  const top = [...groups.values()].slice(0, MAX_GROUPS)
  const result: RankedHints = { groups: top.map((g) => ({ items: g.slice(0, MAX_ITEMS).map((s) => s.item) })) }

  // Open and changed files rank first but don't settle which one the user meant; only their own words do.
  const lead = top[0]
  if (lead && lead.length > 1 && !(lead[0].userHit && !lead.slice(1).some((s) => s.userHit))) {
    result.ambiguousOn = lead[0].match.keyword.term
  }
  return result
}

export function formatHints(r: RankedHints): string {
  if (!r.groups.length && !r.missing?.length) return ''
  const lines = [HINTS_HEADER]
  if (r.missing?.length) lines.push(`Not found in this project: ${r.missing.join(', ')}`)
  if (r.ambiguousOn) lines.push(`Several ${r.ambiguousOn} matches exist; the prompt doesn't say which one.`)
  for (const g of r.groups) {
    for (const i of g.items) {
      const version = i.path.split('/').find((s) => VERSION_SEGMENT.test(s))
      const tag = g.items.length > 1 && version ? `${version}: ` : ''
      lines.push(`- ${tag}${i.path}:${i.line}${i.label ? `   ${i.label}` : ''}${i.open ? '   (open in editor)' : ''}`)
    }
  }
  return lines.join('\n')
}

/**
 * The model lists its most specific term first ("nvidia" before "provider"). When that term matches
 * nothing, what the project lacks is the thing asked about, and the broader terms' matches would only
 * point Claude at the wrong files: keep just the matches of terms the user wrote.
 */
export function focusMatches(keywords: Keyword[], matches: Match[]): Match[] {
  const lead = keywords.find((k) => !k.fromUser)
  if (!lead || matches.some((m) => m.keyword.term === lead.term)) return matches
  return matches.filter((m) => m.keyword.fromUser)
}

/** File paths the user wrote (with an extension, so not routes) that matched no file in the project. */
export function missingPaths(keywords: Keyword[], matches: Match[]): string[] {
  const found = new Set(matches.map((m) => m.keyword.term))
  return keywords.filter((k) => k.fromUser && k.kind === 'path' && /\.[A-Za-z0-9]+$/.test(k.term) && !found.has(k.term)).map((k) => k.term)
}

/**
 * The folder to search, or undefined when it can't be told safely. With the Claude session's folder
 * known, only a window folder containing it qualifies; without it, only a single-folder window does.
 */
export function pickSearchRoot(sessionCwd: string | undefined, folders: string[]): string | undefined {
  if (sessionCwd === undefined) return folders.length === 1 ? folders[0] : undefined
  const cwd = caseKey(sessionCwd)
  return folders.find((f) => cwd === caseKey(f) || cwd.startsWith(caseKey(f) + '/'))
}

/** The same path with version segments and the extension blurred: v1/auth.js ~ v3/auth.ts. */
function groupKey(key: string): string {
  return key
    .split('/')
    .map((s) => (VERSION_SEGMENT.test(s) ? 'v*' : s))
    .join('/')
    .replace(/\.[^./]+$/, '')
}

function label(text: string): string | undefined {
  const t = text.trim().replace(/\s+/g, ' ')
  if (!t || redact(t) !== t || SECRET_ASSIGN_RE.test(t) || URL_CREDENTIALS_RE.test(t)) return undefined
  if ((t.match(RANDOM_RUN_RE) ?? []).some((run) => /\d/.test(run))) return undefined
  return t.length > LABEL_MAX ? t.slice(0, LABEL_MAX - 1) + '…' : t
}
