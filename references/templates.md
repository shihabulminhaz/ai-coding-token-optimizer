# Lean Templates

## Tiny/small project
Use the existing AGENTS.md/CLAUDE.md with a short inline project map. Do not create a documentation tree merely because the optimizer was installed.

## Medium project
Use:
- AGENTS.md ≤4KB core;
- docs/map/PRODUCT.md;
- area README routers only when they reduce repeated discovery.

Add domain maps only when the domain exists.

## Large/monorepo
Use a root router plus package-level routers. Keep package instructions local and small. Add domain maps only where they contain durable, high-value navigation facts.

## Move, don't copy
If reference material is moved out of an entry point, move it to its owning guide verbatim when possible. If the guide already contains the topic, merge only missing facts and repoint references.
