import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSharedPasswordVerifier, isCanonicalSharedPasswordVerifier } from "../src/api/sharedPasswordAuthority";
import { InMemoryConfigStore, SHARED_PASSWORD_VERIFIER_CONFIG_KEY } from "../src/data/config-db/ConfigStore";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { SecretStorageUnavailableError, VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { createConsoleLogger } from "../src/core/logger";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("shared-password-storage-test", { level: "fatal" });

test("legacy disk password becomes a non-recoverable verifier even while Keychain is unavailable", async () => {
    const password = "LEGACY_DISK_PASSWORD_canary_2026";
    const inner = new InMemoryConfigStore({ password });
    const secrets = new InMemorySecretStore(false);

    const store = await VaultedConfigStore.create(inner, secrets, silent);
    const verifier = inner.getSharedPasswordVerifier();

    assert.ok(isCanonicalSharedPasswordVerifier(verifier));
    assert.equal(inner.getConfig().password, "", "the durable config is redacted");
    assert.equal(inner.getSecretsBlob().password, undefined, "no recoverable password envelope remains");
    assert.notEqual(store.getConfig().password, password, "the live config contains only a change marker");
    assert.equal(store.sharedPasswordConfigured(), true);
    assert.equal(await store.verifySharedPassword(password), "ok");
    assert.equal(await store.verifySharedPassword("wrong-password"), "unauthorized");
    assert.ok(!JSON.stringify([inner.getConfig(), inner.getSecretsBlob(), verifier]).includes(password));

    await store.setConfig({ acmeEmail: "owner@example.test" });
    assert.equal(inner.getConfig().password, "", "an unrelated write cannot persist the live marker");

    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(await restarted.verifySharedPassword(password), "ok", "the verifier survives restart");
});

test("password set, rotation, and clear stay atomic without Keychain access", async () => {
    class FailingVerifierStore extends InMemoryConfigStore {
        failVerifierWrites = false;

        override async setConfigAndSecretsAndSharedPasswordVerifier(
            ...args: Parameters<InMemoryConfigStore["setConfigAndSecretsAndSharedPasswordVerifier"]>
        ) {
            if (this.failVerifierWrites) throw new Error("injected atomic verifier failure");
            return super.setConfigAndSecretsAndSharedPasswordVerifier(...args);
        }
    }

    const firstPassword = "FIRST_SHARED_PASSWORD_canary_2026";
    const secondPassword = "SECOND_SHARED_PASSWORD_canary_2026";
    const inner = new FailingVerifierStore({});
    const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(false), silent);

    await store.setConfig({ password: firstPassword });
    const firstMarker = store.getConfig().password;
    const firstVerifier = inner.getSharedPasswordVerifier();
    assert.ok(isCanonicalSharedPasswordVerifier(firstVerifier));
    assert.equal(inner.getConfig().password, "");
    assert.equal(await store.verifySharedPassword(firstPassword), "ok");

    inner.failVerifierWrites = true;
    await assert.rejects(store.setConfig({ password: secondPassword }), SecretStorageUnavailableError);
    assert.equal(store.getConfig().password, firstMarker, "a failed commit does not publish a new marker");
    assert.equal(inner.getSharedPasswordVerifier(), firstVerifier, "a failed commit preserves verifier authority");
    assert.equal(await store.verifySharedPassword(firstPassword), "ok");
    assert.equal(await store.verifySharedPassword(secondPassword), "unauthorized");

    inner.failVerifierWrites = false;
    await store.setConfig({ password: secondPassword });
    assert.notEqual(store.getConfig().password, firstMarker, "rotation publishes a fresh non-secret marker");
    assert.equal(await store.verifySharedPassword(firstPassword), "unauthorized");
    assert.equal(await store.verifySharedPassword(secondPassword), "ok");
    assert.ok(!JSON.stringify([inner.getConfig(), inner.getSecretsBlob()]).includes(secondPassword));

    await store.setConfig({ password: "" });
    assert.equal(store.getConfig().password, "");
    assert.equal(inner.getConfig().password, "");
    assert.equal(inner.getSharedPasswordVerifier(), null);
    assert.equal(store.sharedPasswordConfigured(), false);
    assert.equal(await store.verifySharedPassword(secondPassword), "unconfigured");
});

test("an existing verifier wins over conflicting recoverable database copies", async () => {
    const authoritativePassword = "AUTHORITATIVE_PASSWORD_canary_2026";
    const stalePassword = "STALE_PASSWORD_canary_2026";
    const verifier = await createSharedPasswordVerifier(authoritativePassword);
    const inner = new InMemoryConfigStore({});
    await inner.setConfigAndSecretsAndSharedPasswordVerifier(
        { password: stalePassword },
        { password: "stale-recoverable-envelope" },
        verifier
    );

    const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(false), silent);

    assert.equal(inner.getConfig().password, "");
    assert.equal(inner.getSecretsBlob().password, undefined);
    assert.equal(inner.getSharedPasswordVerifier(), verifier);
    assert.equal(await store.verifySharedPassword(authoritativePassword), "ok");
    assert.equal(await store.verifySharedPassword(stalePassword), "unauthorized");
    assert.ok(!JSON.stringify([inner.getConfig(), inner.getSecretsBlob()]).includes(stalePassword));
});

test("a plaintext password still becomes a verifier when an old password envelope sits beside it", async () => {
    const password = "PLAINTEXT_BESIDE_canary";
    const inner = new InMemoryConfigStore({ password });
    await inner.setConfigAndSecrets({}, { password: "stale-old-envelope" });

    const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(false), silent);
    const verifier = inner.getSharedPasswordVerifier();

    assert.equal(await store.verifySharedPassword(password), "ok");
    assert.ok(isCanonicalSharedPasswordVerifier(verifier));
    assert.equal(inner.getConfig().password, "", "the durable config is redacted");
    assert.equal(inner.getSecretsBlob().password, undefined, "the old envelope is retired with the plaintext");
    assert.ok(!JSON.stringify([inner.getConfig(), inner.getSecretsBlob(), verifier]).includes(password));
});

test("Drizzle commits the verifier in its dedicated private row and deletes it atomically", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gator-shared-password-"));
    const database = new TestApplicationDatabase(path.join(directory, "config.db"));
    try {
        const password = "DRIZZLE_PASSWORD_canary_2026";
        const verifier = await createSharedPasswordVerifier(password);
        const store = new DrizzleConfigStore(database.connection);

        await store.setConfigAndSecretsAndSharedPasswordVerifier(
            { password: undefined, acmeEmail: "owner@example.test" },
            { sample: "opaque-envelope" },
            verifier,
            true
        );

        assert.equal(store.getConfig().password, "");
        assert.deepEqual(store.getSecretsBlob(), { sample: "opaque-envelope" });
        assert.equal(store.getSharedPasswordVerifier(), verifier);
        const row = database.connection.sqlite
            .prepare("SELECT value FROM config WHERE key = ?")
            .get(SHARED_PASSWORD_VERIFIER_CONFIG_KEY) as { value: unknown } | undefined;
        assert.equal(row?.value, verifier);
        const publicRow = database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
            value: unknown;
        };
        assert.equal(typeof publicRow.value, "string");
        assert.ok(!String(publicRow.value).includes(password));
        assert.ok(!String(publicRow.value).includes(verifier));

        await store.setConfigAndSecretsAndSharedPasswordVerifier({}, store.getSecretsBlob(), null);
        assert.equal(store.getSharedPasswordVerifier(), null);
        assert.equal(
            database.connection.sqlite
                .prepare("SELECT 1 FROM config WHERE key = ?")
                .get(SHARED_PASSWORD_VERIFIER_CONFIG_KEY),
            undefined
        );
    } finally {
        database.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("malformed verifier metadata aborts startup without rewriting recoverable rows", async () => {
    const malformed = "$gator$v1$scrypt$broken";
    const inner = new InMemoryConfigStore({ password: "" });
    await inner.setConfigAndSecretsAndSharedPasswordVerifier({}, { retained: "opaque" }, malformed);

    await assert.rejects(
        VaultedConfigStore.create(inner, new InMemorySecretStore(false), silent),
        SecretStorageUnavailableError
    );
    assert.equal(inner.getSharedPasswordVerifier(), malformed);
    assert.deepEqual(inner.getSecretsBlob(), { retained: "opaque" });
    assert.equal(inner.getConfig().password, "");
});
