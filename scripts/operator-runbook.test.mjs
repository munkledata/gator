import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
        "## Grant macOS Contacts permission",
        "### One-time AMFI-on window for privacy grants",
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
});

// The fenced bash blocks of the runbook that check Gator is stopped: the text between a ```bash
// line and the next ``` line, when it defines assert_gator_stopped.
const stopCheckBlocks = [...runbook.matchAll(/^```bash\n([\s\S]*?)^```$/gm)]
    .map(match => match[1])
    .filter(block => block.includes("assert_gator_stopped() {"));

test("every runbook block that checks Gator is stopped parses and never opens the live databases", () => {
    // The backup, restore and undo-restore blocks.
    assert.equal(stopCheckBlocks.length, 3);
    for (const block of stopCheckBlocks) {
        const syntax = spawnSync("/bin/bash", ["-n"], { input: block, encoding: "utf8" });
        assert.equal(syntax.status, 0, syntax.stderr);
        // Opening a live database, even read-only, can create -wal/-shm files that Spotlight then
        // opens, so the next stop check would fail. Database checks run only on copies.
        // Any spelling of the live folder counts: "$GATOR_STATE_DIR", "${GATOR_STATE_DIR}" or unquoted.
        assert.doesNotMatch(
            block,
            /verify_gator_databases\s+"?\$\{?GATOR_STATE_DIR\b/,
            "the block opens the live databases"
        );
        assert.ok(block.includes("  blocking_state_handles() {\n"), "the block must define blocking_state_handles");
    }
});

test("the open-handle filter skips only Spotlight's read-only handles", () => {
    const header = "COMMAND     PID   USER   FD   TYPE DEVICE SIZE/OFF     NODE NAME";
    // Fake lsof output that must not stop a backup.
    const skipped = ["", `${header}\nmdworker_ 501 owner    3r   REG   1,15        2 7 /state/DIPS-shm\n`];
    // Fake lsof output that must stop it, with the text the printed line must contain.
    const printed = [
        ["mdworker_ 501 owner 3u REG 1,15 2 7 /state/DIPS-shm\n", "/state/DIPS-shm"], // Spotlight with write access
        ["Gator 502 owner 9r REG 1,15 2 7 /state/config.db\n", "/state/config.db"], // any other reader
        ["mdworker 503 owner cwd DIR 1,15 64 7 /state\n", "/state"], // not a numbered read-only descriptor
        ["lsof: WARNING: can't stat() smbfs file system /Volumes/x\n", "WARNING"] // an lsof warning
    ];
    assert.equal(stopCheckBlocks.length, 3);
    for (const block of stopCheckBlocks) {
        // Run the block's own filter function, from its first line through its closing brace.
        const lines = block.split("\n");
        const start = lines.indexOf("  blocking_state_handles() {");
        const end = lines.indexOf("  }", start);
        assert.ok(start >= 0 && end > start, "the block must define blocking_state_handles");
        const definition = lines.slice(start, end + 1).join("\n");
        const filter = input =>
            spawnSync("/bin/bash", ["-c", `${definition}\nblocking_state_handles`], { input, encoding: "utf8" });

        for (const input of skipped) {
            const result = filter(input);
            assert.equal(result.status, 0, result.stderr);
            assert.equal(result.stdout, "", `must skip: ${input}`);
        }
        for (const [input, expected] of printed) {
            const result = filter(input);
            assert.equal(result.status, 0, result.stderr);
            assert.ok(result.stdout.includes(expected), `must print: ${input}`);
        }
    }
});

test("each block's stop check passes when only Spotlight reads the state and stops for anything else", () => {
    const header = "COMMAND     PID   USER   FD   TYPE DEVICE SIZE/OFF     NODE NAME\n";
    const spotlightRead = "mdworker_ 501 owner    3r   REG   1,15        2 7 /state/DIPS-shm\n";
    const gatorWrite = "Gator 502 owner 9u REG 1,15 2 7 /state/config.db\n";
    // Fake lsof output and exit status that must let the block go on.
    const passing = [
        ["", 1], // nothing is open
        [header + spotlightRead, 1] // lsof also exits 1 when it lists open files: the 2026-10-10 failure
    ];
    // Fake lsof output and exit status that must stop the block, with the error it must print.
    const stopping = [
        [gatorWrite, 1, "Gator state still has an open handle"],
        [spotlightRead + gatorWrite, 0, "Gator state still has an open handle"],
        ["", 2, "The state-handle check itself failed"] // lsof itself failed
    ];
    assert.equal(stopCheckBlocks.length, 3);
    for (const block of stopCheckBlocks) {
        // Run the block's own assert_gator_stopped. Take every function the block defines (from a
        // "  name() {" line through the next "  }" line), with a fake pgrep that finds no Gator
        // process and a fake lsof that prints and exits as each case says.
        const functions = [...block.matchAll(/^ {2}\w+\(\) \{\n[\s\S]*?^ {2}\}$/gm)]
            .map(match => match[0])
            .join("\n")
            .replaceAll("/usr/bin/pgrep", "fake_pgrep")
            .replaceAll("/usr/sbin/lsof", "fake_lsof");
        const script = [
            "set -euo pipefail",
            "fake_pgrep() { return 1; }",
            'fake_lsof() { printf "%s" "$FAKE_LSOF_OUTPUT"; return "$FAKE_LSOF_STATUS"; }',
            functions,
            "assert_gator_stopped /nonexistent-gator-state"
        ].join("\n");
        const stopCheck = (output, status) =>
            spawnSync("/bin/bash", ["-c", script], {
                encoding: "utf8",
                env: { ...process.env, FAKE_LSOF_OUTPUT: output, FAKE_LSOF_STATUS: String(status) }
            });

        for (const [output, status] of passing) {
            const result = stopCheck(output, status);
            assert.equal(result.status, 0, `must pass (lsof exit ${status}): ${output}${result.stderr}`);
        }
        for (const [output, status, error] of stopping) {
            const result = stopCheck(output, status);
            assert.equal(result.status, 1, `must stop (lsof exit ${status}): ${output}`);
            assert.ok(result.stderr.includes(error), `must print "${error}": ${result.stderr}`);
        }
    }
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

    assert.doesNotMatch(runbook, /Before installing a derived copy/);
    assert.doesNotMatch(sourceAt("docs/PROD_OPS.md"), /versioned copy: `docs\/ops\/gator-watchdog\.sh`/);
    // PROD_OPS.md describes the host's reopen watchdog. It must send readers to the runbook's
    // watchdog rules, never suggest that the retired one can be turned back on after a small change.
    assert.doesNotMatch(sourceAt("docs/PROD_OPS.md"), /before turning the watchdog back on/);
    assert.match(sourceAt("docs/PROD_OPS.md"), /\]\(OPERATOR_RUNBOOK\.md#liveness-and-optional-watchdog-health\)/);
});

test("canonical runbook uses synthetic examples and legacy docs point to it", () => {
    assert.doesNotMatch(runbook, /munkledata|bubbles@|192\.168\.1\.11|100\.88\.163\.43/i);
    assert.match(runbook, /\/Volumes\/ExampleBackup/);
    assert.match(runbook, /\/path\/to\/Gator\.app/);

    assert.match(sourceAt("README.md"), /\[operator and release runbook\]\(docs\/OPERATOR_RUNBOOK\.md\)/);
    assert.match(sourceAt("docs/PROD_OPS.md"), /Historical, host-specific record/);
    assert.match(sourceAt("docs/PROD_OPS.md"), /\[OPERATOR_RUNBOOK\.md\]\(OPERATOR_RUNBOOK\.md\)/);
    assert.match(sourceAt("docs/RCS_RUNBOOK.md"), /\[operator runbook\]\(OPERATOR_RUNBOOK\.md\)/);
});
