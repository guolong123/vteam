#!/usr/bin/env bash
set -euo pipefail

# Backup MySQL from local docker compose (compose-first, minimal).
# Env overrides:
#   COMPOSE_PROJECT   (default: vteam)
#   DB_SERVICE        (default: db)
#   DB_NAME           (default: vteam)
#   DB_USER           (default: root)
#   DB_PASSWORD       (default: ${MYSQL_ROOT_PASSWORD:-vteam-root})
#   OUTPUT_DIR        (default: ./backups/mysql)

COMPOSE_PROJECT="${COMPOSE_PROJECT:-vteam}"
DB_SERVICE="${DB_SERVICE:-db}"
DB_NAME="${DB_NAME:-vteam}"
DB_USER="${DB_USER:-root}"
DB_PASSWORD="${DB_PASSWORD:-${MYSQL_ROOT_PASSWORD:-vteam-root}}"
OUTPUT_DIR="${OUTPUT_DIR:-./backups/mysql}"

timestamp="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUTPUT_DIR"

outfile="$OUTPUT_DIR/vteam-mysql-$timestamp.sql.gz"
checksum_file="$outfile.sha256"

echo "[backup-mysql] project=$COMPOSE_PROJECT service=$DB_SERVICE db=$DB_NAME -> $outfile" >&2
docker compose -p "$COMPOSE_PROJECT" exec -T "$DB_SERVICE" \
  mysqldump -u"$DB_USER" -p"$DB_PASSWORD" \
  --single-transaction --routines --triggers --databases "$DB_NAME" \
  | gzip -c > "$outfile"

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$outfile" > "$checksum_file"
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$outfile" > "$checksum_file"
else
  echo "[backup-mysql] WARN: no sha256sum/shasum found, skipping checksum" >&2
  checksum_file=""
fi

echo "[backup-mysql] backup complete: $outfile" >&2
if [ -n "$checksum_file" ]; then
  echo "[backup-mysql] checksum: $checksum_file" >&2
fi
echo "[backup-mysql] restore hint:" >&2
echo "  CONFIRM_RESTORE=YES ./scripts/restore-mysql.sh $outfile" >&2
