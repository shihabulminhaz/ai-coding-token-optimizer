# Measuring Real Savings

Use this to find out whether the optimizer actually saves tokens and time on your project. The static `measure .` number is an estimate of exposure; only a before/after run of the same task is a measurement.

## Rules for a fair test
- Same task, same model, same agent, same settings in both runs.
- Start a new chat/session for each run (an old chat does not reload AGENTS.md).
- Use a medium task (about 15–40 minutes) with a clear "done" condition.
- One pair is an anecdote. Repeat with 2–3 different tasks before trusting the result.
- Commit or stash your own work before starting; step 3 discards the agent's code changes.

## Steps (PowerShell, run from the project root; on macOS/Linux use `mv` instead of `ren`)

1. Turn the optimizer off for the "before" run:
   ```powershell
   ren AGENTS.md AGENTS.off.md
   ren .kilocodeignore .kilocodeignore.off
   ```
2. Reload the agent (VS Code: Developer: Reload Window) so it forgets cached ignore rules, open a new chat, give the task prompt, let it finish. Note the session id (see "Getting the session log").
3. Discard the agent's changes and turn the optimizer back on:
   ```powershell
   git checkout .
   ren AGENTS.off.md AGENTS.md
   ren .kilocodeignore.off .kilocodeignore
   ```
4. Reload the agent again, open a new chat, give exactly the same prompt, let it finish.
5. Compare (Kilo Code):
   ```powershell
   npx --yes github:shihabulminhaz/ai-coding-token-optimizer measure --kilo list --dir <project-folder-name>
   npx --yes github:shihabulminhaz/ai-coding-token-optimizer measure --kilo <before-id> <after-id>
   ```
   Other agents: `measure --session before.json --compare after.json`.
   The output lists turns, input, cache-read, cache-write, output and total tokens, tokens per turn and wall time, each with a percentage change (negative = saving).

Skip `.kilocodeignore` lines if the project has no such file. If the project's entry file is CLAUDE.md, rename that instead.

Pitfalls seen in practice:
- If AGENTS.md is tracked by git, `git checkout .` restores the committed version even while it is renamed, so the "before" run is not clean. `doctor` warns about this; commit the current AGENTS.md before testing.
- The first run often pays a one-time setup cost (for example the agent running `npm install`). Discard a run where the environment changed, and run "before" again.
- Kilo Code loads ignore rules and plugins when it starts; renaming files without reloading the window has no effect.

## Getting the session log

Kilo Code: nothing to export. `measure --kilo` reads `~/.local/share/kilo/kilo.db` read-only (override with `--db`). `measure --kilo list --dir <project>` shows the newest sessions first.

With the Kilo CLI you can also export: `kilo export <session-id> | Out-File -Encoding utf8 before.json` (PowerShell `>` writes UTF-16).

Claude Code: transcripts are JSONL files under `~/.claude/projects/<project>/`; pass the file for each run.

OpenAI-style API logs with `usage` records also work.

`measure --session` reads only token and timestamp numbers, never message text. Keep exported sessions out of the repository: they contain your prompts and code.

## If the log cannot be read
If `measure` reports "No token usage records found", record the numbers by hand from the agent UI (task header token count / cost) and a clock:

| Task | Run | Model | Total tokens | Cost | Minutes | Turns | Done correctly? |
|---|---|---|---|---|---|---|---|
| | before | | | | | | |
| | after | | | | | | |

Saving % = (before − after) / before × 100.

## Reading the result
- `tokens per turn` shows context size; `turns` shows how much back-and-forth. Total ≈ turns × tokens per turn.
- The tool table shows calls and output size per tool; files listed under "re-read" were read more than once.
- Fewer total tokens with the task still done correctly = real saving.
- Fewer tokens but a broken or incomplete result = not a saving; the agent under-read.
- Cache-read tokens are usually the largest part; they fall when the agent opens fewer and smaller files.
- Wall time depends on the provider's speed and queue. Compare time only within the same session window, and expect the optimizer to change tokens more than time.
