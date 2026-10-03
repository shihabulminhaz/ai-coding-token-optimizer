# AI Coding Token Optimizer

Reusable rules and project-context structure for reducing AI coding-agent token waste.

## Goals
- Search before reading.
- Read only relevant file ranges.
- Prevent repeated reads of unchanged files.
- Compress noisy terminal output.
- Keep always-loaded instructions small.
- Maintain a compact project map and task checkpoint.
- Route simple work to cheaper models when supported by the host agent.

## Install into a project

Copy these into the target project:
- `AGENTS.md`
- `docs/ai/`
- `rules/`

Then customize `docs/ai/PROJECT.md`, `ARCHITECTURE.md`, `DATABASE.md`, and `FILE-MAP.md`.

## Important

This repository provides instructions and templates. It does not change model pricing or provider limits by itself.
