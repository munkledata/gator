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

CONFIG_DB="$HOME/Library/Application Support/gator-server/config.db"
RCS_FAILS_FILE="/tmp/gator-watchdog.rcs-fails"
RCS_MAX_FAILS=3

log() { echo "[$(/bin/date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG"; }

# --- RCS bridge liveness -------------------------------------------------------------
#
# WHY THIS EXISTS: on 2026-07-23 the `gator-rcs` sidecar died and stayed dead for four days.
# Nothing noticed. This watchdog was already running every 30s, but it only knew about the
# Gator process and /api/v1/ping — both of which stayed perfectly healthy the entire time,
# because a dead RCS bridge is SILENT (iMessage keeps flowing; only RCS threads stop).
# Detection latency was four days; with this it is ~90 seconds.
#
# The probe is deliberately dumb: is RCS switched on, and is there a gator-rcs process? The
# rich /api/v1/rcs/status route is adminOnly (needs the local-auth token, which is exactly the
# fragile thing the refresh script already struggles with), whereas process presence is the
# same observation the supervisor itself makes and needs no credentials.
#
# We DETECT and NOTIFY — we do not restart. bbd now retries the sidecar forever on its own
# ladder, and bouncing the whole app would not fix the usual root cause (expired Google
# credentials) while disrupting iMessage, which is fine.
#
# NEVER echo the config blob: it contains the server password in plaintext. The grep below
# extracts only the boolean.
# Whitespace-tolerant on purpose: the blob is written by JSON.stringify today (no spaces), but a
# serializer change to a pretty-printed form would otherwise silently disable this whole check —
# and a monitor that fails OPEN is worse than no monitor, because it looks like it is working.
rcs_enabled() {
    [ -f "$CONFIG_DB" ] || return 1
    /usr/bin/sqlite3 -readonly "$CONFIG_DB" 'select value from config where key="config";' 2>/dev/null \
        | /usr/bin/grep -Eq '"rcsEnabled"[[:space:]]*:[[:space:]]*true'
}

check_rcs() {
    if ! rcs_enabled; then
        /bin/rm -f "$RCS_FAILS_FILE"
        return 0
    fi
    if /usr/bin/pgrep -f "gator-rcs" >/dev/null 2>&1; then
        # Recovered after having complained — say so, so the log shows the outage closing.
        if [ -f "$RCS_FAILS_FILE" ] && [ "$(/bin/cat "$RCS_FAILS_FILE" 2>/dev/null || echo 0)" -ge "$RCS_MAX_FAILS" ]; then
            log "RCS sidecar is back up"
        fi
        /bin/rm -f "$RCS_FAILS_FILE"
        return 0
    fi

    rcs_fails=$(( $(/bin/cat "$RCS_FAILS_FILE" 2>/dev/null || echo 0) + 1 ))
    echo "$rcs_fails" > "$RCS_FAILS_FILE"
    [ "$rcs_fails" -lt "$RCS_MAX_FAILS" ] && return 0
    # Log EVERY tick past the threshold (the log is the durable record of how long it lasted),
    # but only raise the desktop notification once, on the crossing.
    log "RCS enabled but the gator-rcs sidecar is not running ($rcs_fails consecutive checks)"
    if [ "$rcs_fails" -eq "$RCS_MAX_FAILS" ]; then
        /usr/bin/osascript -e 'display notification "The Google Messages bridge is not running. RCS messages are not being received." with title "Gator: RCS bridge down"' >/dev/null 2>&1
    fi
    return 0
}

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
    check_rcs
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
# THE SIDECAR IS A GRANDCHILD AND SURVIVES THE PKILL ABOVE. The patterns above match
# "$APP/Contents/MacOS/Gator"; the RCS sidecar's argv is
# "$APP/Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs", which does
# NOT match — so a restart leaves it running, still holding loopback port 8099. The freshly
# started daemon then spawns its own sidecar, which dies instantly on
# `log.Fatal("Failed to bind loopback listener")`, and keeps dying until the orphan is reaped.
#
# This is the leading (unproven — the logs did not survive) candidate for how the 2026-07-23
# outage STARTED: this very script was rewritten at 12:07 that day and first killed Gator at
# 12:09:41, with the first RCS failure two minutes later at 12:11:39. At that moment both
# Google credentials were still healthy (cookies ~13 min old, the Tachyon token 8.5h from
# expiry), so a credential problem cannot explain the onset — but a port collision can, and it
# needs no credentials at all. Reap the orphan so a relaunch can bind.
/usr/bin/pkill -TERM -f "daemons/gator-rcs" 2>/dev/null
/bin/sleep 1
/usr/bin/pkill -KILL -f "daemons/gator-rcs" 2>/dev/null
/usr/sbin/lsof -ti TCP:8099 -sTCP:LISTEN 2>/dev/null | /usr/bin/xargs /bin/kill -9 2>/dev/null

# A SIGKILLed shell can orphan a hung/stopped daemon helper still holding the port, which
# would make every relaunch fail to bind — clear any lingering listener before reopening.
/usr/sbin/lsof -ti TCP:1235 -sTCP:LISTEN 2>/dev/null | /usr/bin/xargs /bin/kill -9 2>/dev/null
/usr/bin/open "$APP"
