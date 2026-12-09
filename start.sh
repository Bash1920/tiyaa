#!/bin/bash
# Start Tiyaa: the backend (port 3000) and the web UI (port 5055), each in the
# background with its log in logs/. Keeps the Mac from idle-sleeping while the
# web UI runs (it saves option chains and re-tests daily; a closed lid still
# sleeps). Safe to run twice: a server already listening is left alone.
#   ./start.sh          start both
#   ./start.sh status   show what is running
#   ./stop.sh           stop both
cd "$(dirname "$0")" || exit 1
ROOT="$PWD"
mkdir -p logs
# keep logs small: anything over 20 MB is moved to .1 (one old copy kept)
for f in logs/*.log; do
  [ -f "$f" ] && [ "$(stat -f%z "$f")" -gt 20000000 ] && mv -f "$f" "$f.1"
done
up() { lsof -ti "tcp:$1" -sTCP:LISTEN >/dev/null 2>&1; }

if [ "$1" = "status" ]; then
  for p in 3000 5055; do
    if up $p; then echo "port $p: running (pid $(lsof -ti tcp:$p -sTCP:LISTEN | head -1))"; else echo "port $p: not running"; fi
  done
  exit 0
fi

NODE="${NODE:-$(command -v node)}"
if [ -z "$NODE" ]; then echo "node not found; install Node.js or set NODE=/path/to/node"; exit 1; fi

if up 3000; then echo "backend already running on 3000"; else
  (cd "$ROOT/backend" && nohup "$NODE" --env-file-if-exists=.env server.js >> "$ROOT/logs/backend.log" 2>&1 &)
  echo "backend starting on http://localhost:3000 (log: logs/backend.log)"
fi

if up 5055; then echo "web UI already running on 5055"; else
  (cd "$ROOT/webui" && nohup venv/bin/python app.py >> "$ROOT/logs/webui.log" 2>&1 &)
  echo "web UI starting on http://localhost:5055 (log: logs/webui.log)"
fi

sleep 3
pid=$(lsof -ti tcp:5055 -sTCP:LISTEN | head -1)
if [ -n "$pid" ] && ! pgrep -f "caffeinate -i -w $pid" >/dev/null; then
  nohup caffeinate -i -w "$pid" >/dev/null 2>&1 &
  echo "keeping the Mac awake while the web UI runs (closing the lid still sleeps it)"
fi
"$0" status
