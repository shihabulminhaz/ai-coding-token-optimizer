#!/usr/bin/env bash
set -euo pipefail

files=$(find . -type f \
  -not -path './.git/*' \
  -not -path './node_modules/*' \
  -not -path './dist/*' \
  -not -path './build/*' | wc -l | tr -d ' ')

if [ "$files" -le 200 ]; then size="small"
elif [ "$files" -le 500 ]; then size="medium"
else size="large"
fi

echo "files=$files"
echo "size=$size"
[ -f pnpm-workspace.yaml ] && echo "workspace=pnpm"
[ -f turbo.json ] && echo "monorepo=turbo"
[ -d migrations ] || [ -d supabase/migrations ] && echo "database=migrations"
[ -d .github/workflows ] && echo "operations=github-actions"
[ -f package.json ] && grep -q '"files"' package.json && echo "shipping=package-json-files"
