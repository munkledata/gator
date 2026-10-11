#!/bin/bash
# Usage: bash stop.sh <Gator main PID>
# Runs ON the production Mac, as described in docs/PROD_OPS.md section 0. Quits the running Gator
# gracefully (SIGTERM = the app's own quit path) and waits for every process from its bundle to
# exit. Prints only process names, PIDs and counts.
set -u
EXPECTED_PID="${1:?pass the Gator main PID seen in the read-only check}"
MAIN_EXE=/Applications/Gator.app/Contents/MacOS/Gator

actual="$(ps -p "$EXPECTED_PID" -o comm= 2>/dev/null)"
if [ "$actual" != "$MAIN_EXE" ]; then
    echo "refusing: PID $EXPECTED_PID is '$actual', not the Gator main process"
    exit 1
fi

echo "stopping Gator main PID $EXPECTED_PID at $(date -u +%FT%TZ)"
kill -TERM "$EXPECTED_PID"

for i in $(seq 1 90); do
    left="$(ps -axww -o pid=,comm= | grep -F '/Applications/Gator.app/' | grep -v grep)"
    [ -z "$left" ] && break
    sleep 1
done

if [ -n "$left" ]; then
    echo "STILL RUNNING after 90 s:"
    echo "$left"
    exit 2
fi
echo "all Gator processes exited after ${i} s"
echo "port 1235 listeners: $(lsof -nP -iTCP:1235 -sTCP:LISTEN 2>/dev/null | tail -n +2 | wc -l | tr -d ' ')"
echo "port 8099 listeners: $(lsof -nP -iTCP:8099 -sTCP:LISTEN 2>/dev/null | tail -n +2 | wc -l | tr -d ' ')"
echo "Messages processes: $(pgrep -x Messages | wc -l | tr -d ' ')"
echo "caffeinate processes (PID PPID ARGS):"
ps -axww -o pid=,ppid=,args= | grep '/usr/bin/caffeinate' | grep -v grep || echo "  none"
