#!/usr/bin/env python3
"""Small local checker for entry-point budgets and relative Markdown links."""
from pathlib import Path
import re
import sys

root = Path.cwd()
errors = []

for name in ("AGENTS.md", "CLAUDE.md"):
    p = root / name
    if p.exists():
        size = p.stat().st_size
        print(f"{name}: {size} bytes")
        if size > 8192:
            errors.append(f"{name} exceeds 8KB hard ceiling")

for p in root.rglob("*.md"):
    if ".git" in p.parts:
        continue
    text = p.read_text(encoding="utf-8", errors="replace")
    for target in re.findall(r"\[[^]]+\]\(([^)]+)\)", text):
        if target.startswith(("http://", "https://", "#", "mailto:")):
            continue
        target = target.split("#", 1)[0]
        if not target:
            continue
        dest = (p.parent / target).resolve()
        if not dest.exists():
            errors.append(f"broken link: {p}: {target}")

if errors:
    print("\n".join(f"ERROR: {e}" for e in errors))
    sys.exit(1)

print("map checks passed")
