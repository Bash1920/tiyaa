#!/bin/bash
# Stop Tiyaa's backend (3000) and web UI (5055). Only stops what listens on those ports.
for p in 3000 5055; do
  pid=$(lsof -ti "tcp:$p" -sTCP:LISTEN | head -1)
  if [ -n "$pid" ]; then kill "$pid" && echo "stopped port $p (pid $pid)"; else echo "port $p: not running"; fi
done
