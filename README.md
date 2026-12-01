# AI Coding Token Optimizer v2.6.1

Reusable guidance for reducing coding-agent context waste while preserving correctness.

## What changed in v2.6.1
- Adds native host entry pointers: `AGENTS.md` remains canonical, while missing `CLAUDE.md` and `GEMINI.md` files receive one-line imports for Claude Code and Gemini CLI.
- Preserves pre-existing entry files, imports, settings, and user edits across reruns and uninstall; only installer-owned blocks, files, and import lines are removed.
- Kilo Code, OpenCode 2.x and Claude Code hooks get the fixes below; the Antigravity adapter from v2.6.0 is unchanged.
- Fixes quoted commands, nested shells/substitutions, and package-manager directory flags without blocking local typecheck/lint/test commands; `allow-install` never lifts dev-server or opted-in build rules.
- Read guards remember only delivered ranges (including paged reads at nonzero offsets), never replace a partial page with a duplicate note, and skip deduplication above 4 MiB.
- Plugin setup/runtime errors fail open; intentional policy denials still block commands. Claude hooks also fail open if their shared core cannot load.

## What changed in v2.4 (from a measured test)
A before/after test on a real 960-file Next.js + Supabase project showed:
- Cost is driven by **turns x context**, not by any single read: ~96% of tokens were cache reads of the re-sent conversation. Rules that make the agent read in many small slices add turns and cost more.
- The largest saving came from the agent **not running `npm install`**: 44% fewer tokens and 2.7x faster on the same task.

So v2.4:
- rewrites the entry block: batch reads, one generous range for large files, no installs/builds/dev servers, filter long output; sized to small/medium/large projects;
- adds an opt-in **Kilo Code / OpenCode plugin** (`--with-kilo-plugin`) that enforces the no-install rule and compacts noisy command output;
- `measure` suggests folders to ignore, reports plugin activity, and reads Kilo sessions directly (`measure --kilo`) with a per-tool and re-read breakdown;
- fixes AUTH/DATABASE map accuracy and warns when a tracked entry file will be reverted by `git checkout .`.

V2 combines two complementary ideas:
- **Entry-point economics:** keep always-loaded AGENTS.md / CLAUDE.md small and measurable.
- **Runtime discipline:** search first, batch reads, avoid many small slices, suppress repetitive terminal output, and avoid duplicate reads.

The key design rule is **minimum structure for the project size**. Do not scaffold ten maps and nine rules into every repository.

## Core model
| Size | Files | Entry block | Maps |
|---|---|---|---|
| Small | ≤200 | core rules only (~700 bytes) | none |
| Medium | 201–500 | + PRODUCT.md pointer | PRODUCT.md (+ area maps with evidence) |
| Large / monorepo | >500 | + list of the area maps actually generated | PRODUCT, DATABASE, AUTH, ROUTES, API, OPERATIONS as evidence allows; package maps |

Maps are navigation hints, not source-of-truth. Source/config/schema wins on facts.

## Install
For a target repository:
1. Read GITHUB-PROMPT.md into a repository-capable coding agent.
2. Let the agent profile the target project before creating maps.
3. Install only the maps/rules that the profile and task justify.
4. Keep the target project's existing security and release instructions intact.

For manual use, SKILL.md is the canonical workflow.

## Optional tooling
- scripts/profile-project.sh detects project size and common domains.
- scripts/check-maps.py checks entry-point size and local Markdown links.
- references/verification.md explains no-loss/link/truth checks.
- references/templates.md contains lean templates instead of eager project scaffolding.

## What this does not do
It does not lower model/provider prices, quotas, or context limits. It reduces unnecessary context and rediscovery work.

## One-command installer

The installer is stack-agnostic: it can initialize a JavaScript, Python, PHP, Java, Go, Rust, or other repository because it only manages agent/context files. The installer itself requires Node.js 18+.

### Run directly from GitHub

From the root of any target repository:

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init .
```

It profiles the repository first and installs only the minimum useful structure. It preserves existing host files and adds a marked optimizer block instead of replacing user content. `AGENTS.md` is canonical when present (or when creating a new entry); missing `CLAUDE.md` and `GEMINI.md` files get native one-line imports, `@AGENTS.md` and `@./AGENTS.md`. Existing Claude/Gemini-only layouts keep their existing canonical entry.

### Safe preview

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --dry-run
```

### Inspect / repair state

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer profile .
npx --yes github:shihabulminhaz/ai-coding-token-optimizer doctor .
```

These commands run the default branch. To pin a version, append a published tag (for example `#v2.3.0`) after the repository name; check the repository's tags first, because an unpublished tag makes `npx` fail.

### Optional rules (opt-in)

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-rules
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-speed
```

- `--with-rules` copies the runtime rules (large files, noisy output, rereads, long-task checkpoint) to `docs/map/rules/` and adds a one-line pointer to the entry block.
- `--with-speed` copies `parallel-worktrees.md`: how to split a large task into parts with a copy-paste plan per part, and run them in Kilo Agent Manager (worktree isolation) or separate git worktrees. This reduces wall-clock time, not tokens.

Both are remembered in the manifest, so later `init` runs keep them. `uninstall` removes them.

### Kilo Code / OpenCode plugin (opt-in)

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

Measured on the same task and model (960-file Next.js project): v2.4 plugin + rules used 21% fewer tokens than the baseline and 33% fewer than v2.3; shell output fell from ~20K to ~3K tokens. One run per condition, so treat it as indicative.

The Kilo plugin shares its command policy and output trimming with the OpenCode 2.x plugin; `init`
copies that shared code to `.kilo/ai-coding-token-optimizer/` (re-run `init . --with-kilo-plugin` in a
project to update an older copy).

### OpenCode 2.x plugin (opt-in)

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-opencode-plugin
```

Copies the plugin to `.opencode/plugins/ai-coding-token-optimizer/` (OpenCode 2.x loads it by itself). Blocks installs/downloads and dev servers, keeps whole error blocks with file:line hints in long output, read guard. Details and options: [plugins/opencode-v2/README.md](plugins/opencode-v2/README.md).

### Claude Code hooks (opt-in)

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-claude-hooks
```

Copies the hooks to `.claude/hooks/ai-coding-token-optimizer/` and adds Bash `PreToolUse`/`PostToolUse` entries to `.claude/settings.json` (other settings and hooks are kept; `uninstall` removes only these). Verified with real `claude -p` runs: installs are denied; long output of a successful command is trimmed (2,590 -> 832 chars). **Limit:** Claude Code does not let hooks replace the output of a *failed* command (`PostToolUseFailure` can only add context), so failing test/build output reaches Claude untrimmed; rewriting the command before it runs would change which permission rules match, so the adapter does not do it.

### Claude Code hooks: what they do

`plugins/claude-code/hooks.mjs` is a Claude Code [hooks](https://code.claude.com/docs/en/hooks) adapter that reuses the OpenCode v2 policy core. For the Bash tool only:
- **PreToolUse:** package installs, downloads (`npx` of a package not installed locally) and dev servers are denied (`permissionDecision: "deny"`) with the reason shown to Claude. Everything else goes through the normal permission flow. Commands are never rewritten.
- **PostToolUse:** long `stdout`/`stderr` is compacted (head, tail, error lines from the middle, repeated lines collapsed) through `hookSpecificOutput.updatedToolOutput`, keeping the Bash result shape (`stdout`, `stderr`, `interrupted`, `isImage`). Failed calls (string results) and images are left alone. The command already ran; only what Claude sees is shorter.
- No read guard, so nothing needs a `PostCompact` reset.

To install by hand instead, merge the `hooks` block from [`plugins/claude-code/settings.example.json`](plugins/claude-code/settings.example.json) into a project's `.claude/settings.json` (or `.claude/settings.local.json`) and change the path to this checkout. Per project: `.claude/allow-install` allows installs/downloads for one task, not dev servers; `.claude/no-compact` turns trimming off. Any hook error fails open (no output, exit 0).

### Antigravity CLI (agy) hooks (opt-in)

`plugins/antigravity/hooks.mjs` is an adapter for the [Antigravity CLI](https://antigravity.google) lifecycle hooks (`hooks.json` in an `.agents/` customization root, or the global `~/.gemini/config/`). It reuses the OpenCode v2 policy core. agy's `PostToolUse` cannot see the tool result, so shell output is trimmed by rewriting the command (`overwrite.CommandLine`) to run through `plugins/antigravity/run.mjs`, which runs it in Windows PowerShell (the shell agy uses on Windows), passes the real exit code through and prints the compacted output.
- **run_command:** installs/downloads and dev servers are denied with a reason (node_modules is first borrowed from the main checkout when `linkNodeModules` is on and the lockfile matches); Unix pipes (`| head`, `| grep`, ...) are rewritten for PowerShell; long output is compacted; with `dedupeRepeatedFailures`, an identical failure with no file changed is answered once with a short note.
- **read_file:** whole-file lock-file reads are denied; reads without an end line are capped at `readMaxLines`; tiny ranges are widened to `readMinLines`; an unchanged range read again within a few calls is answered once with a short note (reading it again returns the text). Reads are remembered only after they succeed (`PostToolUse` on `read_file`).
- Not possible on agy: trimming `grep_search`/`list_dir` output (no result access) and dropping tools from the prompt.

Install: copy [`plugins/antigravity/hooks.example.json`](plugins/antigravity/hooks.example.json) to `.agents/hooks.json` (or `~/.gemini/config/hooks.json`) and change the path. Options: env `AI_CODING_TOKEN_OPTIMIZER_OPTIONS` (JSON, same keys as the OpenCode plugin, including `logFile`). Per project: empty files `.agents/allow-install`, `.agents/block-build`, `.agents/no-compact`, `.agents/no-read-guard`. State for the read/failure dedupe lives in the OS temp folder, one file per agy conversation. Any hook error fails open. Verified in real `agy acp` sessions: a 400-line output 3,492 -> 624 chars, a repeated failure 1,201 -> 316 chars, a repeated 500-line read answered with a note, a whole lock-file read blocked.

### Other tools (Tokenade, RTK, snip)
- **Tokenade** installs a real Kilo/OpenCode plugin and compacts more than shell output (file reads, MCP, web). If you install it, do not also enable `--with-kilo-plugin` compaction (create `.kilo/no-compact`); the install/build guard can stay.
- **RTK** and **snip** hook Claude Code, Cursor and Codex directly, but on Kilo Code they only add a rules file asking the agent to prefix commands; nothing is enforced.
- Whatever you add, measure it the same way: `measure --kilo <before> <after>` on the same task and model.

### Measure

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer measure .
npx --yes github:shihabulminhaz/ai-coding-token-optimizer measure --session before.jsonl --compare after.jsonl
```

- `measure [path]` prints a static estimate (~4 bytes per token): always-loaded entry size, map size, source size, and what whole-file versus focused reads of large files would cost. It is an estimate of exposure, not a saving.
- `measure --session <log>` sums real token usage and wall time from an agent session log (JSONL/JSON with `usage` records, such as Claude Code transcripts, Kilo Code/OpenCode `export` JSON, or OpenAI Chat/Responses API logs). Units are reported separately: usage records, model calls, agent steps (only when the log carries `step_id`/`turn_id`), assistant records and user turns; a unit the log does not expose is `n/a`, never guessed. Responses API `input_tokens_details.cached_tokens` counts as cache read. Add `--compare <log>` for a before/after percentage. It reads usage numbers only, not message text. Compare the same task on the same model.
- `measure --kilo list [--dir <project>]` lists recent Kilo Code sessions; `measure --kilo <before-id> <after-id>` compares them straight from Kilo's local database (read-only; Node 22.13+): assistant records, model calls (step-finish parts), user turns, tokens, cost, wall time, tool calls with output size, and files read more than once. "First-record context" includes the task and any carried-over history, so it is an upper bound on fixed overhead. No export needed.
- `measure [path]` also lists **ignore candidates** (folders of large dumps/logs) and the Kilo plugin's activity.
- `--json` prints machine-readable output.

Step-by-step before/after procedure, Kilo Code export commands, and a manual fallback table: [references/measuring.md](references/measuring.md).

### Uninstall

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer uninstall . --yes
```

Uninstall removes only files created by the installer and, when an existing entry file was augmented, removes only the optimizer's marked block. It does not delete the user's entire `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`.

Installer-created `CLAUDE.md`/`GEMINI.md` import stubs are removed while pristine. If a user edits a stub, uninstall removes only the original import line and preserves the rest. Pre-existing imports and settings remain user-owned.

After publishing, the stable command is `npx ai-coding-token-optimizer init .`. npm exposes package executables through the package's `bin` field. 
