#!/bin/sh
set -e

# Compose starts this script as root so it can pick a user that can write to the
# bind mounts. The application itself never runs as root.
if [ "$(id -u)" = "0" ]; then
  uid=1000
  gid=1000
  # Both services mount /app/logs, so checking it first gives them the same user.
  for dir in /app/logs /app/data; do
    if [ -d "$dir" ] && [ "$(stat -c %u "$dir")" != "0" ]; then
      uid=$(stat -c %u "$dir")
      gid=$(stat -c %g "$dir")
      break
    fi
  done

  # Docker creates missing host directories as root. Some hosts ignore chown on bind mounts.
  for dir in /app/logs /app/data; do
    if [ "$(stat -c %u "$dir")" = "0" ]; then
      chown "$uid:$gid" "$dir" 2>/dev/null || true
    fi
  done

  if [ "$uid" != "1000" ]; then
    # The npm scripts rebuild dist/ at runtime.
    chown "$uid:$gid" /app
    chown -R "$uid:$gid" /app/dist
    export HOME=/tmp
  fi

  exec setpriv --reuid="$uid" --regid="$gid" --clear-groups sh "$0" "$@"
fi

case "${1:-}" in
  npm | node | sh) exec "$@" ;;
  *) exec node dist/cli.js "$@" ;;
esac
