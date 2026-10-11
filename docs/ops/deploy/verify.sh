#!/bin/bash
# Usage: bash verify.sh <UTC time printed by swap.sh>
# Runs ON the production Mac after swap.sh, as described in docs/PROD_OPS.md section 0. Read-only:
# waits for Gator to listen, then reports processes, listeners, the local ping, and the log lines
# written since the given UTC time.
set -u
SINCE="${1:?pass the UTC start time printed by swap.sh, e.g. 2026-10-11T03:00:00Z}"

for i in $(seq 1 120); do
    lsof -nP -iTCP:1235 -sTCP:LISTEN >/dev/null 2>&1 && break
    sleep 1
done
echo "port 1235 listening after ${i} s: $(lsof -nP -iTCP:1235 -sTCP:LISTEN 2>/dev/null | tail -n +2 | wc -l | tr -d ' ') listener(s)"
sleep 10

echo "== processes (PID PPID COMMAND)"
ps -axww -o pid=,ppid=,comm= | grep -E 'Gator.app/Contents/MacOS/Gator$|Gator Helper$|gator-rcs$|Messages.app/Contents/MacOS/Messages$|caffeinate' | grep -v grep
echo "== caffeinate arguments"
ps -axww -o pid=,ppid=,args= | grep '/usr/bin/caffeinate' | grep -v grep || echo "  none"
echo "== loopback listeners"
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR > 1 && /127\.0\.0\.1/ {print "  " $1, $2, $9}'
echo "== local ping: HTTP $(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1:1235/api/v1/ping)"
DAEMON="$(lsof -nP -iTCP:1235 -sTCP:LISTEN -t 2>/dev/null | head -1)"
echo "== daemon PID $DAEMON open handles on Messages chat.db: $(lsof -p "$DAEMON" -Fn 2>/dev/null | grep -c 'Library/Messages/chat.db')"
echo "== startup-error.log bytes: $(stat -f %z "$HOME/Library/Logs/Gator/startup-error.log" 2>/dev/null)"
echo "== bbd.log lines since $SINCE (first 60, each cut to 200 chars)"
# A line that starts with a timestamp decides whether it and its follow-on lines are shown.
awk -v since="${SINCE:0:19}" '/^20[0-9][0-9]-/ { show = (substr($0, 1, 19) >= since) } show' \
    "$HOME/Library/Logs/Gator/bbd.log" | cut -c1-200 | head -60
