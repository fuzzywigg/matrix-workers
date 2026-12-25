#!/usr/bin/env bash
# Print the numbered D1 migration files that should be applied.
#
# Usage:
#   bash scripts/plan-numbered-migrations.sh
#   bash scripts/plan-numbered-migrations.sh --version-exists
#   bash scripts/plan-numbered-migrations.sh --from migrations/019_admin_audit_log.sql
#
# Fresh databases use the documented list (leftover 017 omitted).
# Existing databases that already have account_data.version must not
# replay earlier ADD COLUMN migrations such as 007; they only need 019.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VERSION_EXISTS=0
FROM_FILE=""

usage() {
  echo "Usage: bash scripts/plan-numbered-migrations.sh [--version-exists] [--from <migration-file>]" >&2
  exit 1
}

normalize_migration() {
  local value="$1"
  value="${value#./}"
  if [[ "$value" != migrations/* ]]; then
    value="migrations/${value}"
  fi
  printf '%s\n' "$value"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version-exists)
      VERSION_EXISTS=1
      shift
      ;;
    --from)
      if [[ $# -lt 2 ]]; then
        usage
      fi
      FROM_FILE="$(normalize_migration "$2")"
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      ;;
  esac
done

mapfile -t FILES < <(bash "$ROOT/scripts/list-numbered-migrations.sh")

if [[ -n "$FROM_FILE" ]]; then
  found=0
  for f in "${FILES[@]}"; do
    if [[ "$f" == "$FROM_FILE" ]]; then
      found=1
    fi
    if [[ "$found" -eq 1 ]]; then
      printf '%s\n' "$f"
    fi
  done
  if [[ "$found" -eq 0 ]]; then
    echo "Unknown --from migration: $FROM_FILE" >&2
    exit 1
  fi
  exit 0
fi

if [[ "$VERSION_EXISTS" -eq 1 ]]; then
  printf '%s\n' "migrations/019_admin_audit_log.sql"
  exit 0
fi

printf '%s\n' "${FILES[@]}"
