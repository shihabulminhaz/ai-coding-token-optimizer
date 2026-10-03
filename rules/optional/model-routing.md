# Optional: Model Routing

Use only when the host explicitly supports model switching.

- Cheap: low-risk discovery/mechanical work that is easy to verify.
- Medium: ordinary feature/bug work.
- Strong: architecture, auth, security, DB/RLS/migrations, cross-package refactors, or high-uncertainty debugging.

Never route high-risk work to a cheap model merely to save tokens. Escalate when uncertainty, blast radius, or map staleness increases.
