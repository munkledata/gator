#!/bin/bash
# gator-reopen.sh: the production Mac's reopen watchdog (docs/PROD_OPS.md, section 1).
#
# launchd runs this file with /bin/bash at login and then every 30 seconds, as the logged-in user,
# from ~/Library/LaunchAgents/com.gator.reopen.plist. Each run makes one check:
#
#   1. Gator's main process is gone on two checks at least 25 s apart: open /Applications/Gator.app,
#      but only when no other Gator process is left, nothing answers on port 1235, and Gator's data
#      folder exists.
#   2. Gator runs: ping it and note in the log whether it answers. A Gator that runs is never
#      touched, however long it does not answer.
#   3. At most 3 reopens in 24 hours. After that it only writes "needs-a-person". Each reopen is
#      saved before Gator is opened, so a state file that cannot be written means no reopen.
#
# It never signals or stops a process, and the only thing it ever starts is Gator's app, through
# open. It writes fixed words only to its log. These are the rules in docs/OPERATOR_RUNBOOK.md,
# "Liveness and optional watchdog health".
set -u
umask 077

OWNER_UID=501
APP=/Applications/Gator.app
MAIN_EXE=/Applications/Gator.app/Contents/MacOS/Gator
PING_URL=http://127.0.0.1:1235/api/v1/ping
PONG='{"status":200,"message":"Success","data":{"pong":true}}'
DATA_DIR="$HOME/Library/Application Support/gator-server"
STATE_DIR="$HOME/Library/Application Support/gator-reopen"
STATE_FILE="$STATE_DIR/state"
LOG_FILE="$HOME/Library/Logs/gator-reopen.log"

STALE_AFTER=90        # no check for this many seconds (a restart, a login, a pause): count afresh
MISSING_WAIT=25       # seconds between the two checks that must both find Gator gone
MAX_REOPENS=3         # reopens allowed in any 24 hours
REOPEN_WINDOW=86400

# Gator must never start as another user (root above all), so refuse before touching any file.
[ "$(/usr/bin/id -u)" = "$OWNER_UID" ] || exit 2
NOW="$(/bin/date +%s)"

write_log() {
    # Fixed words and counts only: never a URL, a path, a process ID or any command's output.
    printf '%s gator-reopen: %s\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$LOG_FILE"
    /bin/chmod 600 "$LOG_FILE" 2>/dev/null
}

note_state() {
    # $1 names the state and $2 is its log line. The line is written only when the state changes.
    if [ "$1" != "$last_state" ]; then
        write_log "$2"
        last_state="$1"
    fi
}

number() {
    # A saved number is 0, or 1 to 12 digits with no leading zero. Anything else reads as 0, so that
    # bash never reads a value such as 08 as an octal number, which would end the script.
    case "$1" in ''|*[!0-9]*|0?*|?????????????*) echo 0 ;; *) echo "$1" ;; esac
}

load_state() {
    last_check=0 missing_since=0 reopens="" last_state=""
    [ -f "$STATE_FILE" ] || return 0
    while IFS='=' read -r key value; do
        case "$key" in
            last_check) last_check="$(number "$value")" ;;
            missing_since) missing_since="$(number "$value")" ;;
            reopens) reopens="$value" ;;
            last_state) last_state="$value" ;;
        esac
    done < "$STATE_FILE"
}

save_state() {
    # Fails without a message when the state cannot be written, for example on a full disk.
    {
        printf 'last_check=%s\nmissing_since=%s\nreopens=%s\nlast_state=%s\n' \
            "$(/bin/date +%s)" "$missing_since" "$reopens" "$last_state" > "$STATE_FILE.new" &&
            /bin/mv -f "$STATE_FILE.new" "$STATE_FILE"
    } 2>/dev/null
}

read_processes() {
    # Every process with its ID, user ID and program path. An empty or failed list is an error,
    # never "Gator is gone".
    procs="$(/bin/ps -axww -o pid=,uid=,comm=)" && [ -n "$procs" ]
}

main_pids() {
    # Exactly Gator's main program, run by this user: the identity docs/ops/deploy/stop.sh checks.
    printf '%s\n' "$procs" | /usr/bin/awk -v uid="$OWNER_UID" -v exe="$MAIN_EXE" \
        'NF == 3 && $2 == uid && $3 == exe { print $1 }'
}

gator_process_count() {
    # This user's processes that run a program from inside the app: the main process, its helpers
    # and daemon, and gator-rcs. Gator has fully stopped only when this is 0.
    printf '%s\n' "$procs" | /usr/bin/awk -v uid="$OWNER_UID" -v app="$APP/" \
        '$2 == uid { c = $0; sub(/^ *[0-9]+ +[0-9]+ +/, "", c); if (index(c, app) == 1) n++ }
         END { print n + 0 }'
}

probe() {
    # One ping with a 5 s limit, ignoring ~/.curlrc and any proxy. Prints ok, refused (nothing
    # listens), timeout, wrong-answer or no-answer.
    local body status
    body="$(/usr/bin/curl -q --silent --noproxy '*' --max-time 5 "$PING_URL" 2>/dev/null)"
    status=$?
    if [ "$status" -eq 0 ] && [ "$body" = "$PONG" ]; then echo ok
    elif [ "$status" -eq 0 ]; then echo wrong-answer
    elif [ "$status" -eq 7 ]; then echo refused
    elif [ "$status" -eq 28 ]; then echo timeout
    else echo no-answer
    fi
}

reopen_gator() {
    local count answer status
    if [ ! -d "$DATA_DIR" ]; then
        # An erase or a restore has moved Gator's data away; opening Gator would create fresh state.
        note_state no-data "needs-a-person; reason=no-gator-data-folder"
        return
    fi
    set -- $reopens
    count=$#
    if [ "$count" -ge "$MAX_REOPENS" ]; then
        note_state gave-up "needs-a-person; reason=too-many-reopens"
        return
    fi
    if [ "$(gator_process_count)" -ne 0 ]; then
        note_state leftovers "waiting; reason=gator-processes-still-exiting"
        return
    fi
    answer="$(probe)"
    if [ "$answer" != refused ]; then
        # Something still answers on port 1235, so a new Gator could not listen there. A port does
        # not show whose process holds it, so this only waits; it never stops anything.
        note_state port-in-use "waiting; reason=port-in-use; ping=$answer"
        return
    fi
    missing_since=0
    reopens="${reopens:+$reopens }$NOW"
    # Save this reopen before opening Gator: if the state cannot be saved, Gator is not opened, so every
    # reopen counts toward the limit.
    save_state || return
    /usr/bin/open "$APP" >/dev/null 2>&1
    status=$?
    if [ "$status" -eq 0 ]; then
        write_log "reopened; reopens-in-24h=$((count + 1))"
    else
        write_log "reopen-failed; open-exit=$status"
    fi
    last_state=reopened
}

gator_is_missing() {
    if [ "$missing_since" -eq 0 ]; then
        missing_since="$NOW"
        note_state not-running "gator=not-running"
        return
    fi
    # Gator's own Full Restart has no main process for a moment, so one empty check is not enough.
    [ $((NOW - missing_since)) -ge "$MISSING_WAIT" ] || return 0
    reopen_gator
}

gator_is_running() {
    local answer
    missing_since=0
    answer="$(probe)"
    if [ "$answer" = ok ]; then
        note_state healthy "gator=healthy"
    else
        # Only noted. Gator does not answer for about a minute after it opens, nor while it shows a
        # "Gator couldn't start" box, and opening it again would not help with either.
        note_state not-answering "gator=not-answering; ping=$answer"
    fi
}

/bin/mkdir -p -m 700 "$STATE_DIR" || exit 3
load_state
if [ "$last_check" -eq 0 ] || [ $((NOW - last_check)) -gt "$STALE_AFTER" ]; then
    # The first check after a restart of the Mac, a login, a pause or a sleep counts a missing Gator
    # afresh. The reopen times stay: only the 24-hour window, or deleting the state file, clears them.
    missing_since=0 last_state=""
    write_log "watching"
fi
kept=""
for t in $reopens; do
    t="$(number "$t")"
    [ "$t" -ne 0 ] && [ $((NOW - t)) -lt "$REOPEN_WINDOW" ] && kept="$kept $t"
done
reopens="${kept# }"

if ! read_processes; then
    note_state check-failed "check-failed; reason=process-list"
    save_state
    exit 3
fi
set -- $(main_pids)
case "$#" in
    0) gator_is_missing ;;
    1) gator_is_running ;;
    *) missing_since=0
       note_state several "waiting; reason=more-than-one-gator" ;;
esac
save_state
exit 0
