# Claude Code Integration — Feasibility Report

Researched 2026-11-03 against Claude Code **2.1.314** (the build bundled with the
VS Code extension `anthropic.claude-code-2.1.314`) and the live docs at
code.claude.com. Every claim below cites the page it came from.

## TL;DR

**Yes, the Send-button experience can be built with supported APIs.** Claude Code
**mods** (plugins that register JavaScript hooks) have a documented
`prompt.submit` event that can **rewrite the prompt text** before it enters the
session. The docs state the transcript and prompt history then show the new
text. Mods run in the CLI, the Desktop app and the **VS Code extension** (2.1.299+).

PromptPilot therefore ships as two pieces:

1. **A VS Code extension** that owns the correction engine, settings, the API
   key (in SecretStorage), the status bar and the preview UI.
2. **A small Claude Code mod** (`claude-plugin/promptpilot`) with one hook on
   `prompt.submit`. It sends the typed prompt to the extension over a
   token-protected loopback HTTP bridge and swaps in the corrected text.

No Claude Code files are patched, no webview DOM is touched, and no
undocumented command is called.

## Mechanisms investigated

| # | Mechanism | Read prompt | Hold submission | Replace text | Verdict |
|---|---|---|---|---|---|
| A1 | VS Code Extension API | No. Another extension's webview is sandboxed and has no public API. | No | No | Not possible |
| A2 | Claude Code VS Code extension's public surface | No | No | Pre-fill only, via `vscode://anthropic.claude-code/open?prompt=…` (opens a **new** tab, never submits) | Fallback only |
| B | Settings hook `UserPromptSubmit` | Yes (`prompt` field) | Yes (`decision: "block"`) | **No.** The docs say: *"can't replace the prompt; it only injects `additionalContext` alongside it"* | Rejected |
| C1 | **Mod hook `prompt.submit`** | Yes (`e.text`) | Yes (`{ drop: reason }` returns the text to the input box) | **Yes**, via `next({ ...e, text })` | **Selected** |
| C2 | Agent SDK / `claude -p` | Only for sessions you start yourself | n/a | n/a | Not the user's chat |
| C3 | `claudeCode.claudeProcessWrapper` | Documented only as the launch executable | n/a | n/a | Not for this purpose |

### A. VS Code Extension API
- `vscode.extensions.getExtension()` exposes another extension's `exports`. The
  Claude Code extension documents no exported API for prompts.
- Webviews are isolated iframes. Injecting into them breaks this project's
  rules and VS Code's security model.
- Source: https://code.visualstudio.com/api and https://code.claude.com/docs/en/vs-code

### A2. Claude Code VS Code extension
- The documented integration points are URI handlers, `claudeCode.*` settings
  and the shared `~/.claude/settings.json`.
- `vscode://anthropic.claude-code/open?prompt=<text>` opens a new tab with the
  prompt **"pre-filled but not submitted automatically."**
- Nothing documented lets another extension intercept the Send action.
- Source: https://code.claude.com/docs/en/vs-code

### B. `UserPromptSubmit` settings hook
- Input includes `prompt`. Output can `block` (with a reason shown to the user)
  or add `additionalContext`.
- The docs state it **cannot replace the prompt**. A block shows the user the
  original text but does not reliably put it back in the input. In the terminal,
  text returns to the input only when the user presses Esc during the check.
- The only way to make Claude see a corrected prompt would be to inject it as
  extra context beside the original. Claude would then read two versions, and
  the transcript would still show the original. That isn't the requested
  experience.
- Source: https://code.claude.com/docs/en/hooks (sections *UserPromptSubmit*,
  *UserPromptSubmit decision control*, *What a blocked prompt leaves behind*)

### C1. Mods: `prompt.submit` (selected)
From https://code.claude.com/docs/en/plugins/mods/events, section
*Rewrite or add to a prompt*:

| Goal | Call |
|---|---|
| Rewrite the prompt. The transcript and prompt history show the new text. | `next({ ...e, text: newText })` |
| Add text only Claude reads | `next({ ...e, context: [...] })` |
| Stop the prompt from being sent | `{ drop: 'reason' }`. The text goes back into the input. |

Other documented facts that shape the design:
- **Failure is fail-open by design:** *"Your hook throws or times out: Claude
  Code skips it and sends the prompt."*
- **Time limits:** a hook's own CPU time is capped at 10 s, *not counting time
  inside a mods API call*. One `$.http.fetch` call is capped at 30 s.
  (https://code.claude.com/docs/en/plugins/mods/reference, section *Limits*)
- `$.http.fetch` goes through the host and can reach `http://127.0.0.1`.
  `$.fs.read` reads absolute paths. `$.env.get` reads environment variables.
- Slash commands (`e.command`) and hidden engine prompts that start a turn
  (`e.isMeta`) do not accept text rewrites. PromptPilot passes them through
  untouched.
- `e.origin.kind` says where a prompt came from. PromptPilot corrects only
  `composer` (typed at the terminal), `sdk` (hosts such as the VS Code panel)
  and `bridge` (Remote Control). It never touches task notifications,
  scheduled tasks, peer-session messages and the like.
- Mods work in the VS Code extension's chat panel from extension version
  **2.1.299** (https://code.claude.com/docs/en/plugins/mods/overview, section
  *Where mods run*). Mods are on by default but can be disabled by
  organization policy.

## Selected architecture

```
 Claude Code chat (VS Code panel / terminal)
        │ user presses Send
        ▼
 prompt.submit hook  (claude-plugin/promptpilot/hooks/register.ts)
        │ skip: slash command, isMeta, non-user origin, empty, "!" bash
        │ read ~/.promptpilot/bridge.json  → {port, token}
        │ POST http://127.0.0.1:<port>/v1/correct   (x-promptpilot-token)
        ▼
 PromptPilot VS Code extension  (src/bridge/server.ts)
        │ enabled? autoCorrect? API key? size limit?
        │ CodeProtector → provider (Anthropic) → placeholder check
        │ → intent check → (optional preview QuickPick)
        ▼
 {action:"send", text}   → hook calls next({...e, text})     corrected prompt sent
 {action:"pass"}         → hook calls next(e)                original sent
 {action:"hold", reason} → hook returns {drop}               nothing sent, text back in input
 network error / timeout → hook calls next(e)                original sent
```

### Why exactly-once holds
Claude Code makes the one and only submission. The hook either passes the
event down once (corrected or original) or drops it. PromptPilot never calls
`$.prompt.submit`, so it can never send a second copy, and a late correction
has nowhere to go. The extension aborts its own provider call at
`promptpilot.timeoutMs` (8 s by default, at most one minute).

### Corrections longer than one request
One `$.http.fetch` is capped at 30 s, but time spent inside it doesn't count
against the hook's own 10 s limit. So each prompt becomes a job on the bridge:
- a request waits up to 25 s, then answers `{"action":"wait","id":…}`;
- the hook asks again with `GET /v1/result?id=…`, for up to five rounds (about two minutes);
- a job nobody asks about for 35 s is cancelled, since Claude Code has already sent the original.

This was checked in a real Claude Code 2.1.314 session: a correction that took
5 s, with 2 s rounds, arrived intact.

### Why a bridge, not the API call inside the mod
The spec requires the API key to live in VS Code SecretStorage. Only the
extension can read it. The provider (NVIDIA's OpenAI-compatible API by
default, or Anthropic, or any OpenAI-compatible endpoint) is called from the
extension. The bridge also lets the extension show
`Correcting…`/`Corrected` in the status bar and run the preview UI.
The bridge:
- listens on `127.0.0.1` only, on a random port;
- requires a 256-bit random token, compared in constant time;
- rejects any request with an `Origin` header, so browsers can't use it;
- caps request bodies at `maxPromptBytes` plus a little overhead;
- publishes a public bridge `id`, which the mod checks through `/v1/health`
  before sending prompt text. A stale file left by a crashed VS Code can then
  never send a prompt to another program that reused the port;
- writes `~/.promptpilot/bridge.json` (mode 0600) and rewrites it whenever a
  VS Code window gains focus, so the window you are typing in serves the
  correction. On shutdown it deletes the file only if the file is still its own.

### Fallback strategy
| Situation | Behaviour |
|---|---|
| Mod not installed, or mods disabled by policy | Use **PromptPilot: Correct Selection** in any editor, or **PromptPilot: Correct Selection and Open in Claude Code**. That command corrects the text, copies it to the clipboard and opens a new Claude Code tab pre-filled through the documented `vscode://anthropic.claude-code/open?prompt=` URI. You press Send yourself. |
| VS Code closed, but you use the Claude CLI elsewhere | The hook finds no bridge (or gets a refused connection) and sends the original prompt unchanged. |
| Claude Code older than 2.1.299 in VS Code | The mod doesn't load. Same as row 1. |

## Limitations (honest list)

1. **What has been tested, and what hasn't.** A real Claude Code 2.1.314
   session (headless, `claude -p --plugin-dir`) loaded the mod and called the
   real bridge server. Claude received the rewritten prompt. With a stale
   bridge file on a dead port, the original was sent once. The mod passes
   `claude plugin validate`, `claude plugin test` and a type-check against the
   2.1.314 types.
   **Not yet tested:** pressing Send in the *VS Code chat panel* itself,
   corrections from a real NVIDIA or Anthropic model, and macOS or Linux.
   [TESTING.md](TESTING.md) lists those manual checks.
2. **Which origin the VS Code panel stamps is not documented.** The mod accepts
   `composer`, `sdk` and `bridge`. If a future build stamps panel prompts
   differently, they would pass through uncorrected. That fails safe.
3. **Preview is a VS Code QuickPick, not an inline diff in the chat input.**
   The hook can hold a submission (`drop`) but cannot type into the input box
   in the same step, so "edit" returns the *original* text to the input and
   copies the corrected text to the clipboard.
4. **Each prompt waits for the provider.** You see Claude Code's normal
   pending state for up to `timeoutMs` (8 s by default). Then the original is
   sent if no correction has arrived.
5. **Installing the mod is one explicit step:** **PromptPilot: Connect to
   Claude Code**, which runs `claude plugin marketplace add` and
   `claude plugin install`. Without `claude` on PATH, it shows the equivalent
   `/plugin` commands to paste. After that, run `/reload-plugins` or start a
   new session.
6. With several VS Code windows open, the bridge follows the most recently
   focused window. Its status bar shows the activity. Settings and the API key
   are global, so the correction is the same whichever window serves it.

## Is the original Send-button experience achievable?

**Yes, through documented APIs**, with the caveats above. You type in Claude
Code's own input and press Send. The corrected text is what Claude receives
and what the transcript shows. Nothing is sent twice, and every failure sends
the original prompt.
