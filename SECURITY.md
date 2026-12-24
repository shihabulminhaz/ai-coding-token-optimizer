# Security

## Reporting a problem

Please report a vulnerability privately with GitHub's **Report a vulnerability** button on the [Security tab](https://github.com/shihabulminhaz/ai-coding-token-optimizer/security), not in a public issue. Fixes go into the latest version.

## What the tool can access

- It runs as a hook or plugin inside your coding agent, with your user's permissions. It reads the command about to run and the output that came back.
- It makes no network requests and needs no account, API key or secret.
- Activity logs hold sizes and counts, never commands, output or file contents.
- `init` writes only the files it lists; use `--dry-run` to see them first. `uninstall` removes what it added.

## What it is not

Blocking installs and dev servers prevents waste and surprises. It is not a sandbox, and a determined command can get around it. Keep your agent's own permission settings on.
