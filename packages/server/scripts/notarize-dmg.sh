#!/usr/bin/env bash
# Submit one already-signed production DMG to Apple, then staple and validate its ticket.
set -euo pipefail

if [ "$#" -ne 1 ]; then
    echo "Usage: $0 /absolute/path/to/Gator-x.y.z-arm64.dmg" >&2
    exit 64
fi
if [ "${GATOR_SIGNING_PROFILE:-}" != "developer-id" ]; then
    echo "DMG notarization requires GATOR_SIGNING_PROFILE=developer-id." >&2
    exit 1
fi

DMG="$1"
APPLE_KEY="${APPLE_API_KEY:-}"
APPLE_KEY_ID="${APPLE_API_KEY_ID:-}"
APPLE_ISSUER="${APPLE_API_ISSUER:-}"

case "$DMG" in
    /*) ;;
    *) echo "The DMG path must be absolute." >&2; exit 1 ;;
esac
case "$APPLE_KEY" in
    /*) ;;
    *) echo "APPLE_API_KEY must name an absolute file." >&2; exit 1 ;;
esac

if [ ! -f "$DMG" ] || [ -L "$DMG" ]; then
    echo "The production DMG must be a regular, non-symlink file." >&2
    exit 1
fi
if [ ! -f "$APPLE_KEY" ] || [ -L "$APPLE_KEY" ]; then
    echo "APPLE_API_KEY must be a regular, non-symlink file." >&2
    exit 1
fi
if ! [[ "$APPLE_KEY_ID" =~ ^[A-Z0-9]{10}$ ]]; then
    echo "APPLE_API_KEY_ID must be a 10-character App Store Connect key ID." >&2
    exit 1
fi
if ! [[ "$APPLE_ISSUER" =~ ^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$ ]]; then
    echo "APPLE_API_ISSUER must be an App Store Connect issuer UUID." >&2
    exit 1
fi

/usr/bin/codesign --verify --strict --verbose=2 "$DMG"
/usr/bin/xcrun notarytool submit "$DMG" \
    --key "$APPLE_KEY" \
    --key-id "$APPLE_KEY_ID" \
    --issuer "$APPLE_ISSUER" \
    --wait
/usr/bin/xcrun stapler staple "$DMG"
/usr/bin/xcrun stapler validate "$DMG"
