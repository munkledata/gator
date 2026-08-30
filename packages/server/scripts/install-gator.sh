#!/usr/bin/env bash
#
# Install one trusted, notarized ARM64 Gator DMG on this Apple Silicon Mac.
# Run this script as the account that will launch Gator, not with `sudo bash`:
#   GATOR_EXPECTED_TEAM_ID=ABCDEFGHIJ bash install-gator.sh /path/to/Gator-vX.Y.Z-arm64.dmg
#
set -euo pipefail
umask 077

APP="/Applications/Gator.app"
STAGING_BASE="/Library/Application Support"
STAGING_PARENT="/Library/Application Support/Gator Installer"
STAGE_ROOT=""
BACKUP_ROOT=""
MOUNT_STATE_ROOT=""
MOUNT_DEVICE=""
MOUNT_POINT=""
OLD_BACKED_UP=0
NEW_INSTALLED=0
INSTALL_COMMITTED=0
OLD_WAS_RUNNING=0
GATOR_WAS_STOPPED=0
OLD_APP_EXISTED=0
OLD_APP_WAS_IMMUTABLE=0
VERIFIED_APP_CDHASH=""
STAGED_APP_CDHASH=""
SWAP_STARTED=0
SUDO=(/usr/bin/sudo)
PROCESS_PATTERN='^/Applications/Gator\.app/Contents/MacOS/Gator([[:space:]]|$)'

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    echo "Usage: GATOR_EXPECTED_TEAM_ID=ABCDEFGHIJ $0 /path/to/Gator-vX.Y.Z-arm64.dmg" >&2
    exit 64
fi

RUNTIME_UID="$(/usr/bin/id -u)"
if [ "$RUNTIME_UID" = "0" ]; then
    echo "❌ Run this installer as the account that will launch Gator, not as root." >&2
    exit 1
fi

EXPECTED_TEAM_ID="${GATOR_EXPECTED_TEAM_ID:-${2:-}}"
if ! [[ "$EXPECTED_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
    echo "❌ Set GATOR_EXPECTED_TEAM_ID (or pass argument 2) to the approved 10-character Team ID." >&2
    exit 1
fi

DMG="$1"
if [ ! -f "$DMG" ] || [ -L "$DMG" ]; then
    echo "❌ The release DMG must be a regular, non-symlink file." >&2
    exit 1
fi
DMG="$(cd "$(/usr/bin/dirname "$DMG")" && pwd -P)/$(/usr/bin/basename "$DMG")"

if [ "$(/usr/sbin/sysctl -in hw.optional.arm64 2>/dev/null || true)" != "1" ]; then
    echo "❌ Gator packages support Apple Silicon Macs only." >&2
    exit 1
fi

cleanup() {
    local original_status=$?
    local cleanup_failed=0
    local can_restore=1
    trap - EXIT

    if [ "$INSTALL_COMMITTED" != "1" ]; then
        # Reconcile the filesystem itself in case INT/TERM arrived after an atomic move but before
        # the following shell assignment recorded it.
        if [ -n "$BACKUP_ROOT" ] && "${SUDO[@]}" /usr/bin/test -d "$BACKUP_ROOT/Gator.app"; then
            OLD_BACKED_UP=1
        fi
        if [ "$SWAP_STARTED" = "1" ] && [ "$NEW_INSTALLED" != "1" ] &&
           [ -n "$STAGE_ROOT" ] &&
           "${SUDO[@]}" /usr/bin/test -d "$STAGE_ROOT" &&
           ! "${SUDO[@]}" /usr/bin/test -e "$STAGE_ROOT/Gator.app" &&
           "${SUDO[@]}" /usr/bin/test -e "$APP"; then
            NEW_INSTALLED=1
        fi

        if [ "$NEW_INSTALLED" = "1" ]; then
            if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
                /usr/bin/pkill -TERM -f "$PROCESS_PATTERN" 2>/dev/null || true
                for ((attempt = 0; attempt < 5; attempt += 1)); do
                    if ! /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then break; fi
                    /bin/sleep 1
                done
            fi
            if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
                echo "❌ The failed replacement is still running; automatic rollback was stopped." >&2
                cleanup_failed=1
                can_restore=0
            elif "${SUDO[@]}" /usr/bin/test -e "$APP"; then
                "${SUDO[@]}" /usr/bin/chflags -R nouchg "$APP" 2>/dev/null || true
                if ! "${SUDO[@]}" /bin/rm -rf "$APP"; then
                    echo "❌ Could not remove the failed replacement at $APP." >&2
                    cleanup_failed=1
                    can_restore=0
                fi
            fi
            if "${SUDO[@]}" /usr/bin/test -e "$APP"; then
                echo "❌ The failed replacement still exists; automatic rollback was stopped." >&2
                cleanup_failed=1
                can_restore=0
            else
                NEW_INSTALLED=0
            fi
        fi

        if [ "$OLD_BACKED_UP" = "1" ]; then
            if [ "$can_restore" = "1" ] &&
               ! "${SUDO[@]}" /usr/bin/test -e "$APP" &&
               "${SUDO[@]}" /usr/bin/test -d "$BACKUP_ROOT/Gator.app"; then
                if "${SUDO[@]}" /bin/mv "$BACKUP_ROOT/Gator.app" "$APP"; then
                    OLD_BACKED_UP=0
                else
                    echo "❌ Automatic rollback failed; the previous app remains at $BACKUP_ROOT/Gator.app." >&2
                    cleanup_failed=1
                fi
            else
                echo "❌ Automatic rollback could not proceed; inspect $BACKUP_ROOT/Gator.app." >&2
                cleanup_failed=1
            fi
        fi

        if [ "$OLD_APP_EXISTED" = "1" ] && [ "$NEW_INSTALLED" = "0" ] &&
           [ "$OLD_BACKED_UP" = "0" ] && "${SUDO[@]}" /usr/bin/test -d "$APP"; then
            if [ "$OLD_APP_WAS_IMMUTABLE" = "1" ]; then
                "${SUDO[@]}" /usr/bin/chflags uchg "$APP" || cleanup_failed=1
            else
                "${SUDO[@]}" /usr/bin/chflags nouchg "$APP" || cleanup_failed=1
            fi
        elif [ "$OLD_BACKED_UP" = "1" ] && [ "$OLD_APP_WAS_IMMUTABLE" = "1" ] &&
             "${SUDO[@]}" /usr/bin/test -d "$BACKUP_ROOT/Gator.app"; then
            "${SUDO[@]}" /usr/bin/chflags uchg "$BACKUP_ROOT/Gator.app" || cleanup_failed=1
        fi
    fi

    if [ -n "$STAGE_ROOT" ] && "${SUDO[@]}" /usr/bin/test -d "$STAGE_ROOT"; then
        "${SUDO[@]}" /bin/rm -rf "$STAGE_ROOT" || cleanup_failed=1
    fi
    if [ -n "$BACKUP_ROOT" ] && "${SUDO[@]}" /usr/bin/test -d "$BACKUP_ROOT"; then
        if [ "$INSTALL_COMMITTED" = "1" ]; then
            "${SUDO[@]}" /usr/bin/chflags -R nouchg "$BACKUP_ROOT/Gator.app" 2>/dev/null || true
            "${SUDO[@]}" /bin/rm -rf "$BACKUP_ROOT" || cleanup_failed=1
        elif [ "$OLD_BACKED_UP" = "0" ]; then
            "${SUDO[@]}" /bin/rmdir "$BACKUP_ROOT" || cleanup_failed=1
        else
            echo "❌ The previous app remains protected at $BACKUP_ROOT/Gator.app." >&2
            cleanup_failed=1
        fi
    fi

    if [ "$original_status" != "0" ] && [ "$GATOR_WAS_STOPPED" = "1" ] &&
       [ "$OLD_WAS_RUNNING" = "1" ] && [ "$NEW_INSTALLED" = "0" ] &&
       [ "$OLD_BACKED_UP" = "0" ] && "${SUDO[@]}" /usr/bin/test -d "$APP"; then
        if ! /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
            /usr/bin/open "$APP" || cleanup_failed=1
        fi
    fi
    if [ -n "$MOUNT_DEVICE" ]; then
        /usr/bin/hdiutil detach "$MOUNT_DEVICE" -quiet 2>/dev/null || cleanup_failed=1
    fi
    if [ -n "$MOUNT_STATE_ROOT" ] && [ -d "$MOUNT_STATE_ROOT" ]; then
        /bin/rm -rf "$MOUNT_STATE_ROOT" || cleanup_failed=1
    fi

    if [ "$cleanup_failed" != "0" ]; then
        echo "⚠️ Installer cleanup was incomplete; inspect the paths reported above." >&2
        if [ "$original_status" = "0" ]; then original_status=1; fi
    fi
    exit "$original_status"
}
trap cleanup EXIT

signature_field() {
    local source="$1"
    local field="$2"
    /usr/bin/printf '%s\n' "$source" | /usr/bin/sed -n "s/^${field}=//p"
}

verify_app() {
    local candidate="$1"
    local privilege="$2"
    local -a command_prefix=()
    if [ "$privilege" = "root" ]; then command_prefix=("${SUDO[@]}"); fi

    if "${command_prefix[@]}" /usr/bin/test -L "$candidate" ||
       ! "${command_prefix[@]}" /usr/bin/test -d "$candidate"; then
        echo "❌ Gator.app must be a real, non-symlink application directory." >&2
        return 1
    fi

    local architectures
    architectures="$("${command_prefix[@]}" /usr/bin/lipo -archs "$candidate/Contents/MacOS/Gator" 2>/dev/null)"
    if [ "$architectures" != "arm64" ]; then
        echo "❌ Refusing a non-ARM64 Gator app (found: ${architectures:-unknown})." >&2
        return 1
    fi

    "${command_prefix[@]}" /usr/bin/codesign --verify --deep --strict --verbose=2 "$candidate"
    "${command_prefix[@]}" /usr/sbin/spctl --assess --type execute --verbose=4 "$candidate"
    "${command_prefix[@]}" /usr/bin/xcrun stapler validate "$candidate"

    local bundle_id
    bundle_id="$("${command_prefix[@]}" /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$candidate/Contents/Info.plist" 2>/dev/null)"
    local signature
    signature="$("${command_prefix[@]}" /usr/bin/codesign --display --verbose=4 "$candidate" 2>&1)"
    local code_identifier
    local team_id
    local cdhash
    code_identifier="$(signature_field "$signature" "Identifier")"
    team_id="$(signature_field "$signature" "TeamIdentifier")"
    cdhash="$(signature_field "$signature" "CDHash")"
    if [ "$bundle_id" != "com.gator.server" ] || [ "$code_identifier" != "com.gator.server" ]; then
        echo "❌ Gator's bundle or code-signature identifier is not com.gator.server." >&2
        return 1
    fi
    if [ "$team_id" != "$EXPECTED_TEAM_ID" ]; then
        echo "❌ Gator's signer Team ID does not match the approved Team ID." >&2
        return 1
    fi
    if ! [[ "$cdhash" =~ ^([0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})$ ]]; then
        echo "❌ Gator's signature has no valid code-directory hash." >&2
        return 1
    fi
    if ! /usr/bin/printf '%s\n' "$signature" | /usr/bin/grep -q '^Authority=Developer ID Application:'; then
        echo "❌ Gator is not signed with a Developer ID Application certificate." >&2
        return 1
    fi
    local timestamp
    timestamp="$(signature_field "$signature" "Timestamp")"
    if [ -z "$timestamp" ] || [ "$timestamp" = "none" ] || [ "$timestamp" = "not set" ]; then
        echo "❌ Gator's signature has no secure timestamp." >&2
        return 1
    fi
    VERIFIED_APP_CDHASH="$(/usr/bin/printf '%s' "$cdhash" | /usr/bin/tr '[:upper:]' '[:lower:]')"
}

echo "Installing trusted release from: $DMG"
echo "1) Verifying and mounting the signed, notarized DMG read-only..."
/usr/bin/codesign --verify --strict --verbose=2 "$DMG"
/usr/bin/xcrun stapler validate "$DMG"
DMG_SIGNATURE="$(/usr/bin/codesign --display --verbose=4 "$DMG" 2>&1)"
DMG_TEAM_ID="$(signature_field "$DMG_SIGNATURE" "TeamIdentifier")"
if [ "$DMG_TEAM_ID" != "$EXPECTED_TEAM_ID" ]; then
    echo "❌ DMG signer Team ID does not match the approved Gator Team ID." >&2
    exit 1
fi
if ! /usr/bin/printf '%s\n' "$DMG_SIGNATURE" | /usr/bin/grep -q '^Authority=Developer ID Application:'; then
    echo "❌ DMG is not signed with a Developer ID Application certificate." >&2
    exit 1
fi
DMG_TIMESTAMP="$(signature_field "$DMG_SIGNATURE" "Timestamp")"
if [ -z "$DMG_TIMESTAMP" ] || [ "$DMG_TIMESTAMP" = "none" ] || [ "$DMG_TIMESTAMP" = "not set" ]; then
    echo "❌ DMG signature has no secure timestamp." >&2
    exit 1
fi
/usr/sbin/spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG"

MOUNT_STATE_ROOT="$(/usr/bin/mktemp -d /tmp/gator-install-mount.XXXXXX)"
ATTACH_PLIST="$MOUNT_STATE_ROOT/attach.plist"
/usr/bin/hdiutil attach "$DMG" -readonly -nobrowse -noautoopen -plist > "$ATTACH_PLIST"
root_device=""
fallback_device=""
mount_count=0
for ((index = 0; index < 32; index += 1)); do
    entry_device="$(/usr/libexec/PlistBuddy -c "Print :system-entities:$index:dev-entry" "$ATTACH_PLIST" 2>/dev/null || true)"
    entry_mount="$(/usr/libexec/PlistBuddy -c "Print :system-entities:$index:mount-point" "$ATTACH_PLIST" 2>/dev/null || true)"
    if [ -z "$root_device" ] && [[ "$entry_device" =~ ^/dev/disk[0-9]+$ ]]; then
        root_device="$entry_device"
    elif [ -z "$fallback_device" ] && [[ "$entry_device" =~ ^/dev/disk[0-9]+s[0-9]+$ ]]; then
        fallback_device="$entry_device"
    fi
    if [[ "$entry_mount" == /Volumes/* ]]; then
        mount_count=$((mount_count + 1))
        if [ "$mount_count" = "1" ]; then MOUNT_POINT="$entry_mount"; fi
    fi
done
MOUNT_DEVICE="${root_device:-$fallback_device}"
volume_name="${MOUNT_POINT#/Volumes/}"
if ! [[ "$MOUNT_DEVICE" =~ ^/dev/disk[0-9]+(s[0-9]+)?$ ]] ||
   [ "$mount_count" != "1" ] || [ -z "$volume_name" ] || [[ "$volume_name" == */* ]] ||
   [[ "$volume_name" =~ [[:cntrl:]] ]] || [ ! -d "$MOUNT_POINT/Gator.app" ]; then
    echo "❌ The DMG did not expose one valid Gator application volume." >&2
    exit 1
fi
verify_app "$MOUNT_POINT/Gator.app" user

if [ -L "$APP" ] || { [ -e "$APP" ] && [ ! -d "$APP" ]; }; then
    echo "❌ Refusing to replace an unexpected non-directory application path at $APP." >&2
    exit 1
fi

echo "2) Authorizing a root-only staging boundary and verifying the staged app..."
"${SUDO[@]}" -v
if "${SUDO[@]}" /usr/bin/test -L "$STAGING_BASE" ||
   ! "${SUDO[@]}" /usr/bin/test -d "$STAGING_BASE" ||
   "${SUDO[@]}" -u "#$RUNTIME_UID" /usr/bin/test -w "$STAGING_BASE"; then
    echo "❌ The fixed installer parent is not a protected system directory." >&2
    exit 1
fi
if "${SUDO[@]}" /usr/bin/test -L "$STAGING_PARENT"; then
    echo "❌ Refusing a symbolic-link installer staging boundary." >&2
    exit 1
fi
"${SUDO[@]}" /usr/bin/install -d -o root -g wheel -m 700 "$STAGING_PARENT"
if "${SUDO[@]}" /usr/bin/test -L "$STAGING_PARENT" ||
   [ "$("${SUDO[@]}" /usr/bin/stat -f '%Su:%Sg:%Lp' "$STAGING_PARENT")" != "root:wheel:700" ]; then
    echo "❌ The installer staging parent does not have the required root:wheel 0700 ownership." >&2
    exit 1
fi
if ! "${SUDO[@]}" -u "#$RUNTIME_UID" /usr/bin/test ! -w "$STAGING_PARENT"; then
    echo "❌ The runtime account can modify the installer staging boundary." >&2
    exit 1
fi

STAGE_ROOT="$("${SUDO[@]}" /usr/bin/mktemp -d "$STAGING_PARENT/stage.XXXXXX")"
"${SUDO[@]}" /usr/bin/ditto "$MOUNT_POINT/Gator.app" "$STAGE_ROOT/Gator.app"
"${SUDO[@]}" /bin/chmod -RN "$STAGE_ROOT/Gator.app"
"${SUDO[@]}" /usr/sbin/chown -R root:wheel "$STAGE_ROOT/Gator.app"
"${SUDO[@]}" /bin/chmod -R go-w "$STAGE_ROOT/Gator.app"
verify_app "$STAGE_ROOT/Gator.app" root
STAGED_APP_CDHASH="$VERIFIED_APP_CDHASH"

echo "3) Quitting Gator before the reversible swap..."
if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
    OLD_WAS_RUNNING=1
    /usr/bin/osascript -e 'quit app "Gator"' 2>/dev/null || true
    for ((attempt = 0; attempt < 5; attempt += 1)); do
        if ! /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then break; fi
        /bin/sleep 1
    done
    if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
        /usr/bin/pkill -TERM -f "$PROCESS_PATTERN" 2>/dev/null || true
        for ((attempt = 0; attempt < 5; attempt += 1)); do
            if ! /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then break; fi
            /bin/sleep 1
        done
    fi
    if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
        echo "❌ Gator did not stop; refusing to replace a running application." >&2
        exit 1
    fi
    GATOR_WAS_STOPPED=1
fi

echo "4) Replacing Gator with automatic rollback on any final validation failure..."
if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
    echo "❌ Gator restarted before the swap; refusing to replace a running application." >&2
    exit 1
fi
if "${SUDO[@]}" /usr/bin/test -L "$APP" ||
   { "${SUDO[@]}" /usr/bin/test -e "$APP" && ! "${SUDO[@]}" /usr/bin/test -d "$APP"; }; then
    echo "❌ Refusing an unexpected non-directory application path at swap time." >&2
    exit 1
fi
SWAP_STARTED=1
if [ -d "$APP" ]; then
    OLD_APP_FLAGS="$("${SUDO[@]}" /usr/bin/stat -f '%Sf' "$APP")"
    if [[ "$OLD_APP_FLAGS" == *uchg* ]] || [[ "$OLD_APP_FLAGS" == *uimmutable* ]]; then
        OLD_APP_WAS_IMMUTABLE=1
    fi
    OLD_APP_EXISTED=1
    "${SUDO[@]}" /usr/bin/chflags nouchg "$APP"
    BACKUP_ROOT="$("${SUDO[@]}" /usr/bin/mktemp -d "$STAGING_PARENT/rollback.XXXXXX")"
    "${SUDO[@]}" /bin/mv "$APP" "$BACKUP_ROOT/Gator.app"
    OLD_BACKED_UP=1
fi
"${SUDO[@]}" /bin/mv "$STAGE_ROOT/Gator.app" "$APP"
NEW_INSTALLED=1
"${SUDO[@]}" /usr/bin/chflags -R uchg "$APP"
APP_FLAGS="$("${SUDO[@]}" /usr/bin/stat -f '%Sf' "$APP")"
if [[ "$APP_FLAGS" != *uchg* ]] && [[ "$APP_FLAGS" != *uimmutable* ]]; then
    echo "❌ The installed application is not protected against unelevated replacement." >&2
    exit 1
fi
"${SUDO[@]}" /bin/rmdir "$STAGE_ROOT"
STAGE_ROOT=""

verify_app "$APP" root
if [ "$VERIFIED_APP_CDHASH" != "$STAGED_APP_CDHASH" ]; then
    echo "❌ The installed application differs from the verified staged application." >&2
    exit 1
fi
if ! "${SUDO[@]}" -u "#$RUNTIME_UID" /usr/bin/test ! -w "$APP" ||
   ! "${SUDO[@]}" -u "#$RUNTIME_UID" /usr/bin/test ! -w "$APP/Contents/Resources"; then
    echo "❌ The runtime account can modify the installed application; rolling back." >&2
    exit 1
fi
ownership_violation="$("${SUDO[@]}" /usr/bin/find "$APP" \( ! -user root -o ! -group wheel \) -print -quit)"
if [ -n "$ownership_violation" ]; then
    echo "❌ The installed application is not entirely owned by root:wheel." >&2
    exit 1
fi

echo "5) Launching the validated app without altering quarantine..."
if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
    echo "❌ A Gator process appeared during the swap; rolling back instead of guessing its identity." >&2
    exit 1
fi
/usr/bin/open "$APP"
stable_launch_checks=0
for ((attempt = 0; attempt < 12; attempt += 1)); do
    if /usr/bin/pgrep -f "$PROCESS_PATTERN" >/dev/null 2>&1; then
        stable_launch_checks=$((stable_launch_checks + 1))
        if [ "$stable_launch_checks" -ge 3 ]; then break; fi
    else
        stable_launch_checks=0
    fi
    /bin/sleep 1
done
if [ "$stable_launch_checks" -lt 3 ]; then
    echo "❌ Gator did not remain running after launch; rolling back." >&2
    exit 1
fi
INSTALL_COMMITTED=1

cat <<EOF

✅ Gator installed to $APP

    The app is root-owned and user-immutable; changing or replacing it requires the trusted
    installer and sudo. If the Developer ID requirement changed, macOS may require Full Disk Access
    to be granted again:
      System Settings → Privacy & Security → Full Disk Access
      → remove any existing "Gator" entry, then add $APP and toggle it ON
    Without FDA the server can't read Messages (chat.db) or the Find My caches.

    For plain-text sends, approve Automation for Messages if macOS prompts. Accessibility is not
    required for the retired Private API; it is used only by optional best-effort Find My window hiding.
EOF
