# Duplicate Read Prevention

Treat a file read as reusable context for the current task.

Before rereading:
- check whether the file changed;
- check whether the required symbol/range was already inspected;
- use the existing context when it still answers the question.

Reread only when:
- the file changed;
- a missing section is now required;
- previous context was truncated or shown to be stale.
