#!/usr/bin/env bash
set -euo pipefail

# Restore a MySQL backup (.sql or .sql.gz) into local docker compose db.
# Usage:
#   CONFIRM_RESTORE=YES ./scripts/restore-mysql.sh <backup-file>
# Env overrides:
#   COMPOSE_PROJECT   (default: vteam)
#   DB_SERVICE        (default: db)
#   DB_USER           (default: root)
#   DB_PASSWORD       (default: ${MYSQL_ROOT_PASSWORD:-vteam-root})
#   CONFIRM_RESTORE   must be YES to proceed (safety prompt otherwise)

COMPOSE_PROJECT="${COMPOSE_PROJECT:-vteam}"
DB_SERVICE="${DB_SERVICE:-db}"
DB_USER="${DB_USER:-root}"
DB_PASSWORD="${DB_PASSWORD:-${MYSQL_ROOT_PASSWORD:-vteam-root}}"
CONFIRM_RESTORE="${CONFIRM_RESTORE:-}"

if [ $# -ne 1 ]; then
  echo "Usage: $0 <backup-file.sql|backup-file.sql.gz>" >&2
  exit 2
fi

backup_file="$1"
if [ ! -f "$backup_file" ]; then
  echo "[restore-mysql] backup file not found: $backup_file" >&2
  exit 1
fi

echo "[restore-mysql] WARNING: this overwrites DB data in compose project '$COMPOSE_PROJECT' service '$DB_SERVICE'." >&2
echo "[restore-mysql] backup file: $backup_file" >&2

if [ "$CONFIRM_RESTORE" != "YES" ]; then
  echo "[restore-mysql] set CONFIRM_RESTORE=YES to proceed." >&2
  read -r -p "Type RESTORE to continue: " answer
  if [ "$answer" != "RESTORE" ]; then
    echo "[restore-mysql] aborted." >&2
    exit 1
  fi
fi

echo "[restore-mysql] restoring..." >&2
case "$backup_file" in
  *.sql.gz)
    gunzip -c "$backup_file" | docker compose -p "$COMPOSE_PROJECT" exec -T "$DB_SERVICE" \
      mysql -u"$DB_USER" -p"$DB_PASSWORD"
    ;;
  *.sql)
    docker compose -p "$COMPOSE_PROJECT" exec -T "$DB_SERVICE" \
      mysql -u"$DB_USER" -p"$DB_PASSWORD" < "$backup_file"
    ;;
  *)
    echo "[restore-mysql] unsupported file type (expected .sql or .sql.gz): $backup_file" >&2
    exit 2
    ;;
esac

echo "[restore-mysql] restore complete." >&2
echo "[restore-mysql] next: verify service health / run migrations status as needed." >&2
