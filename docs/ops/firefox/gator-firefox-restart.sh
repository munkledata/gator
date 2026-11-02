#!/bin/bash
# gator-firefox-restart.sh: keeps the production Mac's Google Messages window in Firefox fresh
# (docs/PROD_OPS.md, section 6).
#
# Gator's RCS needs that window: while Firefox shows Messages it renews Google's sign-in cookies, and
# Gator copies them every 5 minutes. Firefox and Messages also often have an update waiting for a
# restart, and a Firefox update can put a Mozilla page in front of Messages.
#
# launchd runs this file with /bin/bash at login and then every 5 minutes, as the logged-in user, from
# ~/Library/LaunchAgents/com.gator.firefox-restart.plist. Each run does at most one of these:
#
#   1. Firefox is not running: open it. Its home page, Google Messages, is the only page it opens
#      (docs/ops/firefox/user.js turns off the pages that would open with it).
#   2. Firefox runs, its last restart began at least an hour ago, and nobody has used the Mac's
#      keyboard or mouse for 10 minutes: quit Firefox normally, wait for it to close, and open it
#      again. A waiting update installs itself during that restart. A file named restart-now in the
#      state folder asks for one restart at the next run, whatever the time and the idle time.
#   3. After each open, check that the front window's title has "messages" in it. When another page
#      is in front, restart once more: Firefox shows such pages only once.
#
# It never forces Firefox to quit and never reads or changes Firefox's profile. When Firefox does not
# close within 60 seconds, it leaves it running and tries again an hour later. After 3 failed restarts
# in a row it stops restarting and writes needs-a-person, but it still opens a Firefox that is not
# running. It writes fixed words only to its log, never a window title.
set -u
umask 077

OWNER_UID=501
APP=/Applications/Firefox.app
MAIN_EXE="$APP/Contents/MacOS/firefox"
CRASH_REPORTER="$APP/Contents/MacOS/crashreporter.app/"
FIREFOX_ID=org.mozilla.firefox
STATE_DIR="$HOME/Library/Application Support/gator-firefox-restart"
STATE_FILE="$STATE_DIR/state"
RESTART_NOW="$STATE_DIR/restart-now"
LOG_FILE="$HOME/Library/Logs/gator-firefox-restart.log"

RESTART_EVERY=3600   # seconds from the start of one planned restart to the next
IDLE_NEEDED=600      # a planned restart waits until nobody has used the keyboard or mouse this long
QUIT_CHECKS=30       # after asking Firefox to quit, look this many times, 2 s apart, for it to close
TITLE_CHECKS=18      # after opening Firefox, look this many times, 5 s apart, for the Messages title
MAX_FAILURES=3       # failed restarts in a row before it stops restarting

# Firefox must never be restarted as another user (root above all), so refuse before touching any file.
[ "$(/usr/bin/id -u)" = "$OWNER_UID" ] || exit 2
NOW="$(/bin/date +%s)"

write_log() {
    # Fixed words and numbers only: never a window title, a URL, a path or any command's output.
    printf '%s gator-firefox-restart: %s\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$LOG_FILE"
    /bin/chmod 600 "$LOG_FILE" 2>/dev/null
}

note_state() {
    # $1 names the state and $2 is its log line. The line is written only when the state changes.
    if [ "$1" != "$last_state" ]; then
        write_log "$2"
        last_state="$1"
    fi
}

log_event() {
    # $1 names the state and $2 is its log line, which is always written.
    write_log "$2"
    last_state="$1"
}

number() {
    # A saved number is 0, or 1 to 12 digits with no leading zero. Anything else reads as 0, so that
    # bash never reads a value such as 08 as an octal number, which would end the script.
    case "$1" in ''|*[!0-9]*|0?*|?????????????*) echo 0 ;; *) echo "$1" ;; esac
}

load_state() {
    last_restart=0 failures=0 last_state=""
    [ -f "$STATE_FILE" ] || return 0
    while IFS='=' read -r key value; do
        case "$key" in
            last_restart) last_restart="$(number "$value")" ;;
            failures) failures="$(number "$value")" ;;
            last_state) last_state="$value" ;;
        esac
    done < "$STATE_FILE"
}

save_state() {
    # Fails without a message when the state cannot be written, for example on a full disk.
    {
        printf 'last_check=%s\nlast_restart=%s\nfailures=%s\nlast_state=%s\n' \
            "$(/bin/date +%s)" "$last_restart" "$failures" "$last_state" > "$STATE_FILE.new" &&
            /bin/mv -f "$STATE_FILE.new" "$STATE_FILE"
    } 2>/dev/null
}

read_processes() {
    # Every process with its ID, user ID and program path. An empty or failed list is an error.
    procs="$(/bin/ps -axww -o pid=,uid=,comm=)" && [ -n "$procs" ]
}

main_count() {
    # Firefox's main program, run by this user.
    printf '%s\n' "$procs" | /usr/bin/awk -v uid="$OWNER_UID" -v exe="$MAIN_EXE" \
        'NF == 3 && $2 == uid && $3 == exe { n++ } END { print n + 0 }'
}

firefox_process_count() {
    # This user's processes that run a program from inside Firefox's app: the main program and its
    # helpers, and the updater while an update installs. Not the crash reporter, whose window can stay
    # open long after Firefox has gone. Firefox has fully closed only when this is 0.
    printf '%s\n' "$procs" | /usr/bin/awk -v uid="$OWNER_UID" -v app="$APP/" -v crash="$CRASH_REPORTER" \
        '$2 == uid { c = $0; sub(/^ *[0-9]+ +[0-9]+ +/, "", c); if (index(c, app) == 1 && index(c, crash) != 1) n++ }
         END { print n + 0 }'
}

firefox_runs() {
    read_processes && [ "$(main_count)" -eq 1 ]
}

ask_firefox() {
    # $1 is one AppleScript command for Firefox. Call this only while Firefox's main program runs: to
    # compile a command for an app, macOS may start that app, and while an update installs a second
    # Firefox must not start. On success, reply holds the answer; otherwise reply is one word.
    local out
    if out="$(/usr/bin/osascript -e 'with timeout of 15 seconds' \
        -e "tell application id \"$FIREFOX_ID\" to $1" -e 'end timeout' 2>&1)"; then
        reply="$out"
        return 0
    fi
    case "$out" in
        *"(-1743)"*) reply=not-allowed ;;
        *"(-600)"*) reply=not-running ;;
        *"(-1728)"*|*"(-1719)"*) reply=no-window ;;
        *) reply=error ;;
    esac
    return 1
}

wait_until_closed() {
    # Looks up to QUIT_CHECKS times, 2 s apart. True once no Firefox process of this user is left.
    local i=0
    while [ "$i" -lt "$QUIT_CHECKS" ]; do
        /bin/sleep 2
        i=$((i + 1))
        read_processes && [ "$(firefox_process_count)" -eq 0 ] && return 0
    done
    return 1
}

check_front() {
    # Looks up to TITLE_CHECKS times, 5 s apart, for "messages" in the front window's title, which is
    # compared here and never kept. Sets front to messages, other (the last title had no "messages")
    # or unknown (no title yet), and title_check to the last failure's word.
    local i=0
    front=unknown title_check=not-running
    while [ "$i" -lt "$TITLE_CHECKS" ]; do
        /bin/sleep 5
        i=$((i + 1))
        firefox_runs || continue
        if ask_firefox "get name of front window"; then
            case "$reply" in
                *[Mm][Ee][Ss][Ss][Aa][Gg][Ee][Ss]*) front=messages; return 0 ;;
                *) front=other ;;
            esac
        else
            title_check="$reply"
            [ "$reply" = not-allowed ] && return 0
        fi
    done
}

open_firefox() {
    # $1 starts the log line ("opened; reason=…" or "restarted; reason=…"). $2 is yes when one more
    # restart is allowed if another page is in front.
    local status
    /usr/bin/open "$APP" >/dev/null 2>&1
    status=$?
    if [ "$status" -ne 0 ]; then
        failures=$((failures + 1))
        log_event open-failed "open-failed; open-exit=$status"
        return
    fi
    check_front
    case "$front" in
        messages)
            failures=0
            log_event front-messages "$1; front=messages" ;;
        other)
            log_event front-other "$1; front=other"
            if [ "$2" = yes ]; then
                restart front-not-messages no
            else
                failures=$((failures + 1))
            fi ;;
        *)
            log_event front-unknown "$1; front=unknown; title-check=$title_check" ;;
    esac
}

restart() {
    # $1 is the reason word (hourly, restart-now or front-not-messages); $2 is as for open_firefox.
    # Callers know that Firefox's main program runs.
    last_restart="$NOW"
    if ! ask_firefox quit; then
        failures=$((failures + 1))
        log_event quit-failed "quit-failed; reason=$reply"
        return
    fi
    if ! wait_until_closed; then
        failures=$((failures + 1))
        log_event quit-timeout "quit-timeout; firefox-processes-left"
        return
    fi
    open_firefox "restarted; reason=$1" "$2"
}

idle_seconds() {
    # Seconds since anyone last used the keyboard or mouse: the HID system's idle time, in nanoseconds.
    /usr/sbin/ioreg -c IOHIDSystem 2>/dev/null | /usr/bin/awk '
        /"HIDIdleTime" = [0-9]+$/ { print int($NF / 1000000000); found = 1; exit }
        END { if (!found) exit 1 }'
}

/bin/mkdir -p -m 700 "$STATE_DIR" || exit 3
load_state
if ! read_processes; then
    note_state check-failed "check-failed; reason=process-list"
    save_state
    exit 3
fi
case "$(main_count)" in
    0)
        if [ "$(firefox_process_count)" -ne 0 ]; then
            note_state leftovers "waiting; reason=firefox-still-exiting"
        else
            # A fresh start is all that a restart-now request asks for.
            /bin/rm -f "$RESTART_NOW"
            last_restart="$NOW"
            open_firefox "opened; reason=not-running" yes
        fi ;;
    1)
        if [ -e "$RESTART_NOW" ]; then
            # Removed first, so that a restart that fails is not asked for again at every run.
            /bin/rm -f "$RESTART_NOW"
            restart restart-now yes
        elif [ "$failures" -ge "$MAX_FAILURES" ]; then
            note_state gave-up "needs-a-person; reason=too-many-failures"
        elif [ $((NOW - last_restart)) -ge "$RESTART_EVERY" ]; then
            idle="$(idle_seconds)" || idle=""
            case "$idle" in
                ''|*[!0-9]*) note_state idle-unknown "skipped; reason=idle-unknown" ;;
                *)
                    if [ "$idle" -lt "$IDLE_NEEDED" ]; then
                        note_state in-use "skipped; reason=mac-in-use"
                    else
                        restart hourly yes
                    fi ;;
            esac
        fi ;;
    *)
        note_state several "waiting; reason=more-than-one-firefox" ;;
esac
save_state
exit 0
