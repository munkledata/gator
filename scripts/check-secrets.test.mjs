import { test } from "node:test";
import assert from "node:assert/strict";
import { scanDiff } from "./check-secrets.mjs";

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
