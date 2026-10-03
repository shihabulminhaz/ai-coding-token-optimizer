---
name: ai-coding-token-optimizer
description: Reduce unnecessary coding-agent context by maintaining concise project maps, searching before reading, limiting large-file reads, preserving existing instructions, and keeping task state compact.
---

# AI Coding Token Optimizer

Use this workflow in any repository-capable coding agent.

## 1. Preserve the host project's rules
- Detect the existing instruction entry point: AGENTS.md, CLAUDE.md, or equivalent.
- Do not replace or weaken existing mandatory rules.
- Add only a small pointer to the optimizer maps when needed.
- Never authorize commits, pushes, deployments, or destructive commands.

## 2. Build a concise project map
Create or refresh only the maps that are useful:
- PRODUCT.md: application code, components, routes, tests.
- CONTENT.md: content sources, templates, publishing locations.
- OPERATIONS.md: build, test, deploy, recovery, operational procedures.

For large repositories or monorepos, prefer package-level maps rather than one giant document.

Each entry should include:
- destination path;
- one-sentence purpose;
- optional related paths/tests.

Do not duplicate source documentation.

## 3. Use maps before exploration
For each task:
1. Identify the relevant map.
2. Follow the most likely links.
3. Search when the map is missing/incomplete.
4. Read actual source before changing it.

A map is a starting index, not a substitute for code inspection.

## 4. Keep context economical
- Search symbols before opening large files.
- Read focused ranges for large files.
- Avoid generated files, lockfiles, bundles, coverage and huge logs unless directly relevant.
- Do not reread unchanged files or repeat the same discovery work without a reason.

## 5. Keep maps maintained
When a task changes paths or responsibilities:
- update the affected map in the same change;
- remove stale links;
- avoid rewriting unrelated documentation.

After mapping changes, verify that referenced paths exist.

## 6. Optional redacted result report
When the host workflow benefits from an audit record, create a short report containing:
- maps created/updated;
- high-level token-saving opportunities;
- validation performed;
- no secrets or private source contents.

Do not send or upload the report automatically.

## 7. Finish with a compact checkpoint
Record the current task state in docs/ai/CHECKPOINT.md and keep it short.

## Output principle
Prefer high-signal context over maximum context. Expand only when evidence requires it.
