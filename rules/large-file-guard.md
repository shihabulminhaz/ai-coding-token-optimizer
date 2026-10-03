# Large File Guard

Default threshold: 300 lines.

If a file exceeds the threshold:
- locate relevant symbols first;
- read a bounded range;
- avoid full-file reads unless imports, shared state, or control flow require it.

Suggested range: 80–160 lines around the target, then expand as evidence requires.
