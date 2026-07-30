import { test } from "node:test";
import assert from "node:assert/strict";
import { MacKeychainSecretStore, InMemorySecretStore, MAX_SECRET_BYTES } from "../src/data/config-db/SecretStore";

/**
 * A REAL multiline PEM. Note the double-quoted "\n" — the pre-existing round-trip test used
 * '...\\n...' inside single quotes, which is a literal backslash-n, so the test that existed to
 * prove "arbitrary bytes incl. special characters survive" contained no newline at all.
 */
const PEM_LINE = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
const realPem = (lines: number): string =>
    `-----BEGIN PRIVATE KEY-----\n${Array.from({ length: lines }, () => PEM_LINE).join("\n")}\n-----END PRIVATE KEY-----\n`;

test("InMemorySecretStore round-trips and reports availability", async () => {
    const s = new InMemorySecretStore();
    assert.equal(await s.available(), true);
    assert.equal(await s.get("a"), null);
    await s.set("a", "secret");
    assert.equal(await s.get("a"), "secret");
    await s.delete("a");
    assert.equal(await s.get("a"), null);

    const off = new InMemorySecretStore(false);
    assert.equal(await off.available(), false);
});

// Exercises the real macOS login Keychain via the `security` CLI. Uses a throwaway service so it
// never touches the production "bluebubbles-server" items, and cleans up after itself.
test(
    "MacKeychainSecretStore round-trips arbitrary bytes via the security CLI",
    { skip: process.platform !== "darwin" ? "macOS only" : false },
    async () => {
        const svc = `bbtest-${process.pid}-${process.hrtime.bigint()}`;
        const store = new MacKeychainSecretStore(svc);
        assert.equal(await store.available(), true);
        try {
            assert.equal(await store.get("acct"), null, "absent → null");

            const value = '{"private_key":"-----BEGIN PRIVATE KEY-----\\nXYZ==\\n","email":"a@b.com"}';
            await store.set("acct", value);
            assert.equal(await store.get("acct"), value, "exact round-trip incl. special chars");

            await store.set("acct", "updated"); // -U updates in place
            assert.equal(await store.get("acct"), "updated");
        } finally {
            await store.delete("acct");
            assert.equal(await store.get("acct"), null, "deleted");
        }
    }
);

// The bug this suite missed for months. `security` reads the -w value with getpass(3), which caps
// at _PASSWORD_LEN (128) and DISCARDS the rest — then exits 0, because both the "enter" and
// "retype" prompts read the same truncated 128 chars and therefore agree. Since we base64 first,
// the ceiling is 96 raw bytes. The old tests used 72- and 84-byte values, sitting just under the
// cliff, so a 1704-char FCM key was silently truncated in production while CI stayed green.
test(
    "MacKeychainSecretStore round-trips values right up to the getpass ceiling",
    { skip: process.platform !== "darwin" ? "macOS only" : false },
    async () => {
        const svc = `bbtest-${process.pid}-${process.hrtime.bigint()}`;
        const store = new MacKeychainSecretStore(svc);
        try {
            for (const size of [1, 72, MAX_SECRET_BYTES - 1, MAX_SECRET_BYTES]) {
                const value = "x".repeat(size);
                await store.set("acct", value);
                const got = await store.get("acct");
                assert.equal(got, value, `${size}-byte value must round-trip exactly`);
                assert.equal(got?.length, size, `${size}-byte value must not be truncated`);
            }
            // Real newlines specifically — the thing base64 encoding exists to protect.
            const multiline = "a\nb\nc\n".repeat(10).slice(0, MAX_SECRET_BYTES);
            await store.set("acct", multiline);
            assert.equal(await store.get("acct"), multiline, "embedded newlines survive");
        } finally {
            await store.delete("acct");
        }
    }
);

test(
    "MacKeychainSecretStore REFUSES an oversized secret instead of silently truncating it",
    { skip: process.platform !== "darwin" ? "macOS only" : false },
    async () => {
        const svc = `bbtest-${process.pid}-${process.hrtime.bigint()}`;
        const store = new MacKeychainSecretStore(svc);
        try {
            // One byte over the cliff is the minimal reproduction — it alone would have caught this.
            await assert.rejects(
                () => store.set("acct", "x".repeat(MAX_SECRET_BYTES + 1)),
                /too large for the macOS keychain/,
                "97 bytes must be rejected, not stored truncated"
            );
            // And the real shape of the production secret: a ~1.7 KB service-account key.
            const fcmKey = JSON.stringify({ private_key: realPem(24), client_email: "svc@proj.iam" });
            assert.ok(fcmKey.length > 1500, "fixture is representative of the real FCM key");
            await assert.rejects(() => store.set("acct", fcmKey), /too large for the macOS keychain/);
            // Nothing was written — a rejected write must not leave a truncated item behind.
            assert.equal(await store.get("acct"), null, "no partial item is created");
        } finally {
            await store.delete("acct");
        }
    }
);

test(
    "available() probes at the size boundary, so it cannot report healthy on a truncating keychain",
    { skip: process.platform !== "darwin" ? "macOS only" : false },
    async () => {
        const svc = `bbtest-${process.pid}-${process.hrtime.bigint()}`;
        const store = new MacKeychainSecretStore(svc);
        assert.equal(await store.available(), true);
        // The probe must clean up after itself — a leaked sentinel would be a (small) secret leak.
        assert.equal(await store.get("__bbd_probe__"), null, "probe item is removed");
    }
);
