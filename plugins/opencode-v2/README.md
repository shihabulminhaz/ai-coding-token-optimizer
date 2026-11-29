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
  { "package": "E:/work/ai-coding-token-optimizer/plugins/opencode-v2",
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

Options (all optional): `maxLines` 80, `head` 25, `tail` 40, `middleHits` 30, `otherMaxLines` 300,
`maxChars` 24000, `readMinLines` 250, `dedupeWithinCalls` 12, `blockInstall`, `blockDevServer`,
`blockBuild`, `readGuard`, `compact`, `logFile` (absolute path; numbers only, no output text).

Per-project overrides: empty files in `.opencode/` (or `.kilo/`): `allow-install`, `block-build`,
`no-compact`, `no-read-guard`.

Tests: `node --test test/opencode-v2.test.mjs`.
