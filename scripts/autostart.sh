#!/bin/bash
# Start Tiyaa automatically when you log in to this Mac (a LaunchAgent for your user only),
# and keep it running: scripts/watch.sh checks every minute and restarts a server that stopped.
#   scripts/autostart.sh install     add it
#   scripts/autostart.sh uninstall   remove it
#   scripts/autostart.sh status
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/com.tiyaa.start.plist"
NODE_DIR="$(dirname "$(command -v node)")"
case "$1" in
  install)
    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.tiyaa.start</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$ROOT/scripts/watch.sh</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$NODE_DIR:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$ROOT/logs/autostart.log</string>
  <key>StandardErrorPath</key><string>$ROOT/logs/autostart.log</string>
</dict></plist>
PL
    launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load "$PLIST"
    echo "installed: Tiyaa will start at every login ($PLIST)";;
  uninstall)
    launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null
    rm -f "$PLIST"; echo "removed";;
  *)
    [ -f "$PLIST" ] && echo "installed ($PLIST)" || echo "not installed";;
esac
