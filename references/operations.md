# Operations Guidance

Use only when the target repository has meaningful build/deploy/CI/operational procedures.

Record commands and destinations, not secrets or private connection strings.

Prefer:
1. narrow validation first;
2. broader validation when evidence requires it;
3. concise failure output retaining the first actionable error, related file/line, relevant warnings, useful stack context, and tail.

If the project ships documentation, inspect package include/exclude rules so agent-only maps are not accidentally shipped.
