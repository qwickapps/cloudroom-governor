#!/usr/bin/env bash
# Thin wrapper: build if needed, then run the live validation (see scripts/validate-live.mjs).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f dist/cli/main.js ] || npm run build
exec node scripts/validate-live.mjs "$@"
