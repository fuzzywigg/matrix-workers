#!/usr/bin/env bash
# Apply numbered D1 migrations 002–019 after migrations/schema.sql.
#
# Usage:
#   bash scripts/apply-numbered-migrations.sh --remote [database-name]
#   bash scripts/apply-numbered-migrations.sh --local [database-name]
#
# Fresh databases skip leftover migrations/017_room_memberships_unique.sql
# and apply 018, then 019. Existing databases that already have
# account_data.version (from leftover 017 or from 018) skip 018 so the
# ADD COLUMN does not fail, then apply 019.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

MODE="--remote"
DB_NAME="matrix-db"

usage() {
  echo "Usage: bash scripts/apply-numbered-migrations.sh [--remote|--local] [database-name]" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --remote)
      MODE="--remote"
      shift
      ;;
    --local)
      MODE="--local"
      shift
      ;;
    -h|--help)
      usage
      ;;
    --*)
      echo "Unknown option: $1" >&2
      usage
      ;;
    *)
      DB_NAME="$1"
      shift
      ;;
  esac
done

account_data_has_version() {
  local json
  if ! json="$(npx wrangler d1 execute "$DB_NAME" "$MODE" --json --command \
    "SELECT name FROM pragma_table_info('account_data') WHERE name = 'version';")"; then
    return 1
  fi
  node -e '
    const parsed = JSON.parse(process.argv[1]);
    const rows = Array.isArray(parsed) ? (parsed[0]?.results ?? []) : (parsed?.results ?? []);
    process.exit(rows.length > 0 ? 0 : 1);
  ' "$json"
}

while IFS= read -r f; do
  if [[ "$f" == "migrations/018_room_memberships_unique.sql" ]] && account_data_has_version; then
    echo "Skipping $f (account_data.version already exists)"
    continue
  fi
  echo "Applying $f"
  npx wrangler d1 execute "$DB_NAME" "$MODE" --file="$f"
done < <(bash "$ROOT/scripts/list-numbered-migrations.sh")

echo "Numbered migrations applied through 019."
