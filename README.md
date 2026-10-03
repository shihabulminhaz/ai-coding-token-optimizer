# AI Coding Token Optimizer v2

Reusable guidance for reducing coding-agent context waste while preserving correctness.

## What changed in v2
V2 combines two complementary ideas:
- **Entry-point economics:** keep always-loaded AGENTS.md / CLAUDE.md small and measurable.
- **Runtime discipline:** search first, bound large-file reads, suppress repetitive terminal output, and avoid duplicate reads.

The key design rule is **minimum structure for the project size**. Do not scaffold ten maps and nine rules into every repository.

## Core model
- **Tiny/small (≤200 files):** inline map, usually one entry point only.
- **Medium (201–500):** one primary PRODUCT.md router + useful area READMEs.
- **Large/monorepo (>500):** hierarchical package routers and conditional domain maps.

Maps are navigation hints, not source-of-truth. Source/config/schema wins on facts.

## Install
For a target repository:
1. Read GITHUB-PROMPT.md into a repository-capable coding agent.
2. Let the agent profile the target project before creating maps.
3. Install only the maps/rules that the profile and task justify.
4. Keep the target project's existing security and release instructions intact.

For manual use, SKILL.md is the canonical workflow.

## Optional tooling
- scripts/profile-project.sh detects project size and common domains.
- scripts/check-maps.py checks entry-point size and local Markdown links.
- references/verification.md explains no-loss/link/truth checks.
- references/templates.md contains lean templates instead of eager project scaffolding.

## What this does not do
It does not lower model/provider prices, quotas, or context limits. It reduces unnecessary context and rediscovery work.