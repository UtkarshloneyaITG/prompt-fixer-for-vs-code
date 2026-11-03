# PromptPilot mod for Claude Code

Corrects the spelling, grammar and punctuation of each prompt you send, before Claude reads it. Code, file paths, commands and identifiers are never changed.

This mod is the Claude Code half of the PromptPilot VS Code extension. It hooks `prompt.submit`, sends the prompt you typed to the extension over a token-protected loopback connection, and replaces the text with the corrected version. If the extension isn't running, or anything fails, your original prompt is sent unchanged, exactly once. Slash commands, `!` shell commands and machine-made prompts are never touched.

Install it from VS Code with **PromptPilot: Connect to Claude Code**, then run `/reload-plugins`.
