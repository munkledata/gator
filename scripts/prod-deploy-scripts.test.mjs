import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The scripts that deploy a build to the production Mac (docs/PROD_OPS.md, section 0). These tests
// never let a script act: bash -n only reads a script, and every other call below stops at a check
// that comes before anything is stopped, moved or opened. HOME is an empty temporary folder, so no
// deploy folder can be found, and swap.sh and rollback.sh would still refuse even if an earlier check
// broke. The signing-guard test runs only swap.sh's guard block, with a fake codesign.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const deployDirectory = path.join(repositoryRoot, "docs/ops/deploy");
const temporaryHomes = [];

afterEach(() => {
    for (const home of temporaryHomes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function runScript(name, ...args) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "gator-deploy-test-"));
    temporaryHomes.push(home);
    return spawnSync("/bin/bash", [path.join(deployDirectory, name), ...args], {
        encoding: "utf8",
        env: { ...process.env, HOME: home },
        timeout: 30_000
    });
}

test("the deploy folder holds exactly the four scripts and each one parses", () => {
    const names = fs.readdirSync(deployDirectory).sort();
    assert.deepEqual(names, ["rollback.sh", "stop.sh", "swap.sh", "verify.sh"]);
    for (const name of names) {
        const syntax = spawnSync("/bin/bash", ["-n", path.join(deployDirectory, name)], { encoding: "utf8" });
        assert.equal(syntax.status, 0, `${name}: ${syntax.stderr}`);
    }
});

test("stop.sh refuses a process that is not Gator's main executable", () => {
    // The PID is this test's own process, which is not Gator, so nothing is signalled.
    const result = runScript("stop.sh", String(process.pid));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^refusing: PID /);
});

test("swap.sh and rollback.sh refuse a malformed version or commit before any other check", () => {
    const cases = [
        ["swap.sh", ["x;y", "abcdef12"], "x;y"],
        ["swap.sh", ["2.0.17", "not-hex"], "not-hex"],
        ["rollback.sh", ["x;y"], "x;y"]
    ];
    for (const [name, args, badValue] of cases) {
        const result = runScript(name, ...args);
        const call = `${name} ${args.join(" ")}`;
        assert.equal(result.status, 1, `${call}: ${result.stderr}`);
        // Only the argument check prints the bad value, so a later check cannot pass this test.
        assert.ok(result.stdout.startsWith(`refusing: '${badValue}'`), `${call}: ${result.stdout}`);
    }
});

test("swap.sh checks the staged app's signer and designated requirement before anything changes", () => {
    // Running swap.sh here stops long before these checks (at the argument check, or at "nothing
    // staged" with an empty HOME), so check where they sit in the file instead.
    const swap = fs.readFileSync(path.join(deployDirectory, "swap.sh"), "utf8");
    const firstChange = swap.indexOf('mkdir -m 700 "$D/rollback"');
    assert.ok(firstChange > 0 && firstChange < swap.indexOf('mv "$APP"'), "swap.sh must make rollback/ first");
    const guardLines = [
        '"${GATOR_ALLOW_SIGNATURE_CHANGE:-}" = yes',
        `codesign --verify -R='identifier "com.gator.server" and anchor apple generic and certificate leaf[subject.OU] = "L7FS2LN3TW"' "$D/stage/Gator.app" ||`,
        `{ echo "refusing: the staged app is not signed with the owner's Apple Development certificate (team L7FS2LN3TW)"; exit 1; }`,
        'installed_requirement="$(codesign -d -r- "$APP" 2>/dev/null || true)"',
        'staged_requirement="$(codesign -d -r- "$D/stage/Gator.app" 2>/dev/null || true)"',
        '[ "$installed_requirement" = "$staged_requirement" ] ||',
        `{ echo "refusing: the staged app's designated requirement differs from the installed app's, so macOS would drop Gator's privacy grants"; exit 1; }`,
        `echo "refusing: cannot read the installed app's designated requirement; set GATOR_ALLOW_SIGNATURE_CHANGE=yes only if losing its privacy grants is intended"`
    ];
    for (const line of guardLines) {
        const position = swap.indexOf(line);
        assert.ok(position > 0, `swap.sh must contain: ${line}`);
        assert.ok(position < firstChange, `swap.sh must run this before anything changes: ${line}`);
    }
});

test("swap.sh's signing guard refuses another signer or a changed requirement unless overridden", () => {
    // Run only the guard block, from its "if" line to its "fi" line. A bash function named codesign
    // replaces the real tool, so no app is read. It answers from the FAKE_* variables: FAKE_TEAM_OK
    // says whether the staged app passes the team requirement, and FAKE_INSTALLED and FAKE_STAGED are
    // what "codesign -d -r-" prints for each app (empty: codesign cannot read that app, or there is none).
    const swap = fs.readFileSync(path.join(deployDirectory, "swap.sh"), "utf8");
    const guard = /^if [^\n]*GATOR_ALLOW_SIGNATURE_CHANGE[\s\S]*?^fi$/m.exec(swap);
    assert.ok(guard, "swap.sh must have the signing guard block");
    const script = [
        "set -eu",
        "APP=/nonexistent/Applications/Gator.app",
        "D=/nonexistent/.gator-deploy-0.0.0",
        "codesign() {",
        '    if [ "$1" = --verify ]; then [ "$FAKE_TEAM_OK" = yes ]; return; fi',
        '    if [ "$3" = "$APP" ]; then requirement="$FAKE_INSTALLED"; else requirement="$FAKE_STAGED"; fi',
        '    [ -n "$requirement" ] || return 1',
        '    printf "%s\\n" "$requirement"',
        "}",
        guard[0],
        'echo "guard passed"'
    ].join("\n");
    const adhoc = '# designated => cdhash H"0123456789abcdef0123456789abcdef01234567"';
    const signed =
        'designated => identifier "com.gator.server" and anchor apple generic and certificate leaf[subject.CN] = "Apple Development: Example Person (ABCDE12345)" and certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */';
    const renamed = signed.replace("Example Person", "Another Name");
    const passed = /^guard passed\n$/;
    const wrongSigner = /^refusing: the staged app is not signed with the owner's Apple Development certificate/;
    const changed = /^refusing: the staged app's designated requirement differs from the installed app's/;
    const unreadable = /^refusing: cannot read the installed app's designated requirement/;
    const overridden =
        /^warning: GATOR_ALLOW_SIGNATURE_CHANGE=yes, so the signing checks are skipped[^\n]*\nguard passed\n$/;
    const cases = [
        // [what, GATOR_ALLOW_SIGNATURE_CHANGE, staged app passes the team check, installed, staged,
        //  exit status, output]
        ["installed app missing or unreadable", "", "yes", "", signed, 1, unreadable],
        ["first signed deploy over an ad-hoc app", "", "yes", adhoc, signed, 0, passed],
        ["same requirement", "", "yes", signed, signed, 0, passed],
        ["staged app has another signer", "", "no", signed, signed, 1, wrongSigner],
        ["staged app is ad-hoc", "", "no", adhoc, adhoc, 1, wrongSigner],
        ["requirement changed", "", "yes", signed, renamed, 1, changed],
        ["override skips both checks", "yes", "no", signed, adhoc, 0, overridden],
        ["override also passes an unreadable installed app", "yes", "no", "", adhoc, 0, overridden],
        ["only the exact word yes overrides", "YES", "no", signed, adhoc, 1, wrongSigner]
    ];
    for (const [what, override, teamOk, installed, staged, status, output] of cases) {
        const result = spawnSync("/bin/bash", ["-c", script], {
            encoding: "utf8",
            env: {
                PATH: process.env.PATH,
                GATOR_ALLOW_SIGNATURE_CHANGE: override,
                FAKE_TEAM_OK: teamOk,
                FAKE_INSTALLED: installed,
                FAKE_STAGED: staged
            }
        });
        assert.equal(result.status, status, `${what}: ${result.stdout}${result.stderr}`);
        assert.match(result.stdout, output, what);
    }
});

test("rollback.sh refuses when the installed app is not the version given", () => {
    // No real install is 0.0.0, so the script refuses before it stops anything. It only reads the
    // build metadata of /Applications/Gator.app, if that app exists.
    const result = runScript("rollback.sh", "0.0.0");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^refusing: \/Applications\/Gator\.app is version '[^']*', not 0\.0\.0/);
});

test("the deploy routine's command blocks hold no # notes", () => {
    // zsh, the macOS default shell, does not treat a pasted "# note" as a comment: it passes the
    // words on to the command, so "rm -rf <folder> # note" would also delete folders named "#" and
    // "note". Notes belong in the text around a block.
    const prodOps = fs.readFileSync(path.join(repositoryRoot, "docs/PROD_OPS.md"), "utf8");
    const start = prodOps.indexOf("\n## 0. ");
    const end = prodOps.indexOf("\n## 1. ", start);
    assert.ok(start >= 0 && end > start, "PROD_OPS.md must have sections 0 and 1");
    const lines = [...prodOps.slice(start, end).matchAll(/^```bash\n([\s\S]*?)^```$/gm)].flatMap(match =>
        match[1].split("\n")
    );
    assert.ok(lines.length > 0, "section 0 must have command blocks");
    for (const line of lines) assert.doesNotMatch(line, /(^|\s)#/);
});

test("the deploy routine builds with the signed profile and never resets privacy grants", () => {
    // Only section 0's ```bash blocks count, because they are what gets pasted. The text around
    // them may still name package:smoke for the emergency path and warn against tccutil reset.
    const prodOps = fs.readFileSync(path.join(repositoryRoot, "docs/PROD_OPS.md"), "utf8");
    const start = prodOps.indexOf("\n## 0. ");
    const end = prodOps.indexOf("\n## 1. ", start);
    const commands = [...prodOps.slice(start, end).matchAll(/^```bash\n([\s\S]*?)^```$/gm)]
        .map(match => match[1])
        .join("");
    // The certificate's SHA-1 is in capital letters with no spaces, set on the build line itself
    // (never exported), and caffeinate keeps the Mac awake for the whole signed build.
    assert.match(commands, /^GATOR_SIGN_ID=[0-9A-F]{40} caffeinate -i npm run package:local-signed$/m);
    for (const forbidden of ["npm run package:smoke", "GATOR_SIGNING_PROFILE=", "tccutil reset"]) {
        assert.ok(!commands.includes(forbidden), `section 0 command blocks must not contain ${forbidden}`);
    }
});
