# Changelog

## 2.7.1 (26 December 2026)
- Antigravity: in Auto mode or with `--sandbox`, every shell command failed when this tool was outside the workspace. Commands now run as usual, and [one setting](docs/hosts.md#antigravity-cli-agy-hooks-opt-in) keeps the trimming on.
- README: savings for all four tools are now measured the same way. Before, the Claude Code figure covered every output and the others only shortened ones.

## 2.7.0 (24 December 2026)
First public release.
- Source files printed with `cat`, `sed -n` or `head` are sent whole up to 250 lines, and longer ones as one continuous part. Cutting their middle made the agent read them again.
- Claude Code hooks also cover the PowerShell tool, not only Bash.
- Text written to a file through a heredoc is no longer mistaken for a command.
- Fewer wrong blocks: scripts named `ci` or `update`, comments, and searches for "npm install" are allowed.
- Fewer missed blocks: bare `yarn`, `PORT=3000 npm run dev`, and commands after a single `&`.
- Hooks no longer switch off silently when the project is opened through a symlinked folder.
- Antigravity: non-English output is no longer garbled, and long output is not cut off at exit.
- Optional `--stats <file>` for the Claude Code hooks: logs output sizes before and after trimming (never text).
- `uninstall` removes `.claude/settings.json` when `init` created it and nothing else is in it.

## Earlier versions
In development and daily use since 3 October 2026.
- **2.6** (1 December 2026)**:** Antigravity CLI adapter; `CLAUDE.md` / `GEMINI.md` import `AGENTS.md`; safer command parsing and read guard.
- **2.5** (15 November 2026)**:** read guard: widens tiny reads, answers unchanged repeat reads with a short note, blocks whole lock-file reads.
- **2.4** (15 November 2026)**:** Kilo Code / OpenCode plugin; rules rewritten after measuring that cost is driven by turns x context.
- **2.3** (14 November 2026)**:** `measure` command and opt-in rules.
- **2.1** (4 October 2026)**:** one-command installer.
