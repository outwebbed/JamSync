#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"

if ! command -v node >/dev/null 2>&1 || ! command -v npx >/dev/null 2>&1; then
  echo "Error: Node.js (with npx) is required. Install Node.js 20+ from https://nodejs.org/" >&2
  exit 1
fi

PNPM_SPEC="$(node -p "require('./package.json').packageManager || 'pnpm@10.11.0'")"

if [ ! -d "node_modules" ] && [ "${1:-}" != "install" ]; then
  echo "Dependencies not found. Running: npx -y $PNPM_SPEC install"
  npx -y "$PNPM_SPEC" install
fi

if [ "$#" -eq 0 ]; then
  set -- dev
fi

exec npx -y "$PNPM_SPEC" "$@"
