# Testing

| Suite | Command | Runs in | Needs |
|---|---|---|---|
| Unit (297 tests) | `npm test` | Vitest, Node | nothing |
| Extension integration (5) | `npm run test:integration` | a downloaded VS Code | network on first run |
| Claude Code mod (8) | `npm run test:mod` | `claude plugin test` | Claude Code 2.1.299+ on PATH |
| Live quality eval | `NVIDIA_API_KEY=… npm run eval` | Node, real provider | an API key (spends credits) |

No automated suite calls a paid API. Providers are exercised through injected
`fetch` stubs that return recorded response shapes.

## Coverage of the acceptance criteria

| Criterion | Where it's tested |
|---|---|
| Protected code and identifiers unchanged | `codeProtector.test.ts`, plus `dataset.test.ts`: 200 prompts run through a *hostile* simulated model that mangles every technical-looking word it can see. A pass means none was visible to it. |
| No original prompt lost | `promptProcessor.test.ts`: every failure path returns `original` |
| No duplicate submissions | mod tests ("pass sends the original exactly once", "hold sends nothing"); the bridge concurrency test |
| API keys never in logs | `providers.test.ts`: errors carry no key or body text; redaction test |
| Failures don't block the original | mod tests (unreachable bridge, stale bridge, malformed reply); processor timeout and cancel tests; extension test (no key → pass) |
| Already-correct prompts unchanged | dataset (`already-correct` category); processor `changed=false` test |
| Intent-changing corrections rejected | `validateIntent` tests (numbers, negation, answering, added code, dropped list items, length) |
| Placeholder corruption | missing / duplicated / modified / invented / stray markers |
| API failure scenarios | invalid key, no credits, rate limit, 5xx/overloaded, network, timeout, refusal, truncated output |
| Invalid provider responses | non-JSON, wrong shape, confidence out of range, no choices |
| Preprocessing under 100 ms | a 20 KB prompt in `promptProcessor.test.ts` |

## Dataset

`test/fixtures/prompts.json` has 200 prompts in 16 categories: spelling,
grammar, punctuation, long, short, Markdown lists, code blocks, inline code,
file paths, API endpoints, CLI commands, environment variables, language names,
Hinglish, already-correct and ambiguous. Each entry lists the strings that must
survive byte for byte (`k`). Already-correct prompts are flagged (`ok`).

API failures, invalid responses, placeholder corruption and duplicate
submissions are behaviours, not prompts, so they're covered by the targeted
tests in the table above.

## End-to-end check with real Claude Code (done 2026-11-03)

This uses headless Claude Code 2.1.314 and a stub bridge built on the real
`bridge/server.ts`, which fixes only "plese"/"teh":

```bash
npm run build
node <stub-bridge.js> .   # serves one correction, then exits leaving bridge.json (a simulated crash)
claude -p --plugin-dir claude-plugin/promptpilot "Repeat the following sentence back exactly as you received it, with no other words: plese fix teh bug in src/auth/login.ts"
#  → please fix the bug in src/auth/login.ts        (rewritten; origin stamped "sdk"; path intact)
claude -p --plugin-dir claude-plugin/promptpilot "Repeat ... : plese fix teh bug"
#  → plese fix teh bug                               (stale file, dead port: original sent once)
```

## Manual checks before a release

These need a person in front of VS Code:

1. Fresh profile: install the `.vsix`, set an NVIDIA key, Test Connection succeeds.
2. **Connect to Claude Code**, then `/reload-plugins` in the Claude Code panel.
3. In the **VS Code Claude Code panel**, send `plese fix teh bug in src/a.ts`. Check:
   - the transcript shows the corrected text;
   - the status bar shows `Correcting...` → `Corrected`;
   - Claude received the prompt only once.
4. Turn on preview. Try Accept, Reject and Edit. Wait out the deadline once and confirm the original is sent.
5. Wrong key: the prompt is still sent (original), with one warning.
6. Wi-Fi off: the prompt is still sent (original) after `timeoutMs`.
7. Close VS Code, then use the `claude` CLI in a terminal: prompts go through unchanged, with no errors.
8. Repeat steps 1–3 on macOS and Linux. Only Windows 11 has been run so far.
