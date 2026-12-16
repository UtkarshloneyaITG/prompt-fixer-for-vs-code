// Cheap checks that catch a correction which changed what the developer asked for.
// They run on the restored text, so protected tokens count as unchanged.
import type { CorrectionMode } from '../types'

export type IntentProblem = 'numbers-changed' | 'negation-dropped' | 'length' | 'answered' | 'added-code' | 'structure'

const NUMBER_RE = /\d+(?:[.,]\d+)*/g
const NEGATION_RE =
  /\b(?:not|never|no|none|nothing|without|avoid|don['’]?t|doesn['’]?t|didn['’]?t|isn['’]?t|aren['’]?t|wasn['’]?t|shouldn['’]?t|mustn['’]?t|can['’]?t|cannot|won['’]?t|wouldn['’]?t|nahi|nahin|mat)\b/gi
const ANSWER_OPENING_RE = /^\s*(?:sure|certainly|of course|here(?:['’]s| is| are)|i(?:['’]ll| will| can| have)|okay|ok,)\b/i
const ORDERED_MARKER_RE = /^\s*\d+[.)]\s+/gm
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/gm
const HEADING_RE = /^\s{0,3}#{1,6}\s/gm

// [min, max] of corrected length / original length, with slack for short prompts.
const LENGTH_BOUNDS: Record<CorrectionMode, [number, number]> = {
  quick: [0.7, 1.4],
  improve: [0.5, 1.8],
  enhance: [0.5, 3],
  pro: [0.5, 6],
}
// Characters allowed below / above the bounds, so short prompts aren't judged by ratio alone.
// A pro brief turns one line into a few sections, so it gets more room above.
const LENGTH_SLACK: Record<CorrectionMode, [number, number]> = { quick: [40, 40], improve: [40, 40], enhance: [40, 40], pro: [40, 300] }

const count = (s: string, re: RegExp) => (s.match(re) ?? []).length

function tally(s: string, re: RegExp): Map<string, number> {
  const m = new Map<string, number>()
  for (const x of s.match(re) ?? []) m.set(x, (m.get(x) ?? 0) + 1)
  return m
}

/** `translated`: the text was also translated to English, which may change its length and wording. */
export function validateIntent(original: string, corrected: string, mode: CorrectionMode, translated = false): IntentProblem | null {
  // A pro brief may turn "1. 2. 3." into bullets: list numbering is layout there, and the structure
  // check below still counts every item. Numbers in the text itself must all survive in every mode.
  const numbersIn = (t: string) => tally(mode === 'pro' ? t.replace(ORDERED_MARKER_RE, '') : t, NUMBER_RE)
  const after = numbersIn(corrected)
  for (const [n, c] of numbersIn(original)) if ((after.get(n) ?? 0) < c) return 'numbers-changed'

  if (count(corrected, NEGATION_RE) < count(original, NEGATION_RE)) return 'negation-dropped'

  const bounds = translated && mode === 'quick' ? 'improve' : mode
  const [lo, hi] = LENGTH_BOUNDS[bounds]
  const [below, above] = LENGTH_SLACK[bounds]
  const a = original.trim().length
  const b = corrected.trim().length
  if (b < a * lo - below || b > a * hi + above) return 'length'

  if (ANSWER_OPENING_RE.test(corrected) && !ANSWER_OPENING_RE.test(original)) return 'answered'
  if (count(corrected, /```|~~~/g) > count(original, /```|~~~/g)) return 'added-code'

  const items = [count(original, LIST_ITEM_RE), count(corrected, LIST_ITEM_RE)]
  const heads = [count(original, HEADING_RE), count(corrected, HEADING_RE)]
  if (items[1] < items[0] || heads[1] < heads[0]) return 'structure'
  if (mode === 'quick' && (items[1] !== items[0] || heads[1] !== heads[0])) return 'structure'

  return null
}
