#!/usr/bin/env bash
# scripts/check-pii.sh
# Delegates the PII gate to the TypeScript-aware scanner in check-pii.mjs so
# comments, regexes, templates, and multiline calls cannot hide interpolation.
#
# Run via: npm run lint:pii   (or: bash scripts/check-pii.sh [root])
# Root defaults to src/. Exits 0 when clean, 1 on a hit, 2 on a bad root.

set -euo pipefail

ROOT="${1:-src}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

exec node "$SCRIPT_DIR/check-pii.mjs" "$ROOT"
