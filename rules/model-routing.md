# Model Routing

When multiple coding models are available, route by task complexity.

Cheap:
- file discovery
- symbol search
- formatting/mechanical changes
- simple renames
- straightforward documentation

Medium:
- normal feature implementation
- ordinary bug fixes
- moderate refactors

Strong:
- architecture decisions
- authentication/authorization
- security-sensitive changes
- database schema/RLS/migrations
- complex debugging
- cross-cutting refactors

Escalate when uncertainty or risk increases.
