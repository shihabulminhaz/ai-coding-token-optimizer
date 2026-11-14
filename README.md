# AI Coding Token Optimizer v2

Reusable guidance for reducing coding-agent context waste while preserving correctness.

## What changed in v2
V2 combines two complementary ideas:
- **Entry-point economics:** keep always-loaded AGENTS.md / CLAUDE.md small and measurable.
- **Runtime discipline:** search first, bound large-file reads, suppress repetitive terminal output, and avoid duplicate reads.

The key design rule is **minimum structure for the project size**. Do not scaffold ten maps and nine rules into every repository.

## Core model
- **Tiny/small (≤200 files):** inline map, usually one entry point only.
- **Medium (201–500):** one primary PRODUCT.md router + useful area READMEs.
- **Large/monorepo (>500):** hierarchical package routers and conditional domain maps.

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

It profiles the repository first and installs only the minimum useful structure. It preserves an existing `AGENTS.md` or `CLAUDE.md` and adds a marked optimizer block instead of replacing it.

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
- `--with-speed` copies `parallel-worktrees.md`: how to split a large task across git worktrees and parallel agent sessions. This reduces wall-clock time, not tokens.

Both are remembered in the manifest, so later `init` runs keep them. `uninstall` removes them.

### Measure

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer measure .
npx --yes github:shihabulminhaz/ai-coding-token-optimizer measure --session before.jsonl --compare after.jsonl
```

- `measure [path]` prints a static estimate (~4 bytes per token): always-loaded entry size, map size, source size, and what whole-file versus focused reads of large files would cost. It is an estimate of exposure, not a saving.
- `measure --session <log>` sums real token usage, turns, and wall time from an agent session log (JSONL/JSON with `usage` records, such as Claude Code transcripts, Kilo Code/OpenCode `export` JSON, or OpenAI-style API logs). Add `--compare <log>` for a before/after percentage. It reads usage numbers only, not message text. Compare the same task on the same model.
- `--json` prints machine-readable output.

Step-by-step before/after procedure, Kilo Code export commands, and a manual fallback table: [references/measuring.md](references/measuring.md).

### Uninstall

```bash
npx --yes github:shihabulminhaz/ai-coding-token-optimizer uninstall . --yes
```

Uninstall removes only files created by the installer and, when an existing entry file was augmented, removes only the optimizer's marked block. It does not delete the user's entire `AGENTS.md` or `CLAUDE.md`.

After publishing, the stable command is `npx ai-coding-token-optimizer init .`. npm exposes package executables through the package's `bin` field. 
