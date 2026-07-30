import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { unwrap } from "../src/data/config-db/secretEnvelope";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

const SA = { private_key: "-----BEGIN PRIVATE KEY-----\nABC==\n", client_email: "svc@proj.iam" };

/**
 * Read what is ACTUALLY persisted for a secret, decrypting the envelope.
 *
 * Storage changed on 2026-07-30: secrets are no longer keychain items (the CLI truncates anything
 * over 96 bytes) but AES-GCM envelopes in the inner store's `secrets` row, encrypted under a data
 * key that IS in the keychain. These helpers let the tests assert the persisted value without
 * caring about that plumbing.
 */
async function storedSecret(inner: InMemoryConfigStore, secrets: InMemorySecretStore, key: string): Promise<string | null> {
    const envelope = inner.getSecretsBlob()[key];
    if (envelope === undefined) return null;
    const dataKey = await secrets.get("__bbd_secrets_data_key__");
    assert.ok(dataKey, "a data key must exist whenever an envelope does");
    return unwrap(envelope, dataKey);
}

/** Every secret value that ever reaches the inner store, as raw JSON — for leak assertions. */
const rawPersisted = (inner: InMemoryConfigStore): string =>
    JSON.stringify(inner.getConfig()) + JSON.stringify(inner.getSecretsBlob());

function seeded() {
    return new InMemoryConfigStore({
        password: "pw",
        cloudflareDdnsApiToken: "cf-token",
        zrok_token: "zrok-token",
        notifications: {
            fcm: { serviceAccount: SA, oauthClientSecret: "oauth-secret" },
            webpush: { vapidPrivateKey: "vapid-priv" }
        }
    });
}

test("migration: cloud secrets are encrypted, redacted on disk, hydrated in memory", async () => {
    const secrets = new InMemorySecretStore();
    const inner = seeded();
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // In-memory config is fully hydrated (consumers see the real values).
    const cfg = store.getConfig();
    assert.deepEqual(cfg.notifications.fcm.serviceAccount, SA);
    assert.equal(cfg.notifications.fcm.oauthClientSecret, "oauth-secret");
    assert.equal(cfg.notifications.webpush.vapidPrivateKey, "vapid-priv");
    assert.equal(cfg.cloudflareDdnsApiToken, "cf-token");
    assert.equal((cfg as Record<string, unknown>).zrok_token, "zrok-token");

    // They are recoverable from their envelopes.
    assert.equal(await storedSecret(inner, secrets, "fcm.serviceAccount"), JSON.stringify(SA));
    assert.equal(await storedSecret(inner, secrets, "fcm.oauthClientSecret"), "oauth-secret");
    assert.equal(await storedSecret(inner, secrets, "webpush.vapidPrivateKey"), "vapid-priv");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "cf-token");
    assert.equal(await storedSecret(inner, secrets, "zrok_token"), "zrok-token");

    // The KEYCHAIN holds only the small data key — never a secret. This is the whole design:
    // anything larger than 96 bytes would be silently truncated by the `security` CLI.
    assert.equal(await secrets.get("notifications.fcm.serviceAccount"), null, "no per-secret keychain item");
    assert.equal(await secrets.get("cloudflareDdnsApiToken"), null, "no per-secret keychain item");
    const dataKey = await secrets.get("__bbd_secrets_data_key__");
    assert.ok(dataKey && dataKey.length <= 96, "the only keychain item fits the CLI's ceiling");

    // No secret VALUE appears anywhere in what is persisted — only ciphertext.
    const persisted = rawPersisted(inner);
    for (const leak of ["cf-token", "zrok-token", "oauth-secret", "vapid-priv", "BEGIN PRIVATE KEY"]) {
        assert.ok(!persisted.includes(leak), `"${leak}" must not appear in persisted bytes`);
    }

    // The on-disk (inner) config no longer contains ANY of the secret values.
    const disk = inner.getConfig() as Record<string, unknown>;
    const notif = disk.notifications as { fcm: Record<string, unknown>; webpush: Record<string, unknown> };
    assert.ok(notif.fcm.serviceAccount == null, "serviceAccount redacted on disk");
    assert.notEqual(notif.fcm.oauthClientSecret, "oauth-secret");
    assert.notEqual(notif.webpush.vapidPrivateKey, "vapid-priv");
    assert.notEqual(disk.cloudflareDdnsApiToken, "cf-token");
    assert.notEqual(disk.zrok_token, "zrok-token");
    // Non-cloud secret (`password`) intentionally stays in the DB.
    assert.equal(disk.password, "pw");
});

test("idempotent: a second create() (restart) re-hydrates from the envelopes, disk stays redacted", async () => {
    const secrets = new InMemorySecretStore();
    const inner = seeded();
    await VaultedConfigStore.create(inner, secrets, silent);
    const store2 = await VaultedConfigStore.create(inner, secrets, silent);

    assert.equal(store2.getConfig().cloudflareDdnsApiToken, "cf-token");
    assert.deepEqual(store2.getConfig().notifications.fcm.serviceAccount, SA);
    assert.notEqual((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "cf-token");
});

test("setConfig vaults a newly-set secret and keeps it off disk", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    await store.setConfig({ cloudflareDdnsApiToken: "new-token" } as never);

    assert.equal(store.getConfig().cloudflareDdnsApiToken, "new-token");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "new-token");
    assert.notEqual((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "new-token");
    assert.ok(!rawPersisted(inner).includes("new-token"), "plaintext never hits the store");
});

test("verify-before-redact: a keychain write failure NEVER loses the credential", async () => {
    class FailingSecrets extends InMemorySecretStore {
        override async set(): Promise<void> {
            throw new Error("keychain write boom");
        }
    }
    const secrets = new FailingSecrets();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // Vaulting failed → the secret is preserved BOTH in memory and on disk (no redaction).
    assert.equal(store.getConfig().cloudflareDdnsApiToken, "cf-token");
    assert.equal((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "cf-token");
});

test("verify-before-redact: a silent write corruption (readback mismatch) on migration keeps the credential", async () => {
    // set() "succeeds" but get() returns a DIFFERENT value than was stored — the exact case the
    // readback check (VaultedConfigStore #initSpec) exists to catch. Redacting here would lose the
    // credential to an unreadable keychain, so vaulting must abort and leave plaintext intact.
    class CorruptingSecrets extends InMemorySecretStore {
        override async get(account: string): Promise<string | null> {
            const real = await super.get(account);
            return real == null ? null : `${real}-CORRUPTED`;
        }
    }
    const secrets = new CorruptingSecrets();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // Readback mismatch → the credential is preserved BOTH in memory and on disk (NOT redacted).
    assert.equal(store.getConfig().cloudflareDdnsApiToken, "cf-token");
    assert.equal((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "cf-token");
});

test("verify-before-redact: a silent write corruption (readback mismatch) on setConfig keeps the credential", async () => {
    // Same guard, exercised on the save path: a healthy store during create(), then a store whose
    // readback disagrees with what was written when setConfig tries to vault a newly-set secret.
    class CorruptingSecrets extends InMemorySecretStore {
        override async get(account: string): Promise<string | null> {
            const real = await super.get(account);
            return real == null ? null : `${real}-CORRUPTED`;
        }
    }
    const secrets = new CorruptingSecrets();
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    await store.setConfig({ cloudflareDdnsApiToken: "new-token" } as never);

    // Vaulting aborted on readback mismatch → the secret stays in memory AND is written to disk
    // (not added to redactKeys), so it is never lost.
    assert.equal(store.getConfig().cloudflareDdnsApiToken, "new-token");
    assert.equal((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "new-token");
});

test("clearing a secret drops its envelope so it is NOT resurrected on restart", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "cf-token");

    // User clears the credential.
    await store.setConfig({ cloudflareDdnsApiToken: "" } as never);
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), null, "envelope removed");
    assert.ok(!rawPersisted(inner).includes("cf-token"), "no ciphertext or plaintext left behind");

    // Restart: a fresh store must NOT bring the old token back.
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "");
});

test("clearing still works when the keychain refuses deletes (legacy item cleanup is best-effort)", async () => {
    class NoDeleteSecrets extends InMemorySecretStore {
        override async delete(): Promise<void> {
            throw new Error("delete unsupported");
        }
    }
    const secrets = new NoDeleteSecrets();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    await store.setConfig({ cloudflareDdnsApiToken: "" } as never);

    // The envelope is the source of truth now, and it is gone — a keychain delete that fails
    // cannot resurrect the secret, because hydrate prefers envelopes and there is none.
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), null);
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "");
});

// The migration path off the old keychain layout, and the guard that stops a value truncated by
// the old 96-byte ceiling from overwriting a good credential.
test("migrates a legacy keychain secret into an envelope and removes the keychain item", async () => {
    const secrets = new InMemorySecretStore();
    await secrets.set("cloudflareDdnsApiToken", "legacy-token");
    const inner = new InMemoryConfigStore({}); // disk blank — the value only exists in the keychain
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    assert.equal(store.getConfig().cloudflareDdnsApiToken, "legacy-token", "hydrated from the keychain");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "legacy-token", "now an envelope");
    assert.equal(await secrets.get("cloudflareDdnsApiToken"), null, "legacy keychain item removed");
});

test("REFUSES a legacy keychain value that was truncated by the old 96-byte limit", async () => {
    const secrets = new InMemorySecretStore();
    // Exactly what prod holds: a real ~1.7KB service account cut to 96 bytes by the CLI. Prod's
    // key order is project_id, client_email, private_key, so the cut lands mid-client_email and
    // the fragment is unparseable JSON — which is precisely the tell isPlausible relies on.
    const real = JSON.stringify({
        project_id: "bluegreengatorapps-35710",
        client_email: "firebase-adminsdk-fbsvc@bluegreengatorapps-35710.iam.gserviceaccount.com",
        private_key: `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw".repeat(40)}\n-----END PRIVATE KEY-----\n`
    });
    assert.ok(real.length > 1500, "fixture is the real shape");
    const truncated = real.slice(0, 96);
    assert.throws(() => JSON.parse(truncated), "sanity: the fragment is not valid JSON");
    await secrets.set("notifications.fcm.serviceAccount", truncated);
    const inner = new InMemoryConfigStore({}); // disk blank
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // The fragment must NOT be adopted. Adopting it would encrypt and persist 96 bytes of garbage
    // as if it were the real key — the data-loss trap.
    assert.equal(store.getConfig().notifications.fcm.serviceAccount, undefined, "fragment rejected");
    assert.equal(await storedSecret(inner, secrets, "fcm.serviceAccount"), null, "no envelope made from it");
    assert.equal(await secrets.get("notifications.fcm.serviceAccount"), null, "corrupt item removed");
});

test("a lost data key leaves ciphertext INTACT rather than destroying the credential", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    await VaultedConfigStore.create(inner, secrets, silent);
    const envelopeBefore = inner.getSecretsBlob()["cloudflareDdnsApiToken"];
    assert.ok(envelopeBefore, "sanity: an envelope exists");

    // Simulate the data key being replaced (keychain reset / restored from another machine).
    await secrets.delete("__bbd_secrets_data_key__");
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);

    // The secret is unavailable this run...
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "");
    // ...but the ciphertext is untouched, so restoring the old key recovers it. Overwriting or
    // deleting here would be irreversible destruction of a credential we merely cannot read.
    assert.equal(inner.getSecretsBlob()["cloudflareDdnsApiToken"], envelopeBefore, "ciphertext preserved");
});

test("re-saving an unchanged secret does not rewrite its envelope", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    const before = inner.getSecretsBlob()["cloudflareDdnsApiToken"];

    // An unrelated config write. Every save used to re-vault all six secrets, which is why one
    // failing secret produced three identical errors on every boot.
    await store.setConfig({ acmeEmail: "me@example.com" } as never);

    assert.equal(inner.getSecretsBlob()["cloudflareDdnsApiToken"], before, "untouched secret not re-encrypted");
    assert.equal(store.getConfig().cloudflareDdnsApiToken, "cf-token", "and still readable");
});

test("concurrent setConfig calls do not lose updates (write mutex)", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // Fire two independent updates without awaiting between them.
    await Promise.all([
        store.setConfig({ cloudflareDdnsApiToken: "tok-A" } as never),
        store.setConfig({ acmeEmail: "me@example.com" } as never)
    ]);

    const cfg = store.getConfig();
    assert.equal(cfg.cloudflareDdnsApiToken, "tok-A", "first update survived");
    assert.equal(cfg.acmeEmail, "me@example.com", "second update survived");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "tok-A");
});

test("unavailable secret store: degrades to plaintext passthrough, never crashes", async () => {
    const secrets = new InMemorySecretStore(false); // available=false
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    assert.equal(store.getConfig().cloudflareDdnsApiToken, "cf-token");
    assert.equal((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "cf-token");

    await store.setConfig({ password: "x" } as never);
    assert.equal((inner.getConfig() as Record<string, unknown>).password, "x");
    assert.equal(await secrets.get("cloudflareDdnsApiToken"), null); // nothing vaulted
});
