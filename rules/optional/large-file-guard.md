# Optional: Large-File Guard

Trigger when a relevant file is >250 lines.

Every tool call is a turn, and every turn re-sends the whole conversation. Many small reads cost more than one bigger read.

1. Search the target symbol first (one search for all symbols you need).
2. Read one generous range around the match, typically 200–400 lines, in a single call. Add the imports/header range in the same step when types or helpers matter.
3. Do not walk a file in 50–100 line slices, and do not re-read a range that is already in context.
4. Read the whole file only when the change is global (renames, file-wide refactors) or the file is under ~400 lines.
