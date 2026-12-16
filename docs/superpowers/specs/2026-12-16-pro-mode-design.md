# Pro mode: turn a vague prompt into a brief with likely files

Status: reviewed, awaiting the user's approval · 2026-12-16

## Intent

A developer types something short and vague into Claude Code, such as
"when I try to login this error happens". Today PromptPilot only fixes the
language. Pro mode turns that line into a brief Claude can act on at once:
the problem in clear sections, what is still unknown, and a short list of the
files in the open project that most likely matter, with line numbers.

The aim is that Claude starts in the right place instead of guessing or
searching blind, without making Send noticeably slower and without sending
the user's code to the correction provider.

## Goals

- A fourth mode, `pro`, next to `quick`, `improve` and `enhance`.
- The model rewrites the prompt into fixed sections and lists what is missing.
- PromptPilot itself (not the model) finds likely files with a keyword search
  of the open workspace and appends them as hints.
- When several matches compete (for example login endpoints in v1, v2 and v3)
  and nothing says which one is meant, the hints say so and group them.
- Typical total time about 3–5 s on the NVIDIA free tier.

## Non-goals

- The model does not search, read or receive code. No tool calls, no agent loop.
- File contents are never put into the prompt; only paths, line numbers and a
  short label for the matched line.
- Pro mode does not answer the missing questions (it never invents an error
  message, steps or a cause).
- The other three modes do not change.

## Anti-goals (failure even if it "works")

- Confident file hints that are wrong. Every hint is marked as a keyword match
  to verify, every path must exist on disk, and an ambiguous set is labelled
  as ambiguous rather than narrowed by a guess.
- Send becoming slow on a big project. The search has a hard time budget.
- A secret reaching the prompt through a hint label.

## Approaches considered

1. **The model searches with read-only tools** (find files, search text, read
   lines) in a loop. Most precise in theory. Rejected: 20–40 s per Send on the
   free tier, small free models are unreliable in tool loops, the user's code
   would go to the provider, and it still cannot know which of v1/v2/v3 the
   user means.
2. **PromptPilot searches by keyword; the model only writes the brief.**
   One model call, a local search under 1 s, nothing but the prompt leaves the
   machine. Cruder matching, mitigated by ranking on editor and git signals
   and by labelling hints as "verify first". **Chosen by the user.**
3. **No search, structure only.** Fastest, but gives no file paths, which is
   the part the user asked for. Rejected.

## How it works

```
Send → mod → bridge → extension (unchanged)
  processPrompt(mode = 'pro')
    ├─ model call (as today, prompt text only, code masked)
    │     returns { corrected, changed, confidence, keywords[] }
    ├─ in parallel, once keywords arrive: workspace search (≤ 1 s)
    │     rank → group → at most 5 groups
    └─ brief = validated model text + "Likely relevant files" section
  preview (if on) → send
```

### 1. The model's part

- New `pro` entry in MODES in the system prompt. The model rewrites the prompt
  into short sections, using only those that have content: **Problem** (or
  **Task** for a feature request), **Expected**, **Actual**, **Constraints**,
  **Missing info**.
- **Missing info** lists questions about what the user did not say (exact
  error message, when it happens, which version). It never fills them in.
- All existing strict rules still hold: no invented requirements, placeholders
  copied exactly, negations and numbers kept.
- Pro mode adds one field to the JSON answer: `keywords`, 0–6 search terms
  in English (e.g. `login`, `signin`, `auth`). This handles Hinglish and
  synonyms better than local word splitting. An empty list means the prompt is
  not about this project's code (e.g. a general question), and no search runs.
- Identifiers the user typed themselves (the protected tokens such as
  `handleLogin` or `src/auth`) are added to the keywords locally and rank
  highest; they never need to round-trip through the model.

### 2. The search (new module, VS Code side)

- Content search uses the ripgrep binary that ships with VS Code
  (`vscode.env.appRoot`, `node_modules/@vscode/ripgrep/bin/rg`, or the
  `node_modules.asar.unpacked` variant). It respects `.gitignore` itself.
  If it is not found, fall back to file-name matching only via
  `workspace.findFiles`.
- Always skipped: `node_modules`, build output, lock files, minified files,
  binary files, and secret-looking files (`.env*`, `*.pem`, `*.key`,
  `*secret*`, `*credential*`).
- Hard budget: 1 s for the search and at most a fixed number of raw matches
  (builder picks the cap). On timeout, use what was found so far.
- No workspace folder open → no search, brief without hints.

### 3. Ranking

Highest first; the builder sets the weights:

1. The user's own words: a version, folder or identifier the user wrote
   (`v2`, `handleLogin`) filters or strongly boosts matches.
2. Files open in the editor right now.
3. Files changed in `git status` or in the last few commits.
4. A keyword in the file name or path, over a keyword only in the text.
5. A keyword on a definition line (function, route, class) over a plain mention.

### 4. Grouping and ambiguity

- Matches that look like the same thing in parallel places (same file name or
  route in sibling folders such as `v1/`, `v2/`, `v3/`) are shown as one group.
- If the top matches compete and nothing in the prompt or the signals above
  separates them, the section opens with one line saying so, e.g.
  "Several login endpoints exist; the prompt doesn't say which one fails."
- At most 5 groups. Nothing found → the section is left out entirely.

### 5. Output format

```
Likely relevant files (keyword match, verify before relying on them):
Several login endpoints exist; the prompt doesn't say which one fails.
- v1: server/routes/v1/auth.js:15   POST /api/v1/login
- v2: server/routes/v2/auth.js:22   POST /api/v2/login   (open in editor)
- v3: server/routes/v3/auth.ts:9    POST /api/v3/login
```

The label after the path is the matched line, trimmed to about 60 characters,
and dropped if it looks like it holds a secret (the existing redaction rules,
plus long random-looking strings).

### 6. Checks

- The model's text goes through the existing pipeline: placeholder check,
  numbers, negations, "answered instead of rewritten", added code. The length
  bound for `pro` is wider than `enhance` (builder sets it, roughly 6×) and
  new headings are allowed.
- The hints section is added **after** validation, so it is never judged by
  the intent checks, and every listed path is checked to exist before it is
  added.
- If the model call fails, nothing is sent from pro mode: the original prompt
  goes through unchanged, exactly as other modes fail today.

### 7. Settings and UI

- `promptpilot.mode` gains `pro`: "Rewrites a vague prompt into a brief and
  lists the files that likely matter. Your code never leaves your machine."
- The mode picker gains a "Pro" entry.
- Pro follows the existing `promptpilot.preview` setting (user's decision).
  With preview off, the brief and hints go straight to Claude; the "verify
  before relying on them" label and the ambiguity line are the safeguard.
  With preview on, the preview shows the full brief, hints included, and the
  existing edit-via-clipboard step is how a user removes a wrong hint.
- Pro needs a longer default wait than 8 s. If the mode is `pro` and
  `timeoutMs` is still the default, use 15 s.
- `docs/PRIVACY.md` gains a line: in pro mode the extension searches the open
  workspace locally; only the prompt text is sent to the provider, as before.

## Testing

- Unit tests for ranking, grouping, the ambiguity line, the secret filter on
  labels, and the "path must exist" check, against a small fixture project
  with v1/v2/v3 login routes, an open-editor signal and a `.env`.
- Parser test for the new `keywords` field (missing or bad keywords → treated
  as empty, never a failure).
- Eval: a pro-mode run of `scripts/eval.mjs` on the vague and bug-report
  fixtures, checking that must-keep strings survive and that nothing is
  answered or invented.

## Decisions after the builder check (Claude's calls, for the user to check)

1. **Which project is searched.** If the mod's `prompt.submit` event exposes the
   Claude session's working folder, the mod sends it in the `/v1/correct` body
   and the search runs only when that folder is inside one of the window's
   workspace folders. If the mod can't see it, search only when the window has
   exactly one workspace folder. In every other case: brief without hints.
   Wrong-project hints are worse than none.
2. **Prompts with code blocks** (attached selections, pasted stack traces).
   Pro handles the prose as one call, with each block replaced by a single
   placeholder; block contents are still never sent to the provider. The
   blocks are scanned **locally** for file paths, `file:line` references and
   identifiers, which become the highest-ranked keywords (a stack trace
   usually names the right file). The blocks are put back verbatim after the
   brief.
3. **"Nothing to change".** In pro the model always writes the brief unless
   `keywords` is empty and the prompt is already clear. If the model returns
   unchanged but hints were found, the result is the original prompt plus the
   hints section (status `corrected`). Model failure, timeout or low
   confidence → the original is sent with no hints, as in the other modes.
4. **Intent checks.** The brief may reword within sections, like `improve`,
   but never adds facts. `validateIntent` gets a `pro` row: roughly 6× length
   plus about 300 characters of slack (a short prompt becomes a few
   sections). The numbers, negations, placeholders, `answered` and added-code
   checks stay; questions under **Missing info** don't trip `answered` (that
   check looks only at the opening).
5. **Timing.** The model call and a first local search on the user's own tokens
   and block-derived paths run in parallel; a second search on the model's
   keywords runs after the reply, inside the same total `timeoutMs`. If the
   wait runs out, the original is sent. The 15 s pro default applies only when
   the user never set `timeoutMs` (read with `inspect()`); an explicit value
   is respected.
6. **Which local tokens become keywords:** file paths and names, identifiers
   (camelCase, snake_case, PascalCase), version tags like `v2` (filter/boost),
   env var names, and the path part of URLs. Not: whole URLs, hosts, CLI
   commands, emails, hashes, issue references.
7. **Entry points.** Pro works wherever `correct()` runs (Send, the two
   correct-selection commands, the settings page's try box). The model
   benchmark grades corrections, so it runs as `enhance` when pro is selected.
8. **Secrets.** Hints go to Claude, which can read the workspace anyway, not to
   the provider. The file-name denylist above plus `redact()` from
   `src/security/redaction.ts` on labels, plus dropping labels with long
   random-looking strings, is enough.

## Left to the builder

- Ranking weights, the raw-match cap and the exact pro length bound.
- How "same thing in parallel places" is detected for grouping.
- Whether git signals come from the `git` CLI or VS Code's git extension API.
- Where the search module lives (it needs `vscode`, so not in `src/core/`).
- Whether the mod API exposes the session's working folder (decision 1).
