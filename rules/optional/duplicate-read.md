# Optional: Duplicate-Read Check

Trigger on repeated reads during long or multi-step tasks.

Before rereading, check whether the file changed (for example, `git diff <file>`) and whether the needed range was already inspected. Reread when changed, missing, truncated, or shown stale.
