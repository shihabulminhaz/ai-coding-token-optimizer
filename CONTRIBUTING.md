# Contributing

Bug reports and pull requests are welcome, first-time contributors included.

- Run the tests with `node --test` (Node 22+). There is nothing to install.
- The project has no dependencies; please keep it that way.
- Add a test that fails without your change.
- Contributions are accepted under the project's Apache 2.0 license.
- Keep a pull request to one topic. For a bigger change, open an issue first.
- CI runs the tests on Windows, macOS and Linux. Merged work is credited in the CHANGELOG.
- Shared command policy and trimming live in `plugins/opencode-v2/core.js`; every adapter uses it, so a fix there reaches all tools.

A useful bug report has the tool and its version, your OS, the command, and what was wrongly blocked or trimmed. Remove private paths and keys from pasted output first.
