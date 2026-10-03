# Verification

Use these checks after changing agent instructions or maps.

## 1. Entry-point budget
Measure bytes for AGENTS.md and host-specific entry points. Target ≤4KB; treat >8KB as a review trigger.

## 2. Link/anchor resolution
Verify every relative Markdown link resolves from its owning file. Check anchors when a link targets a heading.

## 3. No-loss check
When moving Markdown sections, compare headings, fenced-code blocks, links, and unique facts between old and new destinations. Prefer move-don't-copy.

## 4. Truth spot-check
For important map claims, inspect the referenced source/config/schema. Source facts win over stale maps.

## 5. Stale-reference check
Search for old filenames/section references after moves. Useful patterns include:
- `git grep -n "AGENTS.md §"`
- `git grep -n "CLAUDE.md §"`
- `git grep -n "docs/ai/"`

## 6. Working-tree safety
Review `git diff` and `git status`. Preserve unrelated changes.

Do not claim token savings without a controlled before/after measurement.
