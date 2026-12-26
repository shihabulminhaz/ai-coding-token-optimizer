# AI Coding Token Optimizer

[![test](https://github.com/shihabulminhaz/ai-coding-token-optimizer/actions/workflows/test.yml/badge.svg)](https://github.com/shihabulminhaz/ai-coding-token-optimizer/actions/workflows/test.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

**Reduce token usage in Claude Code and other AI coding agents.** Keeps noisy shell output out of the context window, and stops surprise installs and dev servers.

**Makes long command output 44–79% smaller before it reaches the model**, without hiding the errors your agent needs ([results](#results), [how it stays safe](#safe-by-design)).

Works with **Claude Code, OpenCode, Kilo Code and Antigravity CLI**. No dependencies and no account.

![Tokens saved on each output it shortens: Antigravity CLI 79% on a cloud server (71% over all runs), OpenCode 54%, Kilo Code 54%, Claude Code 44%](docs/assets/results.svg)

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-claude-hooks
```

## Why

An agent re-sends the whole conversation on every step. A 400-line test log is not paid for once; it is carried along for the rest of the session. This tool shortens that log before the model sees it and keeps the parts that matter: the start, the end, and the errors in between.

```text
line 1
...
[... 335 lines omitted by ai-coding-token-optimizer. Re-run a narrower command
 (one file, a filter, or a line range) if you need them ...]
...
line 400
```

## Who it is for

- You use one of the four agents above on medium or large projects.
- Your agent often runs tests, type checks, linters, or searches with long output.
- You do not want an agent to run `npm install` or start a dev server without asking.

It will help little on tiny projects or in chats that run few commands.

## Install

You need Node.js 18+ (22.13+ for `measure --kilo`). Run from your project folder and pick your tool:

| Tool | Command |
|---|---|
| Claude Code | `npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-claude-hooks` |
| OpenCode 2.x | `npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-opencode-plugin` |
| Kilo Code | `npx --yes github:shihabulminhaz/ai-coding-token-optimizer init . --with-kilo-plugin` |
| Antigravity CLI | [Copy one config file](docs/hosts.md#antigravity-cli-agy-hooks-opt-in) |

Then restart the agent. Add `--dry-run` to see the changes first. Flags can be combined.

`init` also adds a short, marked block of rules to `AGENTS.md` (or your existing `CLAUDE.md` / `GEMINI.md`) and, on projects above 200 files, small navigation maps in `docs/map/`. Your own text is kept.

**Uninstall:**

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer uninstall . --yes
```

This removes only what the installer added.

## What it does

| | Claude Code | OpenCode | Kilo Code | Antigravity |
|---|:-:|:-:|:-:|:-:|
| Trim long shell output, keep errors | ✅ | ✅ | ✅ | ✅ |
| Block package installs and downloads | ✅ | ✅ | ✅ | ✅ |
| Block dev servers that never exit | ✅ | ✅ | ✅ | ✅ |
| Avoid repeat and tiny file reads | – | ✅ | ✅ | ✅ |

If the optimizer itself fails, it steps aside and the agent works as usual.

**Known limits**
- Claude Code does not let hooks shorten the output of a *failed* command, so that arrives in full.
- Trimming can hide a line the agent needed. The note tells it to run a narrower command.
- The block is a guard against waste, not a security sandbox.

Per-tool behaviour and options: [docs/hosts.md](docs/hosts.md).

## Switches

Create an empty file in the project to change behaviour:

| File | Effect |
|---|---|
| `allow-install` | allow installs and downloads (dev servers stay blocked) |
| `no-compact` | turn trimming off |
| `no-read-guard` | turn the read guard off (not Claude Code) |
| `block-build` | also block full builds (not Claude Code) |

The folder is `.claude/`, `.opencode/`, `.kilo/` or `.agents/`, matching your tool.

## Safe by design

Cutting harder would save more, but an agent that misses an error makes mistakes and burns more tokens fixing them. So the defaults are moderate:

- **Short output is never touched.** Trimming starts above 80 lines or 24,000 characters. In the Claude Code log below, 74% of outputs went through unchanged.
- **Errors stay whole.** For TypeScript, ESLint, Node test, Vitest, Jest, Next.js, Python and PowerShell errors, the complete error block is kept: file, message, expected and actual values. In a check on 13 failing outputs (8 synthetic, 5 real), no needed detail was lost.
- **Source files stay in one piece.** A code file printed with `cat`, `sed -n` or `head` is sent whole up to 250 lines. A longer one is cut once, with the line number to go on from. When the same command also does something else, such as a search, the general rule below applies.
- **Other long output** keeps its first 25 lines, last 40 lines, and up to 30 error or warning lines from the middle.
- **Nothing disappears silently.** A note says how much was left out and how to get it.
- **Your code is not touched.** Edits and searches are never blocked, and trimming changes only what the model sees.

## Results

**14.3 million of 25.9 million tokens of long output saved so far (55%)** in the author's own work and testing. That is only what was logged: output trimming started on 15 November 2026, and some use since then ran without a log (Claude Code was not logged until 15 December).

I built this tool for my own daily work and have used and improved it there since October 2026. Every number here was measured in that work, not in a demo. If your agent runs a lot of tests, builds and searches, you can expect savings in the same range; short, quiet commands leave less to save. You do not have to take my word for it: [measure your own work](#measure-your-own-work).

Whatever a command prints becomes input tokens for the model. This is how much was saved on the outputs that were long enough to shorten (15 November to 26 December 2026):

| Tool | Outputs shortened | Before | After | Tokens saved | Saving |
|---|--:|--:|--:|--:|--:|
| Antigravity CLI | 1,434 | 4.3M | 1.2M | 3.1M | **71%** (cloud server: **79%**) |
| OpenCode | 12,561 | 16.4M | 7.5M | 8.9M | **54%** |
| Kilo Code | 677 | 0.8M | 0.4M | 0.4M | **54%** |
| Claude Code | 3,113 | 4.4M | 2.5M | 1.9M | **44%** |
| **Total** | **17,785** | **25.9M** | **11.6M** | **14.3M** | **55%** |

The cloud server figure for Antigravity CLI is from 314 outputs, which are included in the row.

Short outputs pass through untouched. Counting every shell output, short ones included, the saving is:

| Tool | Shell outputs counted | Saving |
|---|--:|--:|
| Kilo Code | 1,216 | **45%** |
| OpenCode | 11,769 | **42%** |
| Antigravity CLI | 1,655 | **39%** |
| Claude Code | 9,581 | **28%** (31% in the first two days on 2.7) |

**Where the saving comes from**
- **Input tokens:** counted above, once per output. Agents re-send the conversation on every step, so a shorter output keeps saving on later steps too. That extra is not in the tables. For Claude Code and OpenCode on my PC it adds up to about 120 million tokens that were not sent again (an estimate up to the next compaction; most of them would have been cheaper cached input).
- **Blocked installs and dev servers:** their logs never reach the model. Not counted either.
- **Output tokens** (what the model writes): not reduced by this tool.

**How to read the numbers**
- Tokens are estimated at 4 characters each, from logged output sizes.
- The second table was counted from saved sessions on my PC. For OpenCode, Kilo Code and Antigravity nearly all of it is from before 2.7, which sends source files up to 250 lines whole and so trims less when an agent prints many of them.
- This is the saving on tool output, not on the whole bill. Prompts, file contents and replies are extra.

### The whole Claude Code session

Trimming works best together with the settings in [Save more in Claude Code](#save-more-in-claude-code). With both in place, my main sessions cost **24% less per step**:

| Average per step | Before | After | Change |
|---|--:|--:|--:|
| Context sent | 391K tokens | 257K tokens | **-34%** |
| Cost, in input-token equivalents | 57K | 43K | **-24%** |

Same model (Claude Opus 5.6), 2,339 steps before and 808 after, 22 to 25 December 2026. This is everyday work, not a controlled test. Trimming was already on before, so most of this drop comes from the earlier compaction point.

### Measure your own work

Total session tokens vary a lot between runs of the same task, so compare several sessions:

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer measure --session before.jsonl --compare after.jsonl
```

How to run a fair test: [references/measuring.md](references/measuring.md).

## Save more in Claude Code

In long sessions most of the cost is old context sent again on every step, which trimming alone does not fix. These settings are yours to choose; this tool does not change them:

- **Check where compaction starts.** A model with a 1M window can carry several hundred thousand tokens per step before it summarises. `autoCompactWindow` in `~/.claude/settings.json` sets an earlier point. Too early costs more, because the agent has to read things again.
- **Turn off connectors you do not use.** Each one adds its tool names and instructions to every session. `/mcp` lists them.
- **Start a new session for a new task,** so the old one is not carried along.

## Other commands

| Command | Purpose |
|---|---|
| `profile .` | show project size and type |
| `doctor .` | check an existing install |
| `measure .` | estimate always-loaded context and suggest folders to ignore |
| `init . --with-rules` | add optional written rules for large files, noisy output and long tasks |
| `init . --with-speed` | add a guide for splitting big tasks across git worktrees |
| `init . --with-ignore` | add an ignore file for large dumps and logs |

## FAQ

**How do I reduce token usage in Claude Code?**
Most of a long session is old context sent again on every step. Keep large outputs out of it: run narrow checks, read parts of files, start a new session for a new task, and let this tool trim the long output that still comes back.

**Does it change what my commands do?**
No for Claude Code: the command runs as written and only the text the model sees gets shorter. In OpenCode and Antigravity on Windows, Unix pipes such as `| head` are also rewritten to their PowerShell form so they work.

**Does it work with subscriptions as well as API keys?**
Yes. It works on the tool output, not on the API. With an API key you pay for less input; on a subscription your session has more room.

**Can the agent still see the full output?**
Yes. The note in a trimmed output tells it to run a narrower command, and `no-compact` turns trimming off.

**Does it work with Cursor, Codex or Gemini CLI?**
There is no adapter for them yet. Only the written rules that `init` adds to `AGENTS.md` or `GEMINI.md` apply there.

## Privacy

Everything runs on your machine and the tool sends nothing anywhere. Activity logs hold sizes and counts, not commands, output or file contents. `npx` downloads the package from GitHub.

## Support the project

I made this for myself, it has paid off in my own work every day, and I share it free in the hope that you benefit too. If you do:

- ⭐ **Star the repo.** It takes a second, helps other people find it, and keeps me motivated to improve it.
- 📊 **Share your before and after numbers** in an [issue](https://github.com/shihabulminhaz/ai-coding-token-optimizer/issues), good or bad. Real results decide what gets improved next.
- 🐛 **Report anything it cut that your agent needed.** Those reports matter most.

Thank you for trying it!

## Contributing

Pull requests are welcome, from a typo fix to a whole new adapter. Good places to start:

- **An adapter for another tool,** such as Cursor, Codex CLI or Gemini CLI. All adapters share one core, so each is mostly glue code.
- **Error formats it does not know yet:** Go, Rust, Java, PHP and others.
- **A command it blocked or trimmed wrongly,** with a test that shows it.

Every pull request gets a review, and merged work is credited in the [CHANGELOG](CHANGELOG.md). For a bigger change, open an issue first so we can agree on the approach. Setup and tests: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE) © 2026 [Md. Shihabul Minhaz](https://github.com/shihabulminhaz)

You may use, change and share it, also in commercial work. If you redistribute it, changed or not, you must keep the copyright notices, the license and the [NOTICE](NOTICE) file with the original author's name, and say which files you changed. The license does not let anyone use the project's name as their own. The original project lives at [github.com/shihabulminhaz/ai-coding-token-optimizer](https://github.com/shihabulminhaz/ai-coding-token-optimizer).
