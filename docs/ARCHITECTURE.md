# Architecture

```
src/
├── extension.ts                 VS Code entry: commands, bridge handler, history, notifications
├── config.ts                    settings → typed Settings; builds the selected provider
├── types.ts                     AIProvider contract, CorrectionMode, ProcessResult, FailureReason
├── core/                        no VS Code imports: reusable by any integration
│   ├── codeProtector.ts         mask technical tokens → placeholders; restore; validate placeholders
│   ├── intentValidator.ts       reject corrections that change meaning (numbers, negations, structure…)
│   ├── systemPrompt.ts          the correction system prompt + JSON schema
│   ├── keywords.ts              pro: search terms from the user's tokens and pasted blocks
│   ├── hints.ts                 pro: rank/group/format likely files; pick the folder to search
│   └── promptProcessor.ts       the pipeline; never throws, never loses the original
├── providers/
│   ├── provider.ts              strict response parsing, failure messages, HTTP status mapping
│   ├── openaiCompatibleProvider.ts   NVIDIA (default) and any /chat/completions endpoint
│   └── anthropicProvider.ts     official @anthropic-ai/sdk, structured JSON output
├── search/                     pro only, on this machine: ripgrep + file names + git (localSearch.ts),
│                                editor tabs and the VS Code glue (workspaceSearch.ts)
├── bridge/server.ts             loopback HTTP endpoint the Claude Code mod calls
├── integrations/claudeCodeAdapter.ts   installs the mod; pre-fill URI fallback
├── security/                    SecretStorage wrapper, log redaction
└── ui/                          status bar, diff documents + preview QuickPick
claude-plugin/
├── .claude-plugin/marketplace.json      local marketplace (one plugin)
└── promptpilot/                         the Claude Code mod
    ├── hooks/register.ts                prompt.submit hook (~50 lines)
    └── tests/promptpilot.test.ts        claude plugin test
```

## Request lifecycle

```
Claude Code: user presses Send
  └─ mod prompt.submit
       skip if: slash command · isMeta · origin not composer/sdk/bridge · empty · "!" shell
       read ~/.promptpilot/bridge.json {port, token, id}
       GET  /v1/health  → id must match (stale-file guard)
       POST /v1/correct {text, origin}
  └─ extension bridge (127.0.0.1, token, no Origin, Host check, size cap)
       enabled && autoCorrect? API key? → else "pass"
       processPrompt:
         validate input (empty / too large / reserved ⟦⟧ chars → skip, nothing sent)
         protect → placeholders
         provider.correctPrompt (raced against timeout + caller abort)
         parse strict JSON {corrected, changed, confidence}
         changed=false → unchanged · confidence < 0.5 → reject
         validatePlaceholders (each exactly once, none invented, none malformed)
         restore → validateIntent → corrected
       preview? QuickPick (Accept / Reject / Edit) with deadline
       reply {action: send | pass | hold}
  └─ mod: send → next({...e, text}) · pass/any error → next(e) · hold → {drop}
```

## Design decisions

- **The correction engine is independent of VS Code and Claude Code.** `core/` and
  `providers/` import neither, so another integration (a CLI, a JetBrains plugin)
  can reuse them. `bridge/server.ts` only needs Node.
- **Claude Code makes the only submission.** PromptPilot never calls
  `$.prompt.submit`, so it can't send a duplicate or a late correction.
- **Fail open, everywhere.** The mod's catch-all, the bridge's catch-all, the
  processor's result type and the engine's own skip-on-failure rule all end in
  "send the original".
- **No retries.** A correction that needs a retry is already too slow. Failing
  open is better than making the user wait.
- **One file, many windows.** `bridge.json` is rewritten whenever a window
  gains focus, so the window you are typing in serves the correction.
- **Deliberately not built:** a promptDiff module (VS Code's diff editor does
  this), separate OpenAI and Gemini providers (the OpenAI-compatible provider
  covers OpenAI, Gemini's OpenAI endpoint, Groq, OpenRouter and NVIDIA), and a
  settings webview (native settings plus a QuickPick menu).
