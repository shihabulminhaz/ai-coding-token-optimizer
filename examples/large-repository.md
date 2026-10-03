# Large Repository Example

For a large repository:

```text
AGENTS.md
docs/
  map/
    PRODUCT.md
    ARCHITECTURE.md   # only when cross-package structure needs it
packages/
  web/
    AGENTS.md or README.md
  api/
    AGENTS.md or README.md
```

Load only the router relevant to the task. Domain maps are conditional. The root entry point remains small.
