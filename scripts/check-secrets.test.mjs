import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBannedNames, scanDiff } from "./check-secrets.mjs";

/** Build a staged-diff fragment for one file with the given added lines. */
const diff = (file, ...lines) =>
    [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, ...lines.map(l => `+${l}`)].join("\n");

test("catches the exact incident that motivated this guard: a Google cookie jar", () => {
    const f = scanDiff(
        diff(
            "packages/rcs-sidecar/spike/cookies.txt",
            ".google.com\tTRUE\t/\tTRUE\t0\t__Secure-3PSID\tg.a000_whXRwgpNx4AkRhJpMvutTqgagBNYbQBN"
        )
    );
    assert.ok(f.length > 0, "must block");
    // Both the banned filename and the cookie value should be reported.
    assert.ok(f.some(x => x.rule === "banned filename"));
    assert.ok(f.some(x => x.rule === "Google auth cookie"));
});

test("catches a PEM private key (the FCM service-account shape)", () => {
    const f = scanDiff(diff("packages/bbd/src/config.ts", 'const key = "-----BEGIN PRIVATE KEY-----";'));
    assert.equal(f.length, 1);
    assert.equal(f[0].rule, "PEM private key");
});

test("catches assigned tokens but NOT placeholders or env references", () => {
    assert.equal(scanDiff(diff("a.ts", 'api_token: "8Xk2mQvRt5NwPzL9aBcDeFgHiJkLmNoPqRsT"')).length, 1);
    // These are the shapes that appear all over a real config codebase and must not trip it.
    assert.equal(scanDiff(diff("a.ts", 'api_token: "{env.CF_API_TOKEN}"')).length, 0);
    assert.equal(scanDiff(diff("a.ts", 'api_token: "your-token-here-goes-in-this-slot"')).length, 0);
    assert.equal(scanDiff(diff("a.ts", 'api_token: "${process.env.TOKEN}"')).length, 0);
    assert.equal(scanDiff(diff("a.ts", 'password: "REDACTED-REDACTED-REDACTED-REDACTED"')).length, 0);
});

test("does not fire on code that merely NAMES secret keys — the whole codebase does this", () => {
    // config/sanitize.ts, the audit reports and the tests all list these names legitimately.
    const lines = [
        'const SECRETS = ["password", "cloudflareDdnsApiToken", "messageBackupSmbPassword"];',
        "// strips SID, HSID, SSID, APISID, SAPISID, __Secure-1PSID and OSID",
        "assert.equal(data.password, undefined);"
    ];
    assert.deepEqual(scanDiff(diff("packages/bbd/src/config/sanitize.ts", ...lines)), []);
});

test("incident reports are scanned rather than blanket allowlisted", () => {
    const f = scanDiff(
        diff("SECURITY_AUDIT_2026-07-30.md", "leaked cookie set: __Secure-3PSID=g.a000_examplevaluehere123456")
    );
    assert.equal(f.length, 1);
    assert.equal(f[0].rule, "Google auth cookie");
});

test("allows the exact Keychain integration fixture without exempting neighboring tests", () => {
    const fixtureLine = ['const value = "-----BEGIN ', 'PRIVATE KEY-----";'].join("");
    assert.deepEqual(scanDiff(diff("packages/bbd/test/secretStore.keychain.integration.ts", fixtureLine)), []);
    assert.equal(scanDiff(diff("packages/bbd/test/unreviewed.keychain.integration.ts", fixtureLine)).length, 1);
});

test("ignores removed lines and unstaged context — only ADDED lines count", () => {
    const privateKeyHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const d = [
        "diff --git a/x.txt b/x.txt",
        "--- a/x.txt",
        "+++ b/x.txt",
        privateKeyHeader, // a REMOVED line (leading '-'), not an addition
        ` ${privateKeyHeader}` // context line
    ].join("\n");
    assert.deepEqual(scanDiff(d), []);
});

test("blocks banned filenames even when the content looks innocuous", () => {
    const f = scanDiff(diff("packages/server/.env", "PORT=1234"));
    assert.ok(f.some(x => x.rule === "banned filename"));
});

// Gator's own state files. The RCS bridge saves the Google sign-in cookies as JSON in
// rcs-session.json, and the app keeps messages and credentials in SQLite databases.
// Every secret-shaped value below is built at run time, so this file never holds one.

/** A fake 32-character value, built at run time. */
const fakeValue = () => ["Ab", "9z"].join("") + "k".repeat(28);

/** A fake AWS-shaped access key id, built at run time. */
const fakeAwsKey = () => ["AK", "IA"].join("") + "Q".repeat(16);

test("catches the JSON cookie map that the RCS bridge saves in rcs-session.json", () => {
    const cookies = { SAPISID: fakeValue(), "__Secure-1PSID": fakeValue() };
    const compact = JSON.stringify({ cookies });
    const pretty = JSON.stringify({ cookies }, null, 2);
    for (const [shape, content] of Object.entries({ compact, pretty })) {
        const rules = scanDiff(diff("state/rcs-session.json", ...content.split("\n"))).map(x => x.rule);
        assert.ok(rules.includes("Google auth cookie"), `${shape} JSON cookie map`);
    }
});

test("catches a password saved under a quoted JSON key", () => {
    const rules = scanDiff(diff("state/settings.json", `"password": "${fakeValue()}"`)).map(x => x.rule);
    assert.deepEqual(rules, ["generic assigned secret"]);
});

test("a placeholder word elsewhere on a one-line JSON record does not hide a password", () => {
    // Compact JSON puts every field on one line, so only the matched key and value may make it a placeholder.
    const line = `{"password":"${fakeValue()}","site":"https://gator.example.com","note":"call your mom"}`;
    assert.deepEqual(scanDiff(diff("state/settings.json", line)).map(x => x.rule), ["generic assigned secret"]);
});

test("does not fire on code that maps a cookie name to a variable", () => {
    assert.deepEqual(scanDiff(diff("packages/bbd/src/rcs/cookies.ts", '{"SID": someVariableName1234567890}')), []);
});

test("blocks Gator state, key and evidence files by name, whatever they contain", () => {
    const banned = [
        "state/config.db",
        "state/config.db-wal",
        "state/rcs.db",
        "a/rcs-session.json",
        "evidence/x-private.json",
        "certs/cert.p12",
        "my dir/key.pem",
        "café/session.json",
        "FindMyKeys/k.plist"
    ];
    assert.deepEqual(
        findBannedNames(banned),
        banned.map(file => ({ file, rule: "banned filename", sample: file }))
    );
    // A source file that only mentions cookies in its name is fine.
    assert.deepEqual(findBannedNames(["packages/bbd/src/rcs/firefoxCookies.ts"]), []);
});

test("scans every added line, even when it cannot tell which file the line belongs to", () => {
    const where = d => scanDiff(d).map(x => `${x.file}: ${x.rule}`);
    const leak = `+const id = "${fakeAwsKey()}";`;
    // By default git quotes a non-ASCII name such as café/leak.js, and a quoted name is not parsed.
    assert.deepEqual(where(['+++ "b/caf\\303\\251/leak.js"', leak].join("\n")), [
        "(unreadable file name): AWS access key id"
    ]);
    // An added line that comes before any file header.
    assert.deepEqual(where(leak), ["(unknown file): AWS access key id"]);
    // Added content that itself starts with "++ " looks like a header, and is still scanned.
    assert.deepEqual(where(`+++ ${fakeAwsKey()}`), ["(unreadable file name): AWS access key id"]);
    // git adds a tab after a name that contains a space; the tab is not part of the name.
    assert.deepEqual(where("+++ b/my dir/key.pem\t\n+harmless"), ["my dir/key.pem: banned filename"]);
});

// The tests below run the real hook script (main()) in throwaway git repositories.

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Environment for git in these tests. It ignores this machine's global and system git settings,
 * and drops inherited GIT_* variables (git sets some while it runs a hook), so git can only see
 * the throwaway repository.
 */
function isolatedGitEnv() {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

/**
 * Runs scripts/check-secrets.mjs the way .husky/pre-commit does, inside a throwaway repository,
 * and returns its exit code (0 = commit allowed, 1 = blocked). `config` holds the developer's
 * personal git settings for the case, and `files` maps each path to its content; all of it is staged.
 */
function runGuard({ config = {}, files = {}, gitRepository = true } = {}) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "gator-secret-guard-"));
    const env = isolatedGitEnv();
    const git = (...args) => assert.equal(spawnSync("git", args, { cwd: folder, env }).status, 0, `git ${args[0]}`);
    try {
        for (const [name, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
            fs.writeFileSync(path.join(folder, name), content);
        }
        if (gitRepository) {
            git("init", "-q");
            for (const [key, value] of Object.entries(config)) git("config", key, value);
            // --force stages the files even if this machine's personal ignore file would skip them.
            git("add", "-A", "--force");
        }
        const guard = path.join(repositoryRoot, "scripts/check-secrets.mjs");
        return spawnSync(process.execPath, [guard], { cwd: folder, env, encoding: "utf8" }).status;
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
}

test("the real hook blocks a staged key whatever the developer's own diff settings are", () => {
    // Over 1 KiB, so that core.bigFileThreshold=1k below makes git treat leak.js as a binary file.
    const leak = `const id = "${fakeAwsKey()}";\n` + "// filler\n".repeat(150);
    const personalSettings = [
        {},
        { "diff.noprefix": "true" },
        { "diff.mnemonicPrefix": "true" },
        { "diff.external": "/usr/bin/true" },
        { "core.bigFileThreshold": "1k" }
    ];
    for (const config of personalSettings) {
        assert.equal(runGuard({ config, files: { "leak.js": leak } }), 1, JSON.stringify(config));
    }
    // By default git quotes a non-ASCII folder name in the diff.
    assert.equal(runGuard({ files: { "café/leak.js": leak } }), 1, "café/leak.js");
    // A -diff attribute also makes git treat a text file as binary.
    assert.equal(runGuard({ files: { ".gitattributes": "* -diff\n", "leak.js": leak } }), 1, ".gitattributes * -diff");
});

test("the real hook blocks state databases, even binary or empty ones, and key files whose path has a space", () => {
    // A SQLite database is binary (it contains NUL bytes).
    const binary = Buffer.from([0x53, 0x51, 0x4c, 0x00, 0xff, 0x00]);
    assert.equal(runGuard({ files: { "state/config.db": binary } }), 1, "state/config.db");
    assert.equal(runGuard({ files: { "state/rcs.db": binary } }), 1, "state/rcs.db");
    // An empty file has no "+++" line in the diff, so only the separate list of staged names catches it.
    assert.equal(runGuard({ files: { "state/config.db-wal": "" } }), 1, "empty state/config.db-wal");
    assert.equal(runGuard({ files: { "my dir/key.pem": "not a real key\n" } }), 1, "my dir/key.pem");
});

test("the real hook allows a clean commit, and blocks when git cannot read the staged changes", () => {
    assert.equal(runGuard(), 0, "nothing staged");
    assert.equal(runGuard({ files: { "README.md": "# Hello\n" } }), 0, "clean README.md");
    // Binary files are scanned as text too, and an ordinary one must still pass.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    assert.equal(runGuard({ files: { "logo.png": png } }), 0, "binary logo.png");
    // Outside a git repository git fails, so nothing can be checked and the commit must not go ahead.
    assert.equal(runGuard({ gitRepository: false, files: { "README.md": "# Hello\n" } }), 1, "not a repository");
});

test("the root .gitignore ignores copied Gator app state", () => {
    const stateFiles = [
        "state/rcs-session.json",
        "state/config.db",
        "state/config.db-wal",
        "x/FindMyKeys/k",
        "notes-private.json"
    ];
    for (const name of stateFiles) {
        // core.excludesFile=/dev/null: only the repository's own rules count, not this machine's.
        const args = ["-c", "core.excludesFile=/dev/null", "check-ignore", "-q", "--no-index", name];
        const result = spawnSync("git", args, { cwd: repositoryRoot, env: isolatedGitEnv() });
        assert.equal(result.status, 0, `${name} must be ignored`);
    }
});
