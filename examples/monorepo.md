# Monorepo Example

Use hierarchical routing:

```text
AGENTS.md
docs/map/PRODUCT.md
packages/
  web/AGENTS.md
  admin/AGENTS.md
  api/AGENTS.md
```

A task for `packages/admin` should start with that package's router, not a full-repository scan.

Keep package instructions small and avoid copying root rules into every package.
