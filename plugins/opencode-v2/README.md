# OpenCode 2.x plugin

The Kilo/OpenCode 1.x plugin (`plugins/kilo/`) does not load in OpenCode 2.x: 2.x plugins are a
**directory** listed under `plugins` in `opencode.json`, whose `server.js` default-exports
`{ id, setup(ctx) }` and registers hooks with `ctx.tool.hook("execute.before" | "execute.after", cb)`.
Throwing in `execute.before` fails the tool call with that message; changing `result.content` in
`execute.after` changes what the model sees. Tool names in 2.3: `shell` (PowerShell on Windows), `read`
(input `{ path, offset, limit }`).

## Use

```json
"plugins": [
  { "package": "/path/to/ai-coding-token-optimizer/plugins/opencode-v2",
    "options": { "maxLines": 80, "logFile": "E:/path/to/token-optimizer.jsonl" } }
]
```

A plain string entry (`"plugins": ["<dir>"]`) works too. Restart OpenCode after changes.

## What it does

- **Blocks installs/downloads** in the shell tool: npm/pnpm/yarn/bun `install|i|ci|add|update`,
  `pnpm dlx`, `bunx`, `npx` of a package not in `node_modules/.bin` (or with `--yes`, `-p`, `pkg@ver`),
  pip/uv/poetry/pipx/conda, cargo/go/gem/composer/dotnet, winget/choco/scoop/brew/apt,
  `Install-Module`/`Install-Package`. Text-only segments (`git commit -m "..."`, `echo`) are ignored.
- **Blocks dev servers** (`npm run dev`, `next dev`, ...). Builds are allowed unless `blockBuild: true`.
- **Trims long output**: shell output over `maxLines` keeps `head` + `tail` lines, error-looking lines
  from the middle, and a "N of M lines omitted" note. Other tools (grep, glob, MCP, web) use
  `otherMaxLines`; any text over `maxChars` is cut. Read/edit/write output is never touched.
- **Read guard** (from v1): widens ranges under `readMinLines`, refuses whole lock-file reads, and
  replaces an unchanged range read again within `dedupeWithinCalls` calls with a short note (reading
  it once more returns the full text).
- **Error blocks, not error lines** (`diagnostics`, on by default, `diagnostics.js`): long output with
  tsc, ESLint, node test (spec/TAP), Vitest, Jest, Next build, Python or PowerShell errors is reduced
  to every complete error block (path, message, test name, expected/actual, cause chain, first project
  frame; internal stack frames hidden; identical blocks collapsed) plus one line telling the agent
  which file ranges to read. Unknown formats fall back to head + tail + error lines. Measured on 13
  outputs (8 synthetic + 5 real): 102,333 raw chars -> 35,487 with the old trimming (which lost the
  needed detail in 10 of 13) -> 19,660 with blocks (nothing lost). Real OpenCode 2.3 run: a failing
  `node --test` (212 lines, 5.6K chars) reached the model as 1.8K chars and it named both
  failing tests with file:line in one step.
- **Repeated failures** (`dedupeRepeatedFailures`, opt-in): the same command failing with the same
  output (timings ignored) while nothing in the git working tree changed is answered with "same
  failure as call N"; running it once more returns the full output. Any file change, a different
  output or exit code, or a success resets it.

Install into a project with the CLI: `init . --with-opencode-plugin` copies the plugin to
`.opencode/plugins/ai-coding-token-optimizer/`, which OpenCode 2.x loads by itself (no `opencode.json`
edit). Verified with a real OpenCode 2.3 run.

## Biggest saving: trim the fixed context

Every step re-sends the system prompt and every tool schema. Measured on OpenCode 2.3 (empty prompt):
46,000 chars per call, of which ~21K were the descriptions of every installed skill (`~/.claude`,
`~/.agents`, ...) and ~5K the Code Mode docs for 46 `browser_*` tools. For headless coding agents:

```json
"plugins": [{ "package": "<this dir>", "options": {
  "dropTools": ["browser_*", "experimental_*", "opencode_*", "question", "subagent", "websearch", "skill"] } }],
"permission": { "skill": "deny" }
```

`dropTools` (ids or `*` globs; read/edit/write/shell are never dropped) removes tools from what the
model is offered; `permission.skill: deny` removes the skill list. Result: 46,000 → 11,800 chars per
call; a real bug-fix task went from 56,888 to 13,103 input tokens (~11.4K → ~3.3K per
step). `question` is also useless headless (nobody answers). Keep `skill`/`browser_*` if your agents
use them.

## Second biggest: stop the history from growing

Each step re-sends the whole conversation. Real agent sessions ran 100-190 steps and grew to
130-170K tokens per step because custom provider models had no `limit`, so OpenCode never
compacted. Set one per model plus `compaction` in `opencode.json`:

```json
"compaction": { "auto": true, "keep": { "tokens": 12000 } },
"provider": { "x": { "models": { "m": { "limit": { "context": 64000, "output": 8000 } } } } }
```

Compaction triggers near `context - output`. Each compaction is one uncached summary call over the
whole context (it is not in the run's step list, so count it when measuring). Test (6 file reads):
135,575 -> 50,504 tokens including the compaction call; works through the Gemini proxies too.

Also: `readMaxLines` (e.g. 500) gives reads without a limit a page size (the read tool says where to
continue), and `fixPowerShell` (on by default) rewrites `| tail -n N`, `| head`, `| grep`, `| wc -l`
to PowerShell when the shell is PowerShell (skipped inside `bash -c`).

Options (all optional): `dropTools` [], `readMaxLines` 0 (off), `fixPowerShell` true, `maxLines` 80, `head` 25, `tail` 40, `middleHits` 30, `sourceLines` 250 (a source file printed with `cat`, `sed -n` or `head` is sent whole up to this many lines; use about 150 when your model compacts at a small context), `otherMaxLines` 300,
`maxChars` 24000, `readMinLines` 250, `dedupeWithinCalls` 12, `blockInstall`, `blockDevServer`,
`blockBuild`, `readGuard`, `compact`, `logFile` (absolute path; numbers only, no output text).

Per-project overrides: empty files in `.opencode/` (or `.kilo/`): `allow-install`, `block-build`,
`no-compact`, `no-read-guard`.

Tests: `node --test test/opencode-v2.test.mjs`.
