#!/bin/bash
# Gator watchdog — relaunches Gator if the process is dead OR the daemon is unresponsive.
# Loaded by ~/Library/LaunchAgents/com.gator.watchdog.plist (StartInterval 30s).
#
# Health probe: GET /api/v1/ping on the daemon's local port (1235 is THIS host's configured
# socketPort; the code default is 1234). The ping route is unauthenticated. A dead process
# restarts immediately (original behavior); a running-but-unresponsive daemon restarts after
# MAX_FAILS consecutive probe failures (~90s at 30s intervals) so a momentary stall under
# load doesn't cause flapping. The failure counter lives in /tmp so a reboot resets it.
APP="/Applications/Gator.app"
LOG="$HOME/Library/Logs/gator-watchdog.log"
PING_URL="http://localhost:1235/api/v1/ping"
FAILS_FILE="/tmp/gator-watchdog.fails"
MAX_FAILS=3

log() { echo "[$(/bin/date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG"; }

# Dead process → relaunch immediately (original behavior).
if ! /usr/bin/pgrep -f "$APP/Contents/MacOS/Gator" >/dev/null 2>&1; then
    log "Gator not running — relaunching"
    /bin/rm -f "$FAILS_FILE"
    /usr/bin/open "$APP"
    exit 0
fi

# Process is up → probe the daemon. --max-time keeps a hung daemon from hanging the watchdog.
if /usr/bin/curl -sf --max-time 5 "$PING_URL" >/dev/null 2>&1; then
    /bin/rm -f "$FAILS_FILE"
    exit 0
fi

fails=$(( $(/bin/cat "$FAILS_FILE" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$FAILS_FILE"
log "daemon ping failed ($fails/$MAX_FAILS)"
[ "$fails" -lt "$MAX_FAILS" ] && exit 0

log "daemon unresponsive after $MAX_FAILS consecutive pings — restarting Gator"
/bin/rm -f "$FAILS_FILE"
/usr/bin/pkill -TERM -f "$APP/Contents/MacOS/Gator"
/bin/sleep 5
if /usr/bin/pgrep -f "$APP/Contents/MacOS/Gator" >/dev/null 2>&1; then
    /usr/bin/pkill -KILL -f "$APP/Contents/MacOS/Gator"
    /bin/sleep 2
fi
# A SIGKILLed shell can orphan a hung/stopped daemon helper still holding the port, which
# would make every relaunch fail to bind — clear any lingering listener before reopening.
/usr/sbin/lsof -ti TCP:1235 -sTCP:LISTEN 2>/dev/null | /usr/bin/xargs /bin/kill -9 2>/dev/null
/usr/bin/open "$APP"
