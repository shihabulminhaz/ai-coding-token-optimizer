# Contributing

Bug reports and pull requests are welcome.

- Run the tests with `node --test` (Node 22+). There is nothing to install.
- The project has no dependencies; please keep it that way.
- Add a test that fails without your change.
- Shared command policy and trimming live in `plugins/opencode-v2/core.js`; every adapter uses it, so a fix there reaches all tools.

A useful bug report has the tool and its version, your OS, the command, and what was wrongly blocked or trimmed. Remove private paths and keys from pasted output first.
