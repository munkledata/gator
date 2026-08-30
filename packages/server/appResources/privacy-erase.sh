#!/bin/zsh

# Complete an already committed Gator privacy erase only after Electron and every helper PID
# captured by the parent have exited. This program accepts no deletion paths: it derives one fixed
# allowlist from the validated macOS home root and removes the durable marker only after proving the
# filesystem and Gator Keychain namespace are empty.

setopt NO_UNSET
setopt PIPE_FAIL

readonly MARKER_NAME=".gator-server.privacy-erase-pending-v1"
readonly MARKER_STAGING_NAME=".gator-server.privacy-erase-marker-staging-v1"
readonly TOMBSTONE_SUFFIX=".gator-privacy-erase-pending-v1"
readonly GATOR_KEYCHAIN_SERVICE="com.gator.server"
readonly SECURITY_ATTEMPTS=50
readonly PROCESS_EXIT_TIMEOUT_SECONDS=300

log_result() {
    /usr/bin/logger -t GatorPrivacyErase -- "result=$1 stage=$2" >/dev/null 2>&1 || true
}

fail() {
    log_result failed "$1"
    exit 1
}

[[ "$#" -eq 3 ]] || fail invocation
readonly parent_pids="$1"
readonly expected_marker_sha256="$2"
readonly home_path="$3"

[[ -n "$parent_pids" ]] || fail invocation
[[ "${#expected_marker_sha256}" -eq 64 ]] || fail invocation
[[ "${expected_marker_sha256//[0-9a-f]/}" == "" ]] || fail invocation
[[ "$home_path" == /* && "$home_path" != "/" ]] || fail invocation
[[ "$home_path" != *"/../"* && "$home_path" != *"/./"* ]] || fail invocation

readonly app_data_path="$home_path/Library/Application Support"
readonly marker_path="$app_data_path/$MARKER_NAME"
readonly marker_staging_path="$app_data_path/$MARKER_STAGING_NAME"

wait_for_pid() {
    local pid="$1"
    while /bin/kill -0 "$pid" >/dev/null 2>&1; do
        [[ "$SECONDS" -lt "$process_exit_deadline" ]] || return 1
        /bin/sleep 0.2
    done
}

readonly process_exit_deadline=$((SECONDS + PROCESS_EXIT_TIMEOUT_SECONDS))
typeset -a observed_pids
observed_pids=( ${(s:,:)parent_pids} )
for observed_pid in "${observed_pids[@]}"; do
    [[ "$observed_pid" == <-> && "$observed_pid" -gt 1 ]] || fail invocation
    wait_for_pid "$observed_pid" || fail process_exit
done

# Give launchd a short final scheduling turn after the known browser/helper processes disappear.
/bin/sleep 0.5

marker_metadata() {
    /usr/bin/stat -f '%u:%l:%Lp:%z' "$marker_path" 2>/dev/null
}

marker_digest() {
    local output
    output="$(/usr/bin/shasum -a 256 "$marker_path" 2>/dev/null)" || return 1
    print -r -- "${output%% *}"
}

validate_owned_directory() {
    local directory="$1"
    local uid
    [[ -d "$directory" && ! -L "$directory" ]] || return 1
    uid="$(/usr/bin/stat -f '%u' "$directory" 2>/dev/null)" || return 1
    [[ "$uid" == "$EUID" ]]
}

validate_owned_parent_chain() {
    local current="$1"
    local next
    [[ "$current" == "$home_path" || "$current" == "$home_path/"* ]] || return 1
    while true; do
        validate_owned_directory "$current" || return 1
        [[ "$current" == "$home_path" ]] && return 0
        next="${current:h}"
        [[ "$next" != "$current" ]] || return 1
        current="$next"
    done
}

validate_marker() {
    validate_owned_parent_chain "$app_data_path" || return 1
    [[ -f "$marker_path" && ! -L "$marker_path" ]] || return 1
    [[ ! -e "$marker_staging_path" && ! -L "$marker_staging_path" ]] || return 1
    local metadata uid links mode size
    metadata="$(marker_metadata)" || return 1
    IFS=: read -r uid links mode size <<< "$metadata"
    [[ "$uid" == "$EUID" && "$links" == "1" && "$mode" == "600" ]] || return 1
    [[ "$size" == <-> && "$size" -gt 0 && "$size" -le 131072 ]] || return 1
    [[ "$(marker_digest)" == "$expected_marker_sha256" ]] || return 1
    validate_owned_parent_chain "$app_data_path" || return 1
}

validate_marker || fail marker

readonly messages_helper="$home_path/Library/Containers/com.apple.MobileSMS/Data/Library/Application Support/bluebubbles-helper"
typeset -a targets
targets=(
    "$app_data_path/gator-server"
    "$app_data_path/Gator"
    "$app_data_path/com.gator.server"
    "$home_path/Library/Preferences/com.gator.server.plist"
    "$home_path/Library/Saved Application State/com.gator.server.savedState"
    "$home_path/Library/Caches/com.gator.server"
    "$home_path/Library/Caches/com.gator.server.ShipIt"
    "$home_path/Library/HTTPStorages/com.gator.server"
    "$home_path/Library/HTTPStorages/com.gator.server.binarycookies"
    "$home_path/Library/Cookies/com.gator.server.binarycookies"
    "$home_path/Library/WebKit/com.gator.server"
    "$home_path/Library/LaunchAgents/com.gator.server.plist"
    "$messages_helper/uploads/gator-server"
    "$home_path/Library/Logs/Gator"
    "$home_path/Library/Logs/gator-server"
    "$home_path/Library/Logs/com.gator.server"
)

remove_staged_target() {
    local target="$1"
    local parent="${target:h}"
    local name="${target:t}"
    local tombstone="$parent/.$name$TOMBSTONE_SUFFIX"
    local uid
    [[ "$target" == "$home_path/Library/"* ]] || return 1
    # TypeScript already renamed the admitted object to this reserved tombstone. A recreated
    # original belongs to a later generation and must survive for a monotonic retry.
    [[ ! -e "$target" && ! -L "$target" ]] || return 1
    if [[ ! -e "$tombstone" && ! -L "$tombstone" ]]; then
        return 0
    fi
    [[ ! -L "$tombstone" ]] || return 1
    validate_owned_parent_chain "$parent" || return 1
    uid="$(/usr/bin/stat -f '%u' "$tombstone" 2>/dev/null)" || return 1
    [[ "$uid" == "$EUID" ]] || return 1
    [[ ! -e "$target" && ! -L "$target" ]] || return 1
    /bin/rm -rf "$tombstone" || return 1
    validate_owned_parent_chain "$parent" || return 1
    [[ ! -e "$target" && ! -L "$target" && ! -e "$tombstone" && ! -L "$tombstone" ]]
}

filesystem_complete=true
for target in "${targets[@]}"; do
    remove_staged_target "$target" || filesystem_complete=false
done
/bin/sync || filesystem_complete=false
for target in "${targets[@]}"; do
    local_parent="${target:h}"
    local_name="${target:t}"
    local_tombstone="$local_parent/.$local_name$TOMBSTONE_SUFFIX"
    if [[ -e "$target" || -L "$target" || -e "$local_tombstone" || -L "$local_tombstone" ]]; then
        filesystem_complete=false
    fi
done
[[ "$filesystem_complete" == true ]] || fail filesystem

run_security() {
    /usr/bin/security "$@" >/dev/null 2>&1 &
    local security_pid=$!
    local attempt=0
    while /bin/kill -0 "$security_pid" >/dev/null 2>&1; do
        if [[ "$attempt" -ge "$SECURITY_ATTEMPTS" ]]; then
            /bin/kill -KILL "$security_pid" >/dev/null 2>&1 || true
            wait "$security_pid" >/dev/null 2>&1 || true
            return 255
        fi
        attempt=$((attempt + 1))
        /bin/sleep 0.1
    done
    wait "$security_pid"
    return $?
}

# Keep this fixed list equal to GATOR_KEYCHAIN_OWNED_ACCOUNT_VALUES in the shared contract.
typeset -a keychain_accounts
keychain_accounts=(
    "__bbd_probe__"
    "__bbd_secrets_data_key__"
    "password"
    "notifications.fcm.serviceAccount"
    "notifications.fcm.oauthClientSecret"
    "notifications.webpush.vapidPrivateKey"
    "cloudflareDdnsApiToken"
    "messageBackupSmbPassword"
    "zrokToken"
    "zrok_token"
)

keychain_complete=true
for account in "${keychain_accounts[@]}"; do
    run_security delete-generic-password -s "$GATOR_KEYCHAIN_SERVICE" -a "$account"
    security_status=$?
    if [[ "$security_status" -ne 0 && "$security_status" -ne 44 ]]; then
        keychain_complete=false
    fi
done
for account in "${keychain_accounts[@]}"; do
    run_security find-generic-password -s "$GATOR_KEYCHAIN_SERVICE" -a "$account"
    [[ "$?" -eq 44 ]] || keychain_complete=false
done
[[ "$keychain_complete" == true ]] || fail keychain

validate_marker || fail marker
/bin/rm -f "$marker_path" || fail marker
/bin/sync || fail marker
[[ ! -e "$marker_path" && ! -L "$marker_path" ]] || fail marker

log_result complete complete
exit 0
