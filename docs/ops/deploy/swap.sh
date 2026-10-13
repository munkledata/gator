#!/bin/bash
# Usage: bash swap.sh <version> <release commit>
# Runs ON the production Mac after stop.sh, as described in docs/PROD_OPS.md section 0. Checks the
# staged app, moves the old app aside (kept for rollback), moves the staged app into place,
# verifies it, and opens it. Both moves are renames on one volume.
set -eu
VERSION="${1:?pass the version, e.g. 2.0.17}"
COMMIT="${2:?pass the release commit}"
if ! [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "refusing: '$VERSION' is not a version like 2.0.17"
    exit 1
fi
if ! [[ $COMMIT =~ ^[0-9a-f]{8,40}$ ]]; then
    echo "refusing: '$COMMIT' is not a commit hash (8 to 40 lowercase hex characters)"
    exit 1
fi
D="$HOME/.gator-deploy-$VERSION"
APP=/Applications/Gator.app

if ps -axww -o comm= | grep -qF '/Applications/Gator.app/'; then
    echo "refusing: Gator is still running"
    exit 1
fi
if lsof -nP -iTCP:1235 -iTCP:8099 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "refusing: something still listens on 1235 or 8099"
    exit 1
fi
[ -d "$D/stage/Gator.app" ] || { echo "refusing: nothing staged"; exit 1; }
[ ! -e "$D/rollback" ] || { echo "refusing: $D/rollback already exists"; exit 1; }

# Check the staged app before anything moves, so a broken or wrong build never replaces the old app.
# python3 -I ignores Python settings in the environment and files in the current folder.
codesign --verify --deep --strict "$D/stage/Gator.app" || { echo "refusing: the staged app's signature does not verify"; exit 1; }
/usr/bin/python3 -I - "$D/stage/Gator.app" "$VERSION" "$COMMIT" <<'EOF'
import json, sys
app, version, commit = sys.argv[1:]
try:
    d = json.load(open(app + "/Contents/Resources/gator-build-metadata.json"))
    ok = d["version"] == version and d["commit"].startswith(commit) and d["sourceDirty"] is False
except Exception as error:
    print("refusing: cannot read the staged app's build metadata:", repr(error))
    sys.exit(1)
if not ok:
    print("refusing: the staged app is", d.get("version"), str(d.get("commit"))[:12],
          "with sourceDirty", d.get("sourceDirty"), "- expected", version, commit)
    sys.exit(1)
print("staged:", d["version"], d["commit"][:12])
EOF

# macOS keeps privacy grants (Contacts, Automation) for an app's designated requirement. Refuse a
# build that would silently lose them, unless GATOR_ALLOW_SIGNATURE_CHANGE=yes is set on purpose
# (docs/PROD_OPS.md step 8).
if [ "${GATOR_ALLOW_SIGNATURE_CHANGE:-}" = yes ]; then
    echo "warning: GATOR_ALLOW_SIGNATURE_CHANGE=yes, so the signing checks are skipped; Contacts and Automation grants may stop working"
else
    codesign --verify -R='identifier "com.gator.server" and anchor apple generic and certificate leaf[subject.OU] = "L7FS2LN3TW"' "$D/stage/Gator.app" ||
        { echo "refusing: the staged app is not signed with the owner's Apple Development certificate (team L7FS2LN3TW)"; exit 1; }
    installed_requirement="$(codesign -d -r- "$APP" 2>/dev/null || true)"
    staged_requirement="$(codesign -d -r- "$D/stage/Gator.app" 2>/dev/null || true)"
    # An ad-hoc installed app has no lasting grant to keep, as at the first signed deploy. An installed
    # app whose requirement cannot be read is refused, so a damaged app cannot hide a changed requirement.
    case "$installed_requirement" in
        "")
            echo "refusing: cannot read the installed app's designated requirement; set GATOR_ALLOW_SIGNATURE_CHANGE=yes only if losing its privacy grants is intended"
            exit 1
            ;;
        "# designated => cdhash"*) ;;
        *)
            [ "$installed_requirement" = "$staged_requirement" ] ||
                { echo "refusing: the staged app's designated requirement differs from the installed app's, so macOS would drop Gator's privacy grants"; exit 1; }
            ;;
    esac
fi

mkdir -m 700 "$D/rollback"
mv "$APP" "$D/rollback/Gator.app"
if ! mv "$D/stage/Gator.app" "$APP"; then
    mv "$D/rollback/Gator.app" "$APP"
    echo "swap failed; the old app is back in place (not opened)"
    exit 1
fi

codesign --verify --deep --strict "$APP"
/usr/bin/python3 -I - "$APP" "$VERSION" "$COMMIT" <<'EOF'
import json, sys
app, version, commit = sys.argv[1:]
d = json.load(open(app + "/Contents/Resources/gator-build-metadata.json"))
assert d["version"] == version and d["commit"].startswith(commit) and d["sourceDirty"] is False, d
print("installed:", d["version"], d["commit"][:12])
EOF
old="$(/usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["version"], d["commit"][:12])' "$D/rollback/Gator.app/Contents/Resources/gator-build-metadata.json")"
echo "kept for rollback: $old at ~/.gator-deploy-$VERSION/rollback/Gator.app"

echo "opening at $(date -u +%FT%TZ)"
open "$APP"
