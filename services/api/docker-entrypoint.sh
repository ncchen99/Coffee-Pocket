#!/bin/sh
# Start as root just long enough to make the Fly volume (mounted root-owned at
# /app/data, *after* image build, so a Dockerfile chown can't reach it)
# writable by pwuser, then drop privileges for the actual server.
set -eu

APP_USER=pwuser

if [ "$(id -u)" = "0" ]; then
  mkdir -p /app/data
  # Only touch what isn't already owned by the app user (cheap on restarts).
  find /app/data \! -user "$APP_USER" -exec chown "$APP_USER:$APP_USER" {} + 2>/dev/null || true
  export HOME="/home/$APP_USER"
  # setpriv (util-linux) keeps the environment (Fly secrets) intact.
  exec setpriv --reuid="$APP_USER" --regid="$APP_USER" --init-groups -- "$@"
fi

exec "$@"
