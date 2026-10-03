import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceAt = relative => fs.readFileSync(path.join(repositoryRoot, relative), "utf8");
const runbookPath = path.join(repositoryRoot, "docs/OPERATOR_RUNBOOK.md");
const runbook = fs.readFileSync(runbookPath, "utf8");

const documentedFiles = [
    "README.md",
    "docs/OPERATOR_RUNBOOK.md",
    "docs/PROD_OPS.md",
    "docs/RCS_RUNBOOK.md",
    "docs/MESSAGE_BACKUP.md"
];

const headingAnchor = heading => heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");

test("operator documentation has no broken repository-local links", () => {
    for (const relative of documentedFiles) {
        const file = path.join(repositoryRoot, relative);
        const source = fs.readFileSync(file, "utf8");
        const prose = source.replace(/```[\s\S]*?```/g, "");
        const targets = [...prose.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map(match => match[1]);

        for (const target of targets) {
            if (/^(?:https?:\/\/|mailto:|#)/.test(target)) continue;
            const [withoutAnchor, anchor] = target.split("#", 2);
            const resolved = path.resolve(path.dirname(file), withoutAnchor);
            assert.ok(
                fs.existsSync(resolved),
                `${relative} link target does not exist: ${target}`
            );
            if (anchor && resolved.endsWith(".md")) {
                const headings = fs.readFileSync(resolved, "utf8")
                    .split("\n")
                    .filter(line => /^#{1,6}\s+/.test(line))
                    .map(line => headingAnchor(line.replace(/^#{1,6}\s+/, "")));
                assert.ok(headings.includes(anchor), `${relative} link anchor does not exist: ${target}`);
            }
        }
    }
});

test("release guidance remains aligned with the fail-closed package configuration", () => {
    const rootPackage = JSON.parse(sourceAt("package.json"));
    const serverPackage = JSON.parse(sourceAt("packages/server/package.json"));
    const builderConfig = sourceAt("packages/server/scripts/electron-builder-config.js");

    assert.equal(rootPackage.scripts.release, "node ./scripts/release-disabled.mjs");
    assert.equal(rootPackage.scripts["release-server"], "node ./scripts/release-disabled.mjs");
    assert.equal(serverPackage.scripts.release, "node ../../scripts/release-disabled.mjs");
    assert.match(
        sourceAt("scripts/release-disabled.mjs"),
        /Local release commands intentionally cannot sign, notarize, or publish/
    );
    assert.match(builderConfig, /"afterSign": "\.\/scripts\/adhoc-sign\.js"/);
    assert.match(builderConfig, /"notarize": false/);

    assert.match(runbook, /Production release work remains \*\*paused\*\*/);
    assert.match(runbook, /upload manually as a separate owner action/);
    assert.match(runbook, /attestations and draft-release workflows are optional/);
    assert.match(
        runbook,
        /nonpublishing `package:smoke` path twice.*explicit ad-hoc identity with `--publish never`/s
    );
    assert.match(
        runbook,
        /`npm run package:smoke` is an ad-hoc local verification artifact and must never be passed to the\s+trusted installer/
    );
    assert.match(runbook, /does not establish production trust/);
    assert.match(runbook, /Developer ID signatures/);
    assert.match(runbook, /Apple notarization and stapling/);
    assert.match(runbook, /Gatekeeper assessment on a clean Mac/);
    assert.doesNotMatch(runbook, /xattr\s+-dr\s+com\.apple\.quarantine/);
    assert.doesNotMatch(sourceAt("README.md"), /xattr\s+-dr\s+com\.apple\.quarantine/);
});

test("operator runbook covers the repository-controlled recovery and incident boundaries", () => {
    const requiredHeadings = [
        "## Install, upgrade, and rollback boundary",
        "## Offline application-state backup",
        "## Restore or rollback application state",
        "## Built-in self-signed TLS certificate compatibility",
        "## Find My key backup and compatibility",
        "## Password rotation and device revocation",
        "## macOS Keychain failure",
        "## Disable public exposure",
        "## Collect and redact logs safely",
        "## Incident-response checklist",
        "## Release verification checklist"
    ];
    for (const heading of requiredHeadings) assert.match(runbook, new RegExp(`^${heading}$`, "m"));

    assert.match(runbook, /# Expected exact body: \{"status":200,"message":"Success","data":\{"pong":true\}\}/);
    assert.doesNotMatch(runbook, /# Expected exact body: \{"pong":true\}/);

    assert.match(sourceAt("packages/server/src/main.ts"), /app\.setPath\("userData", path\.join\(app\.getPath\("appData"\), "gator-server"\)\)/);
    const backendSource = sourceAt("packages/bbd/src/backend.ts");
    assert.match(backendSource, /backupExcluder\?: BackupExcluder/);
    assert.match(
        backendSource,
        /if \(options\.backupExcluder\) \{\s*await foundationPreparation\.runBackupExclusion\(\)/
    );
    assert.match(
        sourceAt("packages/bbd/src/bootstrap/composeBackendFoundation.ts"),
        /runBackupExclusion:\s*\(\) =>\s*runtimeOptions\.backupExcluder!\(environment\.backupExclusionRoots, logger\)/
    );
    for (const entrypoint of ["packages/bbd/src/main.ts", "packages/bbd/src/daemon-entry.ts"]) {
        assert.match(sourceAt(entrypoint), /backupExcluder:\s*excludeFromBackups/);
    }
    assert.match(runbook, /ordinary sticky `tmutil addexclusion` exclusions/);
    assert.match(runbook, /FindMyKeys/);
    assert.match(
        runbook,
        /Attachment staging remains isolated under the exact `bluebubbles-helper\/uploads\/gator-server` child/
    );
    assert.match(sourceAt("packages/bbd/src/data/config-db/VaultedConfigStore.ts"), /type = "secret_storage_unavailable"/);
    assert.match(sourceAt("packages/ui/src/app/layouts/devices/DevicesLayout.tsx"), />\s*Clear notification registrations\s*</);
    assert.match(sourceAt("packages/ui/src/app/components/fields/TlsField.tsx"), /Serve HTTPS \(TLS\) for remote clients/);
    assert.match(
        sourceAt("packages/ui/src/app/components/fields/ProxySetupField.tsx"),
        /<option value='lan-url' disabled=\{!canSelectLan\}>LAN URL<\/option>/
    );
    assert.match(
        sourceAt("packages/bbd/src/core/logger.ts"),
        /high-risk call sites should log reviewed metadata[\s\S]*interpolated strings and Error stacks are sanitized/i
    );

    assert.match(runbook, /Restart Gator to close sockets/);
    assert.match(
        runbook,
        /The \*\*Remove notification registration\*\* action beside one device removes only that saved push target;\s*\*\*Devices → Manage → Clear notification registrations\*\* removes every saved push-notification registration\. Neither\s+action revokes scoped API access/
    );
    assert.match(sourceAt("docs/MESSAGE_BACKUP.md"), /Never overwrite Apple's live `~\/Library\/Messages\/chat\.db`/);
    assert.match(runbook, /same macOS account with the matching Keychain/);
    assert.match(runbook, /self-signed-material\.json/);
    assert.match(runbook, /`certs` directory.*0700.*self-signed-material\.json.*0600/is);
    assert.match(runbook, /certificate and private key publish\s+together in one record/i);
    assert.match(
        runbook,
        /self-signed certificate covers.*localhost.*127\.0\.0\.1.*configured TLS domain.*server-address host/is
    );
    assert.match(runbook, /reused only.*self-signed.*currently valid.*more than 30 days.*required identit/is);
    assert.match(runbook, /SAN set exactly matches.*required identities.*no additional identities/is);
    assert.match(runbook, /older LibreSSL.*SAN-capable.*never persists a CN-only certificate/is);
    assert.match(runbook, /rotation changes the certificate fingerprint.*trust/is);
    assert.match(
        runbook,
        /self-signed identity and expiry checks run only when startup or fallback acquires certificate\s+material.*no live self-signed renewal timer/is
    );
    assert.match(runbook, /self-signed record is authoritative/i);
    assert.match(runbook, /only when\s+that\s+record is absent.*`key\.pem`.*`cert\.pem`/is);
    assert.match(runbook, /ordinary reuse does not\s+create the self-signed record/i);
    assert.match(runbook, /does not\s+(?:rewrite\s+or delete|delete\s+or rewrite)\s+the legacy PEM files/i);
    assert.match(runbook, /stop Gator.*back up and restore the matching whole `certs` directory/is);
    assert.match(runbook, /raw PEM.*JSON.*not encryption/is);
    assert.match(runbook, /self-signed TLS owns.*`self-signed-material\.json`/is);
    assert.match(
        runbook,
        /ACME owns.*`acme-account\.pem`.*`le-material\.json`.*legacy `le-key\.pem`.*`le-cert\.pem`/is
    );
    assert.match(runbook, /same `certs` directory.*same stopped whole-directory backup/is);
    assert.match(runbook, /self-signed generation\s+does not rewrite.*ACME-named files/is);
    assert.match(
        runbook,
        /only configured custom certificate paths may live\s+outside Gator state and require a separate matching backup/is
    );
    assert.match(runbook, /older version.*stale legacy PEM files.*trust/is);
    assert.match(runbook, /findmy-material\.json/);
    assert.match(runbook, /record is authoritative/i);
    assert.match(runbook, /only when\s+that record is absent/i);
    assert.match(runbook, /directory.*0700.*findmy-material\.json.*0600/is);
    assert.match(runbook, /all three stored values publish together in one record/i);
    assert.match(runbook, /ordinary reads do not create the record/i);
    assert.match(runbook, /does not\s+(?:rewrite\s+or delete|delete\s+or rewrite)\s+legacy key contents/i);
    assert.match(runbook, /stop Gator.*back up and restore the matching whole `FindMyKeys` directory/is);
    assert.match(runbook, /canonical padded base64/i);
    assert.match(runbook, /base64 is an encoding, not encryption/i);
    assert.match(runbook, /older version.*stale legacy files/is);
    assert.match(runbook, /LAN URL intentionally binds the plain HTTP listener/);
    assert.match(runbook, /Clear Logs.*stored client error reports/s);
});

test("the historical watchdog is quarantined and cannot be mistaken for an installable template", () => {
    const relative = "docs/ops/gator-watchdog.sh";
    const watchdogPath = path.join(repositoryRoot, relative);
    const watchdog = sourceAt(relative);
    const mode = fs.statSync(watchdogPath).mode & 0o777;

    assert.equal(mode & 0o111, 0, "the quarantine marker must not be executable");
    assert.match(watchdog, /HISTORICAL INCIDENT EVIDENCE — NOT AN INSTALLABLE WATCHDOG/);
    assert.match(watchdog, /performs no monitoring or recovery/);
    assert.match(watchdog, /^exit 64$/m);
    assert.doesNotMatch(watchdog, /\b(?:pkill|pgrep|lsof|xargs|curl|sqlite3|osascript)\b/);

    assert.match(runbook, /Do not copy, install, source, or derive a watchdog from that file/);
    assert.match(runbook, /enabled or configured it; a disabled service is\s+optional/is);
    assert.match(runbook, /Failure of an enabled service is an incident/);
    assert.doesNotMatch(runbook, /Before installing a derived copy/);
    assert.doesNotMatch(sourceAt("docs/PROD_OPS.md"), /versioned copy: `docs\/ops\/gator-watchdog\.sh`/);
});

test("canonical runbook uses synthetic examples and legacy docs point to it", () => {
    assert.doesNotMatch(runbook, /munkledata|bubbles@|192\.168\.1\.11|100\.88\.163\.43/i);
    assert.match(runbook, /\/Volumes\/ExampleBackup/);
    assert.match(runbook, /\/path\/to\/Gator\.app/);

    assert.match(sourceAt("README.md"), /\[operator and release runbook\]\(docs\/OPERATOR_RUNBOOK\.md\)/);
    assert.match(sourceAt("docs/PROD_OPS.md"), /Historical, host-specific record/);
    assert.match(sourceAt("docs/PROD_OPS.md"), /\[OPERATOR_RUNBOOK\.md\]\(OPERATOR_RUNBOOK\.md\)/);
    assert.match(sourceAt("docs/RCS_RUNBOOK.md"), /\[operator runbook\]\(OPERATOR_RUNBOOK\.md\)/);
    assert.match(sourceAt("docs/MESSAGE_BACKUP.md"), /not a backup of Gator settings, credentials, RCS state, or/);
});
