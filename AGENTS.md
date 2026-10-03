# AI Coding Rules

## Core objective
Minimize unnecessary context and tool output while preserving correctness.

## Context budget
- Keep this file small.
- Do not paste large documentation, source files, logs, generated files, or dependency manifests here.
- Use `docs/ai/` for project maps and durable context.
- Use `docs/ai/CHECKPOINT.md` for the current task state.

## Mandatory workflow
1. Understand the task.
2. Read the smallest relevant project-map document.
3. Search for exact symbols/paths before opening large files.
4. Read only the needed line range when a file is large.
5. Do not reread unchanged files unless new evidence requires it.
6. Run the narrowest relevant test/check.
7. Compress noisy command output before using it as context.
8. Update the task checkpoint after meaningful milestones.

## Large-file rule
For files over 300 lines:
- Search for the relevant symbol first.
- Read a focused range around matches.
- Read the whole file only when global context is actually required.

## Generated/noisy files
Avoid loading:
- lockfiles
- build output
- generated API clients
- minified bundles
- coverage reports
- full logs
unless directly relevant.

## Terminal output
Prefer concise commands and filtered output. Surface errors, warnings, changed files, and the smallest useful stack trace.

## Change discipline
- Make the smallest change that solves the task.
- Inspect the existing implementation before replacing it.
- Preserve established architecture unless the task explicitly calls for redesign.
- Never expose secrets or copy environment values into documentation.

## Verification
After changes:
- Run the narrowest relevant check first.
- Expand to broader tests only when needed.
- Report exactly what was verified and any remaining uncertainty.

## Model routing
When the host supports multiple models:
- Cheap model: discovery, simple searches, mechanical edits, straightforward explanations.
- Medium model: normal bug fixes and feature work.
- Strong model: architecture, security/auth, database migrations, complex refactors.
Never trade correctness for token savings.

## Reuse
For project-specific details use:
- `docs/ai/PROJECT.md`
- `docs/ai/ARCHITECTURE.md`
- `docs/ai/DATABASE.md`
- `docs/ai/AUTH.md`
- `docs/ai/ROLES.md`
- `docs/ai/FILE-MAP.md`
