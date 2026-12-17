#!/usr/bin/env bash
# Run from a checked-out release after draining jobs and backing up the database.
set -euo pipefail
cd "$(dirname "$0")/.."
export AGAT_STATE_STORE_DRIVER=postgresql
compose=(docker compose --profile ha)

# An existing SQLite installation needs a separate offline migration. Do not
# replace its coordinator with a fresh, empty PostgreSQL service by accident.
ids="$("${compose[@]}" ps --all --quiet coordinator)"
for id in $ids; do
  driver="$(docker inspect --format '{{range .Config.Env}}{{if eq . "AGAT_STATE_STORE_DRIVER=postgresql"}}postgresql{{end}}{{end}}' "$id")"
  if [[ "$driver" != postgresql ]]; then
    echo "Текущий координатор не использует PostgreSQL. Сначала перенесите данные по docs/sqlite-postgresql-migration.md." >&2
    exit 1
  fi
done

# Validate the exact local builds before stopping a running coordinator.
"${compose[@]}" build postgres-migrate coordinator
check=(node apps/coordinator/dist/compose-admission.js)
"${compose[@]}" run -T --rm --no-deps coordinator "${check[@]}" prepare
"${compose[@]}" run -T --rm --no-deps postgres-migrate "${check[@]}" prepare-migration
if [[ -n "$ids" ]]; then "${compose[@]}" stop coordinator; fi
"${compose[@]}" up -d --wait --wait-timeout 150 postgres
"${compose[@]}" run -T --rm --no-deps postgres-role-bootstrap
report="$("${compose[@]}" run -T --rm --no-deps postgres-migrate)"
printf '%s\n' "$report" | "${compose[@]}" run -T --rm --no-deps coordinator "${check[@]}" receipt
stop_unverified_coordinator() {
  local status=$?
  if ! "${compose[@]}" stop coordinator; then
    echo "Не удалось остановить непроверенный координатор. Проверьте состояние Compose вручную." >&2
  fi
  exit "$status"
}
trap stop_unverified_coordinator EXIT
"${compose[@]}" up -d --no-build --wait --wait-timeout 150 coordinator
printf '%s\n' "$report" | "${compose[@]}" exec -T coordinator "${check[@]}" health
trap - EXIT
