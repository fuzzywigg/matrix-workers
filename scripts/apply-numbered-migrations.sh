#!/usr/bin/env bash
# Apply numbered D1 migrations 002–019 after migrations/schema.sql.
#
# Usage:
#   bash scripts/apply-numbered-migrations.sh --remote [database-name]
#   bash scripts/apply-numbered-migrations.sh --local [database-name]
#   bash scripts/apply-numbered-migrations.sh --remote --from migrations/019_admin_audit_log.sql [database-name]
#
# Fresh databases skip leftover migrations/017_room_memberships_unique.sql
# and apply 018, then 019. Existing databases that already have
# account_data.version (from leftover 017 or from 018) skip replaying
# earlier ADD COLUMN migrations and apply 019 only.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

MODE="--remote"
DB_NAME="matrix-db"
FROM_FILE=""

usage() {
  echo "Usage: bash scripts/apply-numbered-migrations.sh [--remote|--local] [--from <migration-file>] [database-name]" >&2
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
    --from)
      if [[ $# -lt 2 ]]; then
        usage
      fi
      FROM_FILE="$2"
      shift 2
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

d1_query_has_rows() {
  local sql="$1"
  local json
  if ! json="$(npx wrangler d1 execute "$DB_NAME" "$MODE" --json --command "$sql")"; then
    return 1
  fi
  node -e '
    const parsed = JSON.parse(process.argv[1]);
    const rows = Array.isArray(parsed) ? (parsed[0]?.results ?? []) : (parsed?.results ?? []);
    process.exit(rows.length > 0 ? 0 : 1);
  ' "$json"
}

account_data_has_version() {
  d1_query_has_rows "SELECT name FROM pragma_table_info('account_data') WHERE name = 'version';"
}

PLAN_ARGS=()
if [[ -n "$FROM_FILE" ]]; then
  PLAN_ARGS+=(--from "$FROM_FILE")
elif account_data_has_version; then
  echo "account_data.version already exists; applying remaining migrations through 019"
  PLAN_ARGS+=(--version-exists)
fi

while IFS= read -r f; do
  if [[ "$f" == "migrations/018_room_memberships_unique.sql" ]] && account_data_has_version; then
    echo "Skipping $f (account_data.version already exists)"
    continue
  fi
  echo "Applying $f"
  npx wrangler d1 execute "$DB_NAME" "$MODE" --file="$f"
done < <(bash "$ROOT/scripts/plan-numbered-migrations.sh" "${PLAN_ARGS[@]}")

echo "Numbered migrations applied through 019."
