#!/usr/bin/env bash
set -euo pipefail

# Restore uploads backup (.tar.gz) into docker volume (default) or target dir.
# Usage:
#   CONFIRM_RESTORE=YES ./scripts/restore-uploads.sh <backup-file.tar.gz>
# Env overrides:
#   COMPOSE_PROJECT   (default: vteam)
#   VOLUME_NAME       (default: ${COMPOSE_PROJECT}_uploads_data)
#   TARGET_DIR        (if set, restore into this local dir instead of docker volume)
#   CONFIRM_RESTORE   must be YES to proceed

COMPOSE_PROJECT="${COMPOSE_PROJECT:-vteam}"
VOLUME_NAME="${VOLUME_NAME:-${COMPOSE_PROJECT}_uploads_data}"
TARGET_DIR="${TARGET_DIR:-}"
CONFIRM_RESTORE="${CONFIRM_RESTORE:-}"

if [ $# -ne 1 ]; then
  echo "Usage: $0 <backup-file.tar.gz>" >&2
  exit 2
fi

backup_file="$1"
if [ ! -f "$backup_file" ]; then
  echo "[restore-uploads] backup file not found: $backup_file" >&2
  exit 1
fi

case "$backup_file" in
  *.tar.gz|*.tgz) ;;
  *)
    echo "[restore-uploads] unsupported file type (expected .tar.gz/.tgz): $backup_file" >&2
    exit 2
    ;;
esac

if [ -n "$TARGET_DIR" ]; then
  target_desc="dir:$TARGET_DIR"
else
  target_desc="volume:$VOLUME_NAME"
fi

echo "[restore-uploads] WARNING: this overwrites uploads data in $target_desc." >&2
echo "[restore-uploads] backup file: $backup_file" >&2

if [ "$CONFIRM_RESTORE" != "YES" ]; then
  echo "[restore-uploads] CONFIRM_RESTORE=YES is required." >&2
  exit 1
fi

backup_abs="$(cd "$(dirname "$backup_file")" && pwd)/$(basename "$backup_file")"
backup_name="$(basename "$backup_abs")"

if [ -n "$TARGET_DIR" ]; then
  mkdir -p "$TARGET_DIR"
  echo "[restore-uploads] restoring to $TARGET_DIR ..." >&2
  # Clear existing contents then extract (keeps the directory itself).
  find "$TARGET_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  tar -C "$TARGET_DIR" -xzf "$backup_abs"
else
  echo "[restore-uploads] restoring to docker volume $VOLUME_NAME ..." >&2
  docker run --rm \
    -v "$VOLUME_NAME:/target" \
    -v "$(dirname "$backup_abs"):/backup:ro" \
    alpine:3.20 \
    sh -c "find /target -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -C /target -xzf /backup/$backup_name"
fi

echo "[restore-uploads] restore complete." >&2
