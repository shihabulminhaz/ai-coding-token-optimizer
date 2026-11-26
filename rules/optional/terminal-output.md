# Optional: Terminal Output

Trigger for verbose output or failures.

Every line of command output stays in the conversation and is re-sent on every later turn.

Before running:
- Prefer the narrowest command: one test file, one package, the changed files only.
- Filter long output (`| Select-String error` on PowerShell, `| grep -E "error|warn"` or `| tail -50` on bash).
- Do not run package installs, full builds or dev servers unless the user asked.

When reading output, retain:
1. command;
2. first actionable error;
3. file/line;
4. relevant warnings;
5. useful stack/context;
6. tail/final status.

Do not discard warnings merely because they are not the first error; a warning may explain the failure.
