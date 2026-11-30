# Optional: Terminal Output

Trigger for verbose output or failures.

Every line of command output stays in the conversation and is re-sent on every later turn.

Before running:
- Prefer the narrowest command: one test file, one package, the changed files only.
- Ask the tool for one-line-per-error output, so each line already carries `file:line`: `npx tsc --noEmit --pretty false`, `pytest -q --tb=short <file>`. Lint only the changed files (`npx eslint <changed files>`; ESLint 9 has no `unix`/`compact` formatter) and test one file (`node --test <one test file>`).
- Then trim with the tail (`| Select-Object -Last 60` on PowerShell, `| tail -60` on bash). Do not keep only lines matching "error": grouped formats (default ESLint, Jest/Vitest diffs, Python tracebacks) put the file path, test name or cause on other lines.
- On a failure, go straight to the `file:line` it names and read about 40 lines around it; do not scan the file.
- Do not run package installs, full builds or dev servers unless the user asked.

When reading output, retain:
1. command;
2. first actionable error;
3. file/line;
4. relevant warnings;
5. useful stack/context;
6. tail/final status.

Do not discard warnings merely because they are not the first error; a warning may explain the failure.
