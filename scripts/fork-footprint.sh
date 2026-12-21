#!/usr/bin/env bash
# Fork footprint: how many lines this branch changes in files that already exist
# on origin/main — the surface that conflicts on an upstream merge. New files
# (which never conflict), tests, and the lockfile are excluded.
#
# Prints per-file add/del and a total, then exits non-zero if the total added
# lines exceed the budget (default 60, override with FORK_FOOTPRINT_MAX).
#
# Usage: scripts/fork-footprint.sh [base-ref]   (base-ref default: origin/main)
set -euo pipefail

BASE="${1:-origin/main}"
MAX="${FORK_FOOTPRINT_MAX:-60}"

if ! git rev-parse --verify --quiet "$BASE" >/dev/null; then
  echo "fork-footprint: base ref '$BASE' not found" >&2
  exit 2
fi

total_add=0
total_del=0
printf '%8s %8s  %s\n' "added" "deleted" "file"

# `git diff --numstat BASE...HEAD` = changes on HEAD since it diverged from BASE.
while IFS=$'\t' read -r add del file; do
  # Binary files show "-" for add/del; skip them (no line surface).
  [ "$add" = "-" ] && continue
  # Only files that EXIST on the base ref can conflict on merge.
  git cat-file -e "$BASE:$file" 2>/dev/null || continue
  # Exclude tests and the lockfile: tests don't conflict meaningfully, the lock
  # is resolved by `pnpm install`.
  case "$file" in
    *.test.*|*.spec.*|*/pnpm-lock.yaml|pnpm-lock.yaml) continue ;;
  esac
  printf '%8s %8s  %s\n' "$add" "$del" "$file"
  total_add=$((total_add + add))
  total_del=$((total_del + del))
done < <(git diff --numstat "$BASE...HEAD")

printf '%8s %8s  %s\n' "$total_add" "$total_del" "TOTAL"

if [ "$total_add" -gt "$MAX" ]; then
  echo "fork-footprint: $total_add added lines in upstream files exceeds budget $MAX" >&2
  exit 1
fi
echo "fork-footprint: $total_add added lines within budget $MAX"
