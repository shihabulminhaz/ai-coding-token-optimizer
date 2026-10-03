# Safety Boundaries

The optimizer only manages navigation/context documentation.

It must not:
- expose secrets or environment values;
- copy private source contents into maps or reports;
- modify application behavior merely for optimization;
- install dependencies without the project task requiring them;
- commit, push, deploy, or delete unrelated work automatically.

Review mapping changes before keeping them.
