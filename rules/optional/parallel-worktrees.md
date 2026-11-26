# Optional: Parallel Worktrees (speed, not token saving)

Trigger: a large task (expected >20 minutes) that splits into 2–5 parts touching different files.

This cuts wall-clock time, not tokens. Each parallel agent loads its own context, so total tokens stay the same or rise slightly.

## Before splitting
1. Write a short plan: one line per part with its owned paths and its done-check (test/command).
2. Fix shared contracts first (types, API shapes, DB schema, route names) in one commit on the base branch. Parts must not change them.
3. Split only when parts own disjoint files. If two parts need the same file, keep them in one part.

Do not split: tightly coupled refactors, migrations plus the code that depends on them, debugging with an unknown root cause, or tasks under ~10 minutes.

## Plan output (copy-paste ready)
When asked to plan a parallel run, output one block per part, each usable as a standalone prompt in a new agent session:

```
Part <n>: <title>
Owns: <paths/globs this part may edit>
Do not touch: <shared contracts and other parts' paths>
Task: <what to build>
Done when: <narrow check command + visible behavior>
```

## Running
- Kilo Code: open Agent Manager, start one session per part with "worktree" isolation, paste that part's block.
- Otherwise, one worktree and one branch per part: `git worktree add ../<repo>-<part> -b <part>`.
- One agent session per worktree, started with only that part's plan lines and paths.
- Each part runs only its own narrow check. Run the full build/test suite once, after merging.
- In a single session, batch independent reads/searches into one step instead of one call per turn.

## Finishing
1. Merge parts one at a time into the base branch; run the narrow check after each merge.
2. Run the full suite once at the end.
3. Remove finished worktrees: `git worktree remove ../<repo>-<part>`.

Creating worktrees/branches, merging, and removing worktrees need the user's approval; this rule does not authorize them.
