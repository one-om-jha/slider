#!/bin/sh
# Slider container entrypoint.
# Unraid's built-in Tailscale hook starts the container as root so tailscaled can initialize.
# We create data directories, fix ownership (skipping .tailscale_state owned by root),
# and drop to uid 99 / gid 100 (Unraid nobody:users) before launching Node.
set -eu

DATA="${SLIDER_DATA_DIR:-/data}"
PORT="${SLIDER_PORT:-8080}"
export SLIDER_DATA_DIR="$DATA" SLIDER_PORT="$PORT"

if [ "$(id -u)" = 0 ] && [ -z "${SLIDER_DROPPED:-}" ]; then
  mkdir -p "$DATA/saves" "$DATA/rom-cache" "$DATA/secrets"
  find "$DATA" -xdev -path "$DATA/.tailscale_state" -prune -o ! -user 99 -exec chown 99:100 {} +
  SLIDER_DROPPED=1 exec setpriv --reuid=99 --regid=100 --init-groups "$0" "$@"
fi

umask 027
mkdir -p "$DATA/saves" "$DATA/rom-cache" "$DATA/secrets"
exec node --env-file-if-exists="$DATA/.env" /app/server/server.mjs
