# Terminal Output Compression

Do not feed large raw command output into the model when a filtered view is sufficient.

Prefer:
- error-only output;
- warning/error grep;
- relevant stack-trace sections;
- changed-file lists;
- targeted test output.

For build/test failures, retain:
1. command;
2. first actionable error;
3. related file/line;
4. concise stack/context;
5. final pass/fail summary.

Discard repetitive progress, dependency download noise, and duplicate errors unless they reveal a separate root cause.
