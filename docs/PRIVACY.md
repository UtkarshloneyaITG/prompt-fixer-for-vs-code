# Privacy

## What leaves your machine

Only the text of a prompt you submit, or a selection you ask PromptPilot to
correct. It goes to the one provider you configured (NVIDIA by default,
Anthropic, or your own endpoint), over HTTPS, using your own API key.

**Before sending,** PromptPilot replaces code blocks, inline code, URLs, e-mail
addresses, file paths, commands, environment variables, package names,
versions, hashes and identifiers with placeholders like `⟦PP0⟧`. The provider
never sees those values.

## What never leaves your machine

- Your project files, workspace or conversation history. Only in pro mode does PromptPilot search the open workspace, on your machine, to list likely files; only the prompt text is sent to the provider, as in every mode. Files such as `.env`, keys and credentials are never searched.
- Prompts larger than `promptpilot.maxPromptBytes` (20 KB by default). They are sent to Claude unchanged.
- Prompts that are only code, slash commands, `!` shell commands, and machine-made prompts (task notifications, scheduled runs, messages from other sessions).
- Anything at all when `promptpilot.enabled` or `promptpilot.autoCorrect` is off.

There is no PromptPilot server and no telemetry.

## API keys

- Stored with VS Code **SecretStorage**, which uses the OS keychain. Never in `settings.json` or workspace files.
- One key per provider. Remove it with **PromptPilot: Remove API Key**.
- Error messages from providers are never shown or logged, only a classified reason such as "invalid key". Log lines also pass through a redactor that removes anything shaped like `nvapi-…`, `sk-ant-…`, `sk-…` or `Bearer …`.

## Logs

The **PromptPilot** output channel records metadata only: outcome, failure
reason, mode, provider, prompt length and duration. Prompt text is never logged.

## History

Off by default. When `promptpilot.history.enabled` is on, the last 50
corrections (original and corrected text) are kept in VS Code's local extension
storage. Turning the setting off deletes them, and so does **PromptPilot:
Clear Correction History**.

## The local bridge

The Claude Code mod reaches the extension over `http://127.0.0.1` on a random
port. Requests need a 256-bit random token from `~/.promptpilot/bridge.json`,
a file only your user account can read. Requests with a browser `Origin`
header or a non-loopback `Host` header are refused. Before sending any prompt
text, the mod checks the bridge's ID through `/v1/health`, so a stale file
can't send your prompt to another program that reused the port.
