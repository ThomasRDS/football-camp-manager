#!/bin/sh
set -eu

mkdir -p "$CAMPS_DATA_DIR"
chown -R node:node "$CAMPS_DATA_DIR"
exec su -s /bin/sh node -c 'exec node /app/dist/server.js'
