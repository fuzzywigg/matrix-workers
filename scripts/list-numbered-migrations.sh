#!/usr/bin/env bash
# Print numbered D1 migration files in the documented apply order (002–019).
#
# migrations/017_room_memberships_unique.sql is omitted: it is a leftover
# duplicate of migrations/018_room_memberships_unique.sql. The 017→018
# renumber copied the file instead of moving it, and both run
# ALTER TABLE account_data ADD COLUMN version, which SQLite cannot repeat.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

shopt -s nullglob
while IFS= read -r f; do
  if [[ "$f" == "migrations/017_room_memberships_unique.sql" ]]; then
    continue
  fi
  printf '%s\n' "$f"
done < <(printf '%s\n' migrations/0*.sql | sort)
