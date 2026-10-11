#!/bin/bash
# Usage: bash rollback.sh <version being backed out>
# Runs ON the production Mac, as described in docs/PROD_OPS.md section 0, ONLY if that version has
# to be backed out. Quits it, keeps it aside as failed-<version>.app, puts the kept app back and
# opens it. The state folder is left alone.
set -eu
VERSION="${1:?pass the version being backed out, e.g. 2.0.17}"
if ! [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "refusing: '$VERSION' is not a version like 2.0.17"
    exit 1
fi
D="$HOME/.gator-deploy-$VERSION"
APP=/Applications/Gator.app
# A wrong version would pick another deploy folder and put back an even older app.
installed="$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' \
    "$APP/Contents/Resources/gator-build-metadata.json" 2>/dev/null || true)"
[ "$installed" = "$VERSION" ] || { echo "refusing: $APP is version '$installed', not $VERSION (pass the version being backed out)"; exit 1; }
[ -d "$D/rollback/Gator.app" ] || { echo "refusing: the kept app is not at $D/rollback/Gator.app"; exit 1; }
[ ! -e "$D/failed-$VERSION.app" ] || { echo "refusing: $D/failed-$VERSION.app already exists"; exit 1; }

MAIN="$(ps -axww -o pid=,comm= | awk '$2 == "/Applications/Gator.app/Contents/MacOS/Gator" {print $1}')"
if [ -n "$MAIN" ]; then
    kill -TERM $MAIN
    for i in $(seq 1 90); do
        ps -axww -o comm= | grep -qF '/Applications/Gator.app/' || break
        sleep 1
    done
fi
if ps -axww -o comm= | grep -qF '/Applications/Gator.app/'; then
    echo "refusing: Gator did not exit"
    exit 1
fi
mv "$APP" "$D/failed-$VERSION.app"
mv "$D/rollback/Gator.app" "$APP"
codesign --verify --deep --strict "$APP"
echo "restored: $(/usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["version"], d["commit"][:12])' "$APP/Contents/Resources/gator-build-metadata.json")"
open "$APP"
