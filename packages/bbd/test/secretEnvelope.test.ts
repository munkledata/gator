import { test } from "node:test";
import assert from "node:assert/strict";
import {
    wrap,
    unwrap,
    isEnvelope,
    generateDataKey,
    secretsEqual,
    DATA_KEY_BYTES
} from "../src/data/config-db/secretEnvelope";
import { MAX_SECRET_BYTES } from "../src/data/config-db/SecretStore";

const PEM_LINE = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
/** ~1.7 KB, matching the real FCM service-account key that could never fit in the keychain. */
const fcmServiceAccount = JSON.stringify({
    project_id: "bluegreengatorapps-35710",
    client_email: "firebase-adminsdk@example.iam.gserviceaccount.com",
    private_key: `-----BEGIN PRIVATE KEY-----\n${Array.from({ length: 24 }, () => PEM_LINE).join("\n")}\n-----END PRIVATE KEY-----\n`
});

test("the data key fits in the keychain — the whole point of the design", () => {
    const key = generateDataKey();
    assert.equal(Buffer.from(key, "base64").length, DATA_KEY_BYTES);
    assert.ok(
        key.length <= MAX_SECRET_BYTES,
        `data key is ${key.length} chars; must fit the ${MAX_SECRET_BYTES}-byte keychain ceiling`
    );
});

test("round-trips the real 1.7KB FCM service account that the keychain cannot hold", () => {
    const key = generateDataKey();
    assert.ok(fcmServiceAccount.length > 1500, "fixture is representative");
    const env = wrap(fcmServiceAccount, key);
    assert.equal(unwrap(env, key), fcmServiceAccount);
    // The plaintext must not be recoverable from the envelope by inspection.
    assert.ok(!env.includes("BEGIN PRIVATE KEY"), "envelope leaks no plaintext");
    assert.ok(!env.includes("bluegreengatorapps"), "envelope leaks no plaintext");
});

test("round-trips edge-case payloads: empty, unicode, embedded newlines, very large", () => {
    const key = generateDataKey();
    for (const value of ["", "a", "🔐 unicode ✓", "line1\nline2\r\nline3\n", "z".repeat(200_000)]) {
        assert.equal(unwrap(wrap(value, key), key), value, `round-trip failed for ${value.length} chars`);
    }
});

test("a fresh IV per wrap — the same plaintext never produces the same ciphertext", () => {
    const key = generateDataKey();
    const a = wrap("same input", key);
    const b = wrap("same input", key);
    assert.notEqual(a, b, "IV reuse would leak equality of plaintexts");
    assert.equal(unwrap(a, key), unwrap(b, key));
});

test("tampering is DETECTED, not silently returned as corrupt bytes", () => {
    const key = generateDataKey();
    const env = wrap(fcmServiceAccount, key);
    const [v, iv, ct, tag] = env.split(".") as [string, string, string, string];

    // Flip a byte of ciphertext.
    const ctBuf = Buffer.from(ct, "base64");
    ctBuf[0]! ^= 0xff;
    assert.throws(() => unwrap([v, iv, ctBuf.toString("base64"), tag].join("."), key), /unable to authenticate|bad decrypt/i);

    // Flip a byte of the tag.
    const tagBuf = Buffer.from(tag, "base64");
    tagBuf[0]! ^= 0xff;
    assert.throws(() => unwrap([v, iv, ct, tagBuf.toString("base64")].join("."), key));

    // A different key must not decrypt.
    assert.throws(() => unwrap(env, generateDataKey()));
});

test("malformed envelopes throw rather than returning something", () => {
    const key = generateDataKey();
    for (const bad of ["", "not-an-envelope", "v1.only.three", "v2.a.b.c", "v1.a.b.c.d"]) {
        assert.throws(() => unwrap(bad, key), `"${bad}" must throw`);
    }
    // Wrong-length IV/tag are rejected before touching the cipher.
    assert.throws(() => unwrap(`v1.${Buffer.alloc(4).toString("base64")}.AA==.AA==`, key), /bad iv length/);
});

test("an invalid data key is rejected loudly", () => {
    assert.throws(() => wrap("x", Buffer.alloc(16).toString("base64")), /invalid data key/);
    assert.throws(() => wrap("x", "not base64 at all !!!"), /invalid data key/);
});

test("isEnvelope distinguishes our envelopes from legacy plaintext values", () => {
    const key = generateDataKey();
    assert.equal(isEnvelope(wrap("secret", key)), true);
    // Legacy plaintext that must be recognised as NOT an envelope, so migration handles it.
    assert.equal(isEnvelope('{"private_key":"-----BEGIN PRIVATE KEY-----"}'), false);
    assert.equal(isEnvelope("plain-token-value"), false);
    assert.equal(isEnvelope(""), false);
    assert.equal(isEnvelope(undefined), false);
    assert.equal(isEnvelope({ a: 1 }), false);
});

test("secretsEqual compares correctly", () => {
    assert.equal(secretsEqual("abc", "abc"), true);
    assert.equal(secretsEqual("abc", "abd"), false);
    assert.equal(secretsEqual("abc", "abcd"), false, "length mismatch is not equal");
    assert.equal(secretsEqual("", ""), true);
});
