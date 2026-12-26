# Per-tool details

What each adapter does, its switches and its limits. For a quick start see the [README](../README.md).

## Kilo Code / OpenCode plugin (opt-in)

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-kilo-plugin
```

Writes `.kilo/plugin/ai-coding-token-optimizer.js` (Kilo loads it at start; reload the VS Code window). For the shell tool only, it:
- blocks package installs and dev servers with a message telling the agent to use a narrow check or ask the user; full builds are allowed unless `.kilo/block-build` exists;
- compacts long output (>80 lines): strips ANSI codes, collapses repeated lines, keeps the head, the tail and error/warning lines from the middle.

For the read tool (read guard, v2.5):
- widens very small line ranges to 250 lines, so a large file is not walked in many slices;
- when an unchanged range is read again within the last 12 tool calls, returns a short note instead of the same text; reading the same range again right after the note returns the full text, so the agent never gets stuck. Older reads are always sent again, because the agent may already have pruned them from context; tracking resets on compaction;
- refuses whole-file reads of lock files (search them instead).

It never changes files and never touches edit/search tools. Allow installs/downloads for one task by creating `.kilo/allow-install` (dev-server and build rules still apply); turn compaction off with `.kilo/no-compact`; turn the read guard off with `.kilo/no-read-guard`. Activity is logged as numbers only (no paths or text) to `.kilo/token-optimizer-log.jsonl` and shown by `measure`.

The Kilo plugin shares its command policy and output trimming with the OpenCode 2.x plugin; `init`
copies that shared code to `.kilo/ai-coding-token-optimizer/` (re-run `init . --with-kilo-plugin` in a
project to update an older copy).

## OpenCode 2.x plugin (opt-in)

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-opencode-plugin
```

Copies the plugin to `.opencode/plugins/ai-coding-token-optimizer/` (OpenCode 2.x loads it by itself). Blocks installs/downloads and dev servers, keeps whole error blocks with file:line hints in long output, read guard. Details and options: [plugins/opencode-v2/README.md](../plugins/opencode-v2/README.md).

## Claude Code hooks (opt-in)

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-claude-hooks
```

Copies the hooks to `.claude/hooks/ai-coding-token-optimizer/` and adds shell `PreToolUse`/`PostToolUse` entries to `.claude/settings.json` (other settings and hooks are kept; `uninstall` removes only these). Verified with real `claude -p` runs: installs are denied; long output of a successful command is trimmed (2,590 -> 832 chars). **Limit:** Claude Code does not let hooks replace the output of a *failed* command (`PostToolUseFailure` can only add context), so failing test/build output reaches Claude untrimmed; rewriting the command before it runs would change which permission rules match, so the adapter does not do it.

## Claude Code hooks: what they do

`plugins/claude-code/hooks.mjs` is a Claude Code [hooks](https://code.claude.com/docs/en/hooks) adapter that reuses the OpenCode v2 policy core. For the Bash and PowerShell tools:
- **PreToolUse:** package installs, downloads (`npx` of a package not installed locally) and dev servers are denied (`permissionDecision: "deny"`) with the reason shown to Claude. Everything else goes through the normal permission flow. Commands are never rewritten.
- **PostToolUse:** long `stdout`/`stderr` is compacted (head, tail, error lines from the middle, repeated lines collapsed) through `hookSpecificOutput.updatedToolOutput`, keeping the Bash result shape (`stdout`, `stderr`, `interrupted`, `isImage`). Failed calls (string results) and images are left alone. The command already ran; only what Claude sees is shorter.
- **Statistics (off by default):** add `--stats <file.jsonl>` to the hook command to log the size of each shell output before and after trimming. Sizes, time and session id only; never commands or output text.
- No read guard, so nothing needs a `PostCompact` reset.

To install by hand instead, merge the `hooks` block from [`plugins/claude-code/settings.example.json`](../plugins/claude-code/settings.example.json) into a project's `.claude/settings.json` (or `.claude/settings.local.json`) and change the path to this checkout. Per project: `.claude/allow-install` allows installs/downloads for one task, not dev servers; `.claude/no-compact` turns trimming off. Any hook error fails open (no output, exit 0).

## Antigravity CLI (agy) hooks (opt-in)

`plugins/antigravity/hooks.mjs` is an adapter for the [Antigravity CLI](https://antigravity.google) lifecycle hooks (`hooks.json` in an `.agents/` customization root, or the global `~/.gemini/config/`). It reuses the OpenCode v2 policy core. agy's `PostToolUse` cannot see the tool result, so shell output is trimmed by rewriting the command (`overwrite.CommandLine`) to run through `plugins/antigravity/run.mjs`, which runs it in Windows PowerShell (the shell agy uses on Windows), passes the real exit code through and prints the compacted output.
- **run_command:** installs/downloads and dev servers are denied with a reason (node_modules is first borrowed from the main checkout when `linkNodeModules` is on and the lockfile matches); Unix pipes (`| head`, `| grep`, ...) are rewritten for PowerShell; long output is compacted; with `dedupeRepeatedFailures`, an identical failure with no file changed is answered once with a short note.
- **read_file:** whole-file lock-file reads are denied; reads without an end line are capped at `readMaxLines`; tiny ranges are widened to `readMinLines`; an unchanged range read again within a few calls is answered once with a short note (reading it again returns the text). Reads are remembered only after they succeed (`PostToolUse` on `read_file`).
- Not possible on agy: trimming `grep_search`/`list_dir` output (no result access) and dropping tools from the prompt.

Install: copy [`plugins/antigravity/hooks.example.json`](../plugins/antigravity/hooks.example.json) to `.agents/hooks.json` (or `~/.gemini/config/hooks.json`) and change the path. Options: env `AI_CODING_TOKEN_OPTIMIZER_OPTIONS` (JSON, same keys as the OpenCode plugin, including `logFile`). Per project: empty files `.agents/allow-install`, `.agents/block-build`, `.agents/no-compact`, `.agents/no-read-guard`. State for the read/failure dedupe lives in the OS temp folder, one file per agy conversation. Any hook error fails open. Verified in real `agy acp` sessions: a 400-line output 3,492 -> 624 chars, a repeated failure 1,201 -> 316 chars, a repeated 500-line read answered with a note, a whole lock-file read blocked.

**Auto mode and `--sandbox`:** agy then blocks commands from reading files outside your workspace, and that includes this tool's folder. Your commands still run, but their output is not trimmed. To keep trimming on, allow agy to read that folder in `~/.gemini/antigravity-cli/settings.json`:

```json
"permissions": { "allow": ["read_file(/path/to/ai-coding-token-optimizer)"] }
```
