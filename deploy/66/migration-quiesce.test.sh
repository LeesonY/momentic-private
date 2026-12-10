#!/usr/bin/env bash
# Regression guard for the migration quiesce ordering. Purely local; no host,
# Docker daemon, database, or running stack is touched.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
REMOTE="$ROOT/deploy/66/remote.sh"

line_of() {
  local pattern=$1 line
  line=$(grep -nF "$pattern" "$REMOTE" | head -n 1 | cut -d: -f1 || true)
  [ -n "$line" ] || {
    echo "missing remote.sh invariant: $pattern" >&2
    exit 1
  }
  printf '%s\n' "$line"
}

active_line=$(line_of 'active=$(psql_')
force_line=$(line_of 'if [ "$FORCE" = 1 ]; then')
backup_line=$(line_of 'pg_dump -U localqa -Fc localqa')
stop_line=$(line_of './dc.sh stop orchestrator worker')
migrate_line=$(line_of './dc.sh run -T --rm --no-deps --entrypoint node api /app/deploy/scripts/migrate.mjs')
start_line=$(grep -nF './dc.sh up -d --no-deps "${DEPLOY_SERVICES[@]}"' "$REMOTE" | tail -n 1 | cut -d: -f1)
rollback_start_line=$(grep -nF './dc.sh up -d --no-deps "${DEPLOY_SERVICES[@]}" || true' "$REMOTE" | head -n 1 | cut -d: -f1)

[ "$active_line" -lt "$force_line" ] || { echo 'active-job guard must precede force handling' >&2; exit 1; }
[ "$force_line" -lt "$backup_line" ] || { echo 'active-job/force check must precede backup' >&2; exit 1; }
[ "$backup_line" -lt "$stop_line" ] || { echo 'backup should finish before quiescing services' >&2; exit 1; }
[ "$stop_line" -lt "$migrate_line" ] || { echo 'old orchestrator/worker must stop before migration' >&2; exit 1; }
[ "$migrate_line" -lt "$start_line" ] || { echo 'orchestrator/worker must restart only after migration' >&2; exit 1; }
[ -n "$rollback_start_line" ] || { echo 'rollback must restart services stopped for migration' >&2; exit 1; }
[ "$rollback_start_line" -lt "$stop_line" ] || { echo 'rollback up must remain inside rollback function before migration stop' >&2; exit 1; }

echo 'PASS: force/active check, backup, quiesce, migrate, restart, rollback ordering'
