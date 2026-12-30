#!/usr/bin/env bash
set -euo pipefail

# Backup uploads data (compose volume by default).
# Env overrides:
#   COMPOSE_PROJECT   (default: vteam)
#   VOLUME_NAME       (default: ${COMPOSE_PROJECT}_uploads_data)
#   SOURCE_DIR        (if set, backup this local dir instead of docker volume)
#   OUTPUT_DIR        (default: ./backups/uploads)

COMPOSE_PROJECT="${COMPOSE_PROJECT:-vteam}"
VOLUME_NAME="${VOLUME_NAME:-${COMPOSE_PROJECT}_uploads_data}"
SOURCE_DIR="${SOURCE_DIR:-}"
OUTPUT_DIR="${OUTPUT_DIR:-./backups/uploads}"

timestamp="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUTPUT_DIR"
OUTPUT_DIR_ABS="$(cd "$OUTPUT_DIR" && pwd)"

outfile="$OUTPUT_DIR_ABS/vteam-uploads-$timestamp.tar.gz"
checksum_file="$outfile.sha256"

if [ -n "$SOURCE_DIR" ]; then
  if [ ! -d "$SOURCE_DIR" ]; then
    echo "[backup-uploads] SOURCE_DIR not found: $SOURCE_DIR" >&2
    exit 1
  fi
  echo "[backup-uploads] source=dir:$SOURCE_DIR -> $outfile" >&2
  tar -C "$SOURCE_DIR" -czf "$outfile" .
else
  echo "[backup-uploads] source=volume:$VOLUME_NAME -> $outfile" >&2
  docker run --rm \
    -v "$VOLUME_NAME:/data:ro" \
    -v "$OUTPUT_DIR_ABS:/out" \
    alpine:3.20 \
    sh -c "tar -C /data -czf /out/$(basename "$outfile") ."
fi

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$outfile" > "$checksum_file"
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$outfile" > "$checksum_file"
else
  echo "[backup-uploads] WARN: no sha256sum/shasum found, skipping checksum" >&2
  checksum_file=""
fi

echo "[backup-uploads] backup complete: $outfile" >&2
if [ -n "$checksum_file" ]; then
  echo "[backup-uploads] checksum: $checksum_file" >&2
fi
echo "[backup-uploads] restore hint:" >&2
echo "  CONFIRM_RESTORE=YES ./scripts/restore-uploads.sh $outfile" >&2
