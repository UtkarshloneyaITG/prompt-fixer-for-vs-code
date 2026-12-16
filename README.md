# PromptPilot

Fixes spelling, grammar and clarity in your **Claude Code** prompts when you press **Send**. It never touches your code, file paths, endpoints, commands or identifiers.

```
you type:   create a api for user login and make sure it validate email and password and store token in local storage also add error handeling
Claude gets: Create an API for user login. Make sure it validates the email and password, stores the token in local storage, and handles errors.
```

PromptPilot is a language editor, not a prompt generator. It never adds requirements, removes constraints or answers your prompt. If anything goes wrong, Claude receives your original text exactly as you typed it, once.

## How it works

PromptPilot has two parts:

| Part | What it does |
|---|---|
| **VS Code extension** (this package) | Holds your API key in the OS keychain, runs the correction engine, and shows status. |
| **Claude Code mod** (`claude-plugin/promptpilot`) | A documented Claude Code `prompt.submit` hook that hands each prompt you send to the extension and swaps in the corrected text. |

Why this design, and what Claude Code can and can't do: [docs/CLAUDE_INTEGRATION.md](docs/CLAUDE_INTEGRATION.md).

## Download

Get the latest `.vsix` from the **[Releases page](https://github.com/UtkarshloneyaITG/prompt-fixer-for-vs-code/releases/latest)**. No GitHub account needed.

Every push to `main` is also built and tested by [GitHub Actions](https://github.com/UtkarshloneyaITG/prompt-fixer-for-vs-code/actions). Each run keeps its `.vsix` as a download, but you need to be signed in to GitHub to get it.

## Setup (about 2 minutes)

1. Install the extension: `code --install-extension promptpilot-0.1.0.vsix`, or in VS Code open the Extensions view → `...` menu → **Install from VSIX...**
2. Get a free API key at **build.nvidia.com** (keys start with `nvapi-`).
3. Open the **PromptPilot settings page**: click the paper-plane icon in the activity bar, or the PromptPilot status bar item. Paste your key, click **Save key**, then **Test connection**.
4. On the same page, click **Connect** next to "Claude Code not connected". This runs `claude plugin marketplace add` and `claude plugin install` for you.
5. In Claude Code, run `/reload-plugins` or start a new session.

## The settings page

Everything is on one page, in your VS Code theme's colors. It opens as a full editor tab, or as the sidebar view from the paper-plane icon.

- **On/off switch:** for PromptPilot as a whole.
- **Status:** whether Claude Code is connected, and whether your API key is saved.
- **AI provider and key:** NVIDIA, Anthropic or any OpenAI-compatible endpoint. Paste the key, pick a model (suggestions come from your provider's list), and test the connection.
- **Correction:**
  - automatic correction on Send;
  - how much to change: Quick Fix, Improve, Enhance or Pro;
  - **output language:** *Keep my language* fixes only the English and leaves Hinglish as written. *Translate to English* turns Hinglish or any other language into clear English.
- **Before sending:** preview, history, timeout, size limit.
- **Try it:** paste a prompt and see exactly what Claude would receive. Protected code and paths are highlighted. Nothing is recorded.

The page never sees your saved key. It only learns whether one exists.

Requirements: VS Code 1.90+, Claude Code 2.1.299+ in VS Code (2.1.287+ in a terminal).

## Using it

Type in Claude Code as usual and press Send. The status bar shows `Correcting...`, then `Corrected`, and Claude Code shows a short "PromptPilot corrected your prompt" toast. Click the status bar item for the menu.

| Command | |
|---|---|
| PromptPilot: Toggle Automatic Correction | On/off for Claude Code prompts |
| PromptPilot: Set Correction Mode | **Quick Fix** (default): spelling, grammar, punctuation. **Improve**: also clarity. **Enhance**: also organizes long instructions. **Pro**: rewrites a vague prompt into a brief and lists the files that likely matter (found on your machine). |
| PromptPilot: Show Last Correction | Side-by-side diff of original and corrected |
| PromptPilot: Undo Last Correction | Restores editor text, or copies your original if it was already sent |
| PromptPilot: Correct Selection | Corrects selected text in any editor |
| PromptPilot: Correct Selection and Open in Claude Code | Fallback when the mod isn't installed: corrects, copies, and opens a pre-filled Claude Code tab |
| PromptPilot: Select AI Provider / Select Model | NVIDIA (default), Anthropic, or any OpenAI-compatible endpoint |
| PromptPilot: Set / Remove API Key, Test API Connection | Key management |
| PromptPilot: Show / Clear Correction History | Only if `promptpilot.history.enabled` is on |

No keyboard shortcuts are bound by default, so none of VS Code's are overridden. To add your own: **Preferences: Open Keyboard Shortcuts** → search "PromptPilot".

### Preview mode

Set `promptpilot.preview` to `true` to review each correction before Claude sees it. A diff opens with three choices:
- **Accept:** send the corrected prompt.
- **Reject:** send your original.
- **Edit:** copy the corrected text and put your original back in the Claude input.

If you don't choose within a minute, your original prompt is sent.

## Settings

| Setting | Default | |
|---|---|---|
| `promptpilot.enabled` | `true` | Master switch |
| `promptpilot.autoCorrect` | `true` | Correct Claude Code prompts on Send |
| `promptpilot.mode` | `quick` | `quick` / `improve` / `enhance` / `pro` |
| `promptpilot.outputLanguage` | `keep` | `keep` (fix English only) / `english` (translate Hinglish and other languages) |
| `promptpilot.provider` | `nvidia` | `nvidia` / `anthropic` / `openai-compatible` |
| `promptpilot.model` | *(provider default)* | NVIDIA: `google/gemma-4-31b-it`. Anthropic: `claude-opus-5-5`. |
| `promptpilot.baseUrl` | | For `openai-compatible` only |
| `promptpilot.effort` | `low` | Anthropic only |
| `promptpilot.preview` | `false` | Ask before sending |
| `promptpilot.timeoutMs` | `8000` | Then the original is sent. Up to `60000` (1 minute) |
| `promptpilot.maxPromptBytes` | `20480` | Larger prompts are sent unchanged and never leave your machine |
| `promptpilot.history.enabled` | `false` | Keep the last 50 corrections locally |

## What is protected

These are replaced with placeholders **before** the prompt leaves your machine, so the model never sees them and can't change them:
- fenced code blocks and inline code
- URLs and e-mail addresses
- file paths, Windows paths, dotfiles and file names
- API routes (`/api/users/:id`)
- shell commands (`npm install`, `git commit -m "…"`, `$ …` lines)
- environment variables (`$HOME`, `${API_URL}`, `NODE_ENV`, `%APPDATA%`)
- package names and versions (`@scope/pkg@1.2.3`)
- git hashes and issue references
- function calls, member access, and camelCase/PascalCase/snake_case identifiers
- `C#`, `C++` and `.NET`

After the model answers, every placeholder must come back exactly once. If any is missing, duplicated or altered, the correction is thrown away. Corrections are also rejected if they drop a negation ("don't", "never"), change a number, add code, drop list items, answer the prompt instead of editing it, or change its length too much.

Tip: put anything unusual in backticks to guarantee it is protected.

## Privacy

Prompt text goes only to the provider you configure, using your own key. Protected content (code, paths, identifiers) is masked before sending. There is no PromptPilot server, no telemetry, and no prompt logging. Details: [docs/PRIVACY.md](docs/PRIVACY.md).

## Known limitations

- **Preview:** the "edit" choice puts your *original* text back in the Claude input. Claude Code doesn't let a hook type the corrected text into it.
- **Waiting:** each prompt waits for the provider, up to `timeoutMs` (8 s by default).
- **Several windows:** with several VS Code windows open, the most recently focused one does the correction and shows its status.
- **Provider quality:** correction quality depends on the model. Run `npm run eval` with your key to measure it on the 200-prompt dataset (see [docs/TESTING.md](docs/TESTING.md)).

## Development

```bash
npm install
npm run build              # compile
npm test                   # 297 unit tests (Vitest)
npm run test:integration   # VS Code extension tests in a real VS Code
npm run test:mod           # Claude Code mod tests (claude plugin test)
NVIDIA_API_KEY=... npm run eval   # live quality check (spends credits)
npm run package            # build promptpilot-0.1.0.vsix
```

### Releasing

Bump `version` in `package.json`, commit, then tag and push:

```bash
git tag v0.2.0 && git push origin v0.2.0
```

GitHub Actions builds and tests the tag, then publishes a Release with the `.vsix` attached. A tag that doesn't match `package.json` fails the build, so a release can't ship the wrong version.

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
# prompt-fixer-for-vs-code
