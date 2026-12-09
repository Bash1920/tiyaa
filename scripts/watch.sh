#!/bin/bash
# Keep Tiyaa running: every minute, start whichever server is not listening.
# Used by the login item (scripts/autostart.sh); can also be run by hand and left open.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
while true; do
  if ! lsof -ti tcp:3000 -sTCP:LISTEN >/dev/null 2>&1 || ! lsof -ti tcp:5055 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "$(date '+%Y-%m-%d %H:%M:%S') a server was down; starting" >> "$ROOT/logs/watch.log"
    "$ROOT/start.sh" >> "$ROOT/logs/watch.log" 2>&1
  fi
  sleep 60
done
