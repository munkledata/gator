#!/usr/bin/env bash
#
# Deploy a trusted, notarized ARM64 Gator DMG from THIS Mac to a remote Apple Silicon Mac over SSH
# and install it there — one command, end to end.
#
# Prereqs on the mini (one-time):
#   - System Settings → General → Sharing → enable "Remote Login" (SSH)
#   - key auth from this laptop:   ssh-copy-id user@host
#
# Usage:
#   GATOR_EXPECTED_TEAM_ID=ABCDEFGHIJ ./deploy-to-mini.sh [user@host] [path-to-dmg]
#   GATOR_EXPECTED_TEAM_ID=ABCDEFGHIJ MINI=user@host ./deploy-to-mini.sh
#
set -euo pipefail

# ── config: set your mini once here, or pass user@host as the first arg / MINI env ──
MINI="${1:-${MINI:-CHANGE_ME}}"
# ────────────────────────────────────────────────────────────────────────────────────

HERE="$(cd "$(/usr/bin/dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
INSTALLER="$HERE/install-gator.sh"
EXPECTED_TEAM_ID="${GATOR_EXPECTED_TEAM_ID:-}"

if [ "$MINI" = "CHANGE_ME" ]; then
    echo "❌ Set your mini's SSH target — edit MINI at the top of this script, or:"
    echo "     $0 user@your-mini.local"
    exit 1
fi
if ! [[ "$MINI" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*$ ]]; then
    echo "❌ The SSH target must use the simple user@host form." >&2
    exit 1
fi
if ! [[ "$EXPECTED_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then
    echo "❌ Set GATOR_EXPECTED_TEAM_ID to the approved 10-character Developer Team ID."
    exit 1
fi
if [ ! -t 0 ] || [ ! -t 1 ]; then
    echo "❌ Deployment requires an interactive terminal for the remote administrator password." >&2
    exit 1
fi

# DMG: 2nd arg, else newest dist/*-arm64.dmg. It must be the completed protected-workflow
# Developer-ID-signed, notarized, stapled release image; a local `npm run build` image is rejected.
DMG="${2:-}"
if [ -z "$DMG" ]; then
    DMG="$(/bin/ls -t "$ROOT/dist"/*-arm64.dmg 2>/dev/null | /usr/bin/head -1 || true)"
fi
[ -n "$DMG" ] && [ -f "$DMG" ] && [ ! -L "$DMG" ] || { echo "❌ No trusted regular ARM64 release DMG found. Pass the protected workflow artifact: $0 $MINI /path/to/Gator-vX.Y.Z-arm64.dmg"; exit 1; }
[ -f "$INSTALLER" ] || { echo "❌ install-gator.sh not found next to this script."; exit 1; }

echo "▶ Deploying $(/usr/bin/basename "$DMG") → $MINI"

echo "1) Checking passwordless SSH to $MINI ..."
if ! /usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=8 "$MINI" 'true' 2>/dev/null; then
    echo "❌ Can't SSH to $MINI without a password."
    echo "   • On the mini: System Settings → General → Sharing → enable Remote Login."
    echo "   • From here:   ssh-copy-id $MINI"
    exit 1
fi
REMOTE_DIR="$(/usr/bin/ssh -o BatchMode=yes "$MINI" 'umask 077; /usr/bin/mktemp -d /tmp/gator-deploy.XXXXXX')"
if ! [[ "$REMOTE_DIR" =~ ^/tmp/gator-deploy\.[A-Za-z0-9]+$ ]]; then
    echo "❌ Remote host returned an unsafe temporary path."
    exit 1
fi
cleanup_remote() {
    /usr/bin/ssh -o BatchMode=yes "$MINI" "/bin/rm -rf '$REMOTE_DIR'" 2>/dev/null || true
}
trap cleanup_remote EXIT
echo "2) Copying DMG + installer to $MINI:$REMOTE_DIR ..."
/usr/bin/scp -q "$DMG" "$MINI:$REMOTE_DIR/Gator-release.dmg"
/usr/bin/scp -q "$INSTALLER" "$MINI:$REMOTE_DIR/install-gator.sh"

echo "3) Installing on $MINI (quit → replace → relaunch) ..."
echo "   The remote Mac will request its administrator password in this terminal."
/usr/bin/ssh -tt -o BatchMode=yes "$MINI" \
    "GATOR_EXPECTED_TEAM_ID=$EXPECTED_TEAM_ID /bin/bash '$REMOTE_DIR/install-gator.sh' '$REMOTE_DIR/Gator-release.dmg'"

echo "4) Removing remote temp files ..."
cleanup_remote
trap - EXIT

cat <<EOF

✅ Deployed to $MINI.

    Full Disk Access can't be granted over SSH. If the trusted Developer ID requirement changed,
    re-grant it on the mini's screen (directly, or via Screen Sharing):
      System Settings → Privacy & Security → Full Disk Access
      → remove any old "Gator", add /Applications/Gator.app, toggle ON.
EOF
