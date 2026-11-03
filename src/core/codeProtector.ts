// Replaces technical content with numbered placeholders before the prompt goes
// to the model, and checks every placeholder came back exactly once.

export const placeholder = (i: number) => `⟦PP${i}⟧`
const PLACEHOLDER_RE = /⟦PP(\d+)⟧/g
/** Input containing these characters is never sent: placeholders could be forged. */
export const RESERVED_RE = /[⟦⟧]/

export interface Protected {
  masked: string
  tokens: string[]
}

interface Rule {
  name: string
  re: RegExp
  /** Strip sentence punctuation the pattern swallowed (`see src/a.ts.`). */
  trim?: boolean
  accept?: (match: string) => boolean
}

const COMMANDS =
  'npm|npx|pnpm|yarn|bun|bunx|git|gh|docker|docker-compose|kubectl|helm|pip|pip3|pipx|python|python3|node|deno|cargo|rustc|go|make|cmake|curl|wget|brew|apt|apt-get|yum|dnf|sudo|dotnet|mvn|gradle|composer|php|ruby|gem|bundle|rails|terraform|aws|gcloud|az|claude|code|ls|cd|mkdir|rm|cp|mv|chmod|chown|cat|grep|find|sed|awk|tar|ssh|scp|psql|mysql|vercel|firebase|supabase|prisma|vite|tsc|eslint|prettier|jest|vitest|pytest|uv|poetry|conda|flutter|adb|ng|nx|turbo|expo'
// Commands that are also everyday English words: protected only with a flag or a path-like argument.
const ENGLISH_COMMANDS = new Set(['go', 'make', 'code', 'find', 'cat', 'bundle', 'node', 'python', 'ruby', 'php', 'ng', 'uv', 'az', 'gem', 'rails', 'cd', 'rm', 'cp', 'mv', 'ls', 'expo', 'turbo', 'vite', 'jest', 'helm', 'composer'])
// A flag may take one value (`-X POST`, `-n staging`); quoted values are their own alternative.
const SHELL_ARG = String.raw`-{1,2}[A-Za-z0-9][\w-]*(?:=[^\s,;]+|[ \t]+(?![-"'])[^\s,;"'()]+)?|"[^"\n]*"|'[^'\n]*'|[^\s,;"'()]*[./@:=*\\][^\s,;"'()]*`

const EXTENSIONS =
  'ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|mdx|py|pyi|ipynb|rb|go|rs|java|kt|kts|scala|cs|csproj|sln|cpp|cc|cxx|c|h|hpp|swift|dart|php|html|htm|css|scss|sass|less|vue|svelte|astro|yml|yaml|toml|ini|cfg|conf|env|sh|bash|zsh|ps1|bat|cmd|sql|prisma|graphql|gql|proto|txt|log|csv|xml|svg|png|jpg|jpeg|gif|webp|ico|pdf|lock|tf|tfvars|hcl|gradle|properties|plist|wasm|zip|gz|map'

// A whole line that is clearly code, pasted without backticks. Each signal is something prose rarely
// has; English that merely starts like code ("if the user…", "return the list…") matches none of them.
const CODE_LINE_SIGNALS = [
  /[{;]\s*$/, // ends by opening a block or with a semicolon (a closing } alone is too common: "${API_KEY}")
  /^\s*[}\])]/, // starts by closing a block
  /=>|===|!==|&&|\|\||::/, // operators prose doesn't use
  /^\s*(?:const|let|var)\s+[\w$]+\s*=/,
  /^\s*(?:function|def|fn|func)\s+[\w$]+\s*\(/,
  /^\s*(?:#include\b|import\s.*\sfrom\s+['"]|import\s+['"]|from\s+[\w.]+\s+import\s+[\w*(])/, // modules are quoted; "import the data from…" is English
  /^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\s+[\w*]/, // SQL keywords are written in capitals
]

// Order matters: each rule runs on the text the earlier rules already masked.
const RULES: Rule[] = [
  { name: 'fenced-code', re: /(```|~~~)[\s\S]*?(?:\1|$)/g },
  { name: 'inline-code', re: /`[^`\n]+`/g },
  { name: 'shell-line', re: /^[ \t]*[$>][ \t]+\S[^\n]*/gm },
  { name: 'code-line', re: /^[ \t]*\S[^\n]*$/gm, accept: (m) => CODE_LINE_SIGNALS.some((re) => re.test(m)) },
  // Markers Claude Code writes into the prompt for attached images, collapsed pastes and paste bounds.
  { name: 'claude-marker', re: /\[(?:Image|Pasted text|Pasted image|File)\s*#\d+[^\]\n]*\]/g },
  { name: 'tag', re: /<\/?[A-Za-z][\w:-]*(?:\s+[^<>\n]*?)?\/?>/g },
  { name: 'url', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+|\bwww\.[^\s<>"'`]+/gi, trim: true },
  { name: 'email', re: /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g },
  { name: 'windows-path', re: /\b[A-Za-z]:\\[^\s"'<>|`]+/g, trim: true },
  {
    name: 'cli-command',
    re: new RegExp(String.raw`(?<![\w./@-])(?:${COMMANDS})(?:[ \t]+[a-z][\w:.-]*)?(?:[ \t]+(?:${SHELL_ARG}))*`, 'g'),
    trim: true,
    accept: (m) => {
      const [cmd, sub, ...args] = m.split(/[ \t]+/)
      if (sub === undefined) return false
      return !ENGLISH_COMMANDS.has(cmd) || args.length > 0 || /[./@:=-]/.test(sub)
    },
  },
  // @-mentions attach a file (@src/a.ts, @README.md, @a.ts#5-10); losing the @ detaches it. Also covers @scope/pkg@1.2.
  { name: 'mention', re: /(?<![\w@])@[\w~./\\-]*[\w/\\](?:@[\w.^~-]*\w)?(?:#[\w-]+)?/g },
  { name: 'scoped-package', re: /@[\w.-]+\/[\w.-]+(?:@[\w.^~<>=*-]+)?/g, trim: true },
  { name: 'package-version', re: /\b[\w.-]+@[\^~]?\d[\w.-]*/g, trim: true },
  {
    name: 'path-or-route',
    re: /(?<!\w)(?:~|\.{1,2})?[\w.@{}:$*+-]*(?:\/[\w.@{}:$*+[\]-]*)+/g,
    trim: true,
    accept: (m) => /\w/.test(m) && !/^\w+:$/.test(m),
  },
  { name: 'filename', re: new RegExp(String.raw`(?<![\w./\\-])[\w-]+(?:\.[\w-]+)*\.(?:${EXTENSIONS})\b(?!\()`, 'gi') },
  // .env, .gitignore, .DS_Store: a dot glued to a word start, not ending a sentence or an abbreviation.
  { name: 'dotfile', re: /(?<![\w.])\.[A-Za-z][\w.-]*[A-Za-z0-9]/g },
  { name: 'env-var', re: /\$\{[A-Za-z_]\w*\}|\$[A-Za-z_]\w*|%[A-Za-z_]\w*%|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:=[^\s,;]+)?/g },
  { name: 'version', re: /\bv?\d+(?:\.\d+){1,3}(?:-[\w.]+)?\b|\bv\d+\b/g },
  { name: 'git-hash', re: /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g },
  { name: 'issue-ref', re: /(?<!\w)#\d+\b/g },
  { name: 'symbol-language', re: /(?<![\w.])(?:C\+\+|C#|F#|ASP\.NET(?: Core)?|\.NET(?: Core)?)(?![\w+#])/g },
  { name: 'function-call', re: /\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\([^()\n]{0,100}\)/g },
  {
    name: 'member-access',
    re: /\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\b/g,
    accept: (m) => m.split('.').every((s) => s.length >= 2),
  },
  { name: 'camel-case', re: /\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/g },
  { name: 'pascal-case', re: /\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b|\b[A-Z]{2,}[a-z][A-Za-z0-9]*\b/g },
  { name: 'snake-case', re: /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g },
]

const TRAILING_PUNCT = /[.,;:!?)\]}]+$/

export function protect(text: string): Protected {
  const tokens: string[] = []
  let masked = text
  for (const rule of RULES) {
    masked = masked.replace(rule.re, (match: string) => {
      let token = match
      let tail = ''
      if (rule.trim) {
        const t = TRAILING_PUNCT.exec(token)
        // Keep a closing bracket that has its opening one inside the token.
        if (t && !(t[0] === ')' && token.includes('('))) {
          tail = t[0]
          token = token.slice(0, -tail.length)
        }
      }
      if (!token || (rule.accept && !rule.accept(token))) return match
      tokens.push(token)
      return placeholder(tokens.length - 1) + tail
    })
  }
  return { masked, tokens }
}

export function restore(masked: string, tokens: readonly string[]): string {
  return masked.replace(PLACEHOLDER_RE, (m, i: string) => tokens[Number(i)] ?? m)
}

/** Text outside the placeholders, for checking there is anything left to correct. */
export function unprotectedText(masked: string): string {
  return masked.replace(PLACEHOLDER_RE, ' ')
}

export type PlaceholderProblem = 'missing' | 'duplicated' | 'unknown' | 'malformed'

/** Every placeholder sent must come back exactly once, unaltered, with nothing invented. */
export function validatePlaceholders(sent: string, received: string, count: number): PlaceholderProblem | null {
  const seen = new Array<number>(count).fill(0)
  for (const [, i] of received.matchAll(PLACEHOLDER_RE)) {
    const n = Number(i)
    if (n >= count) return 'unknown'
    seen[n]++
  }
  if (seen.some((c) => c > 1)) return 'duplicated'
  if (seen.some((c) => c === 0)) return 'missing'

  // Leftover brackets or bare "PP3" mean the model mangled a placeholder.
  const stray = (s: string) => {
    const rest = s.replace(PLACEHOLDER_RE, '')
    return (rest.match(/[⟦⟧]|\bPP\d+\b/g) ?? []).length
  }
  return stray(received) > stray(sent) ? 'malformed' : null
}
