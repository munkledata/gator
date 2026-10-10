import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { defineOperation } from "../src/api/Operation";
import { executeOperation } from "../src/api/execute";
import { buildAdminOperations } from "../src/api/operations/adminOperations";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import { sanitizeConfig } from "../src/config/sanitize";
import { EventBus } from "../src/core/bus";
import { type ConfigStore, InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { SecretStorageUnavailableError, VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { generateDataKey, unwrap, wrap } from "../src/data/config-db/secretEnvelope";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { composeBackendAccess } from "../src/bootstrap/composeBackendAccess";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silent = createConsoleLogger("t", { level: "fatal" });

const SA = { private_key: "-----BEGIN PRIVATE KEY-----\nABC==\n", client_email: "svc@proj.iam" };
const SHARED_PASSWORD = "PASSWORD_VAULT_CANARY_cobalt_heron_2026";

async function assertSharedPasswordProtected(
    store: VaultedConfigStore,
    inner: InMemoryConfigStore,
    password: string,
    message = "shared password verifier accepts the original credential"
): Promise<void> {
    assert.notEqual(store.getConfig().password, "", "live config exposes a configured change marker");
    assert.notEqual(store.getConfig().password, password, "live config never retains password plaintext");
    assert.equal(inner.getConfig().password, "", "persisted config keeps the shared password redacted");
    assert.equal(inner.getSecretsBlob().password, undefined, "no recoverable shared-password envelope remains");
    assert.notEqual(inner.getSharedPasswordVerifier(), null, "the dedicated verifier is persisted");
    assert.equal(await store.verifySharedPassword(password), "ok", message);
}

async function assertSharedPasswordState(
    store: VaultedConfigStore,
    inner: InMemoryConfigStore,
    password: string | null,
    message: string
): Promise<void> {
    if (password !== null) {
        await assertSharedPasswordProtected(store, inner, password, message);
        return;
    }
    assert.equal(store.getConfig().password, "", message);
    assert.equal(inner.getSharedPasswordVerifier(), null, `${message}: verifier is absent`);
    assert.equal(inner.getSecretsBlob().password, undefined, `${message}: recoverable envelope is absent`);
}

/** Existing write-count fixtures count both encrypted-envelope and password-verifier transactions. */
class SharedPasswordVerifierRecordingStore extends InMemoryConfigStore {
    override async setConfigAndSecretsAndSharedPasswordVerifier(
        ...args: Parameters<InMemoryConfigStore["setConfigAndSecretsAndSharedPasswordVerifier"]>
    ) {
        const recordingStore = this as this & { atomicWrites: number };
        recordingStore.atomicWrites += 1;
        return super.setConfigAndSecretsAndSharedPasswordVerifier(...args);
    }
}

interface RecordedLogCall {
    level: LogLevel;
    message: string;
    args: unknown[];
}

function recordingLogger(): { logger: Logger; calls: RecordedLogCall[] } {
    const calls: RecordedLogCall[] = [];
    const write =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            calls.push({ level, message, args });
        };
    const logger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child: () => logger
    };
    return { logger, calls };
}

const PRIVATE_LOG_CANARIES = [
    "VAULT_PRIVATE_VALUE_violet_otter",
    "VAULT_ERROR_PROSE_silver_badger",
    "/Users/private-owner/Library/Application Support/Gator/secrets.db",
    "https://private-user:private-password@example.test/vault?token=PRIVATE_QUERY_CANARY",
    "v1.PRIVATE_IV.PRIVATE_CIPHERTEXT.PRIVATE_TAG"
] as const;

const RAW_SECRET_ACCOUNTS = [
    "password",
    "notifications.fcm.serviceAccount",
    "notifications.fcm.oauthClientSecret",
    "notifications.webpush.vapidPrivateKey",
    "cloudflareDdnsApiToken",
    "messageBackupSmbPassword",
    "zrokToken",
    "zrok_token",
    "__bbd_secrets_data_key__"
] as const;

function assertVaultLoggerSafe(calls: RecordedLogCall[], extraCanaries: readonly string[] = []): string {
    for (const call of calls) {
        assert.deepEqual(call.args, [], "every VaultedConfigStore Logger call must receive exactly one reviewed string");
        assert.equal(typeof call.message, "string");
    }
    const reachedLogger = JSON.stringify(calls);
    for (const canary of [...PRIVATE_LOG_CANARIES, ...extraCanaries, ...RAW_SECRET_ACCOUNTS]) {
        assert.ok(!reachedLogger.includes(canary), `private logger canary escaped: ${canary}`);
    }
    return calls.map(call => `${call.level}:${call.message}`).join("\n");
}

function hostileError(code: "EACCES" | "EIO" | "EINVAL" | "ENOSPC" | "EPERM", extra = ""): Error {
    return Object.assign(new Error(`${PRIVATE_LOG_CANARIES.join(" | ")} | ${extra}`), {
        code,
        path: PRIVATE_LOG_CANARIES[2],
        url: PRIVATE_LOG_CANARIES[3],
        account: "runtime-account-PRIVATE_CANARY",
        envelope: PRIVATE_LOG_CANARIES[4]
    });
}

/**
 * Read what is ACTUALLY persisted for a secret, decrypting the envelope.
 *
 * Storage changed on 2026-07-30: secrets are no longer keychain items (the CLI truncates anything
 * over 96 bytes) but AES-GCM envelopes in the inner store's `secrets` row, encrypted under a data
 * key that IS in the keychain. These helpers let the tests assert the persisted value without
 * caring about that plumbing.
 */
async function storedSecret(
    inner: InMemoryConfigStore,
    secrets: InMemorySecretStore,
    key: string
): Promise<string | null> {
    const envelope = inner.getSecretsBlob()[key];
    if (envelope === undefined) return null;
    const dataKey = await secrets.get("__bbd_secrets_data_key__");
    assert.ok(dataKey, "a data key must exist whenever an envelope does");
    return unwrap(envelope, dataKey);
}

/** Every secret value that ever reaches the inner store, as raw JSON — for leak assertions. */
const rawPersisted = (inner: InMemoryConfigStore): string =>
    JSON.stringify(inner.getConfig()) +
    JSON.stringify(inner.getSecretsBlob()) +
    JSON.stringify(inner.getSharedPasswordVerifier());

/** Simulate a custom/older ConfigStore that cannot atomically write ciphertext with config. */
function withoutEnvelopeWriter(inner: InMemoryConfigStore): ConfigStore {
    return new Proxy(inner, {
        get(target, property) {
            if (
                property === "setConfigAndSecrets" ||
                property === "setConfigAndSecretsAndMarkKeychainNamespaceEvaluated"
            ) {
                return undefined;
            }
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        }
    });
}

function seeded() {
    return new InMemoryConfigStore({
        password: SHARED_PASSWORD,
        cloudflareDdnsApiToken: "cf-token",
        notifications: {
            fcm: { serviceAccount: SA, oauthClientSecret: "oauth-secret" },
            webpush: { vapidPrivateKey: "vapid-priv" }
        }
    });
}

test("migration: credentials are protected, redacted on disk, and available in memory", async () => {
    const secrets = new InMemorySecretStore();
    const inner = seeded();
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // Recoverable secrets remain hydrated; the shared password becomes verifier-only authority.
    const cfg = store.getConfig();
    await assertSharedPasswordProtected(store, inner, SHARED_PASSWORD);
    assert.deepEqual(cfg.notifications.fcm.serviceAccount, SA);
    assert.equal(cfg.notifications.fcm.oauthClientSecret, "oauth-secret");
    assert.equal(cfg.notifications.webpush.vapidPrivateKey, "vapid-priv");
    assert.equal(cfg.cloudflareDdnsApiToken, "cf-token");

    // The remaining credentials are recoverable from their envelopes.
    assert.equal(await storedSecret(inner, secrets, "fcm.serviceAccount"), JSON.stringify(SA));
    assert.equal(await storedSecret(inner, secrets, "fcm.oauthClientSecret"), "oauth-secret");
    assert.equal(await storedSecret(inner, secrets, "webpush.vapidPrivateKey"), "vapid-priv");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "cf-token");

    // The KEYCHAIN holds only the small data key — never a secret. This is the whole design:
    // anything larger than 96 bytes would be silently truncated by the `security` CLI.
    assert.equal(await secrets.get("notifications.fcm.serviceAccount"), null, "no per-secret keychain item");
    assert.equal(await secrets.get("cloudflareDdnsApiToken"), null, "no per-secret keychain item");
    assert.equal(await secrets.get("password"), null, "shared password is not a per-secret keychain item");
    const dataKey = await secrets.get("__bbd_secrets_data_key__");
    assert.ok(dataKey && dataKey.length <= 96, "the only keychain item fits the CLI's ceiling");

    // No secret VALUE appears anywhere in what is persisted — only ciphertext.
    const persisted = rawPersisted(inner);
    for (const leak of [
        SHARED_PASSWORD,
        "cf-token",
        "oauth-secret",
        "vapid-priv",
        "BEGIN PRIVATE KEY"
    ]) {
        assert.ok(!persisted.includes(leak), `"${leak}" must not appear in persisted bytes`);
    }

    // The on-disk (inner) config no longer contains ANY of the secret values.
    const disk = inner.getConfig() as Record<string, unknown>;
    const notif = disk.notifications as { fcm: Record<string, unknown>; webpush: Record<string, unknown> };
    assert.ok(notif.fcm.serviceAccount == null, "serviceAccount redacted on disk");
    assert.notEqual(notif.fcm.oauthClientSecret, "oauth-secret");
    assert.notEqual(notif.webpush.vapidPrivateKey, "vapid-priv");
    assert.notEqual(disk.cloudflareDdnsApiToken, "cf-token");
    assert.equal(disk.password, "", "shared password is redacted from the config blob");
});

test("idempotent: a second create() restores verifier auth and recoverable envelopes", async () => {
    const secrets = new InMemorySecretStore();
    const inner = seeded();
    await VaultedConfigStore.create(inner, secrets, silent);
    const store2 = await VaultedConfigStore.create(inner, secrets, silent);

    await assertSharedPasswordProtected(store2, inner, SHARED_PASSWORD);
    assert.equal(store2.getConfig().cloudflareDdnsApiToken, "cf-token");
    assert.deepEqual(store2.getConfig().notifications.fcm.serviceAccount, SA);
    assert.equal((inner.getConfig() as Record<string, unknown>).password, "");
    assert.notEqual((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "cf-token");
    assert.ok(!rawPersisted(inner).includes(SHARED_PASSWORD));

    const authProbe = defineOperation({
        name: "vaulted-password-auth-probe",
        method: "GET",
        path: "/vaulted-password-auth-probe",
        auth: true,
        input: z.object({}),
        outputSchema: z.object({ authenticated: z.boolean() }).strict(),
        handler: () => ({ authenticated: true })
    });
    const authenticated = await executeOperation(
        authProbe,
        { input: {}, credential: SHARED_PASSWORD },
        { logger: silent },
        { password: "", verifySharedPassword: candidate => store2.verifySharedPassword(candidate) }
    );
    assert.equal(authenticated.status, 200, "restart preserves shared-password verifier authentication");
});

test("shared password rotation and clear use non-recoverable verifiers and survive restarts", async t => {
    const oldPassword = "PASSWORD_ROTATION_OLD_CANARY_indigo_fox";
    const newPassword = "PASSWORD_ROTATION_NEW_CANARY_amber_owl";
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({ password: oldPassword });
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    const oldVerifier = inner.getSharedPasswordVerifier();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-password-generation-"));
    const database = new TestApplicationDatabase(path.join(directory, "config.db"));
    t.after(() => {
        database.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const access = composeBackendAccess({
        runtimeOptions: {}, configStore: store, configBus: new EventBus<ConfigEvents>(),
        logger: silent, applicationDatabaseConnection: database.connection
    });
    const originalGeneration = store.sharedPasswordGeneration;
    assert.equal(access.auth.sharedPasswordGeneration, originalGeneration);
    await assertSharedPasswordProtected(store, inner, oldPassword);

    await store.setConfig({ password: newPassword });
    assert.ok(store.sharedPasswordGeneration > originalGeneration);
    assert.equal(access.auth.sharedPasswordGeneration, store.sharedPasswordGeneration, "composition reads the live authority revision");
    await assertSharedPasswordProtected(store, inner, newPassword);
    assert.equal(await store.verifySharedPassword(oldPassword), "unauthorized", "rotation revokes the old password");
    assert.notEqual(inner.getSharedPasswordVerifier(), oldVerifier, "rotation replaces the dedicated verifier");
    assert.ok(!rawPersisted(inner).includes(oldPassword));
    assert.ok(!rawPersisted(inner).includes(newPassword));

    const rotated = await VaultedConfigStore.create(inner, secrets, silent);
    await assertSharedPasswordProtected(rotated, inner, newPassword, "rotated auth credential verifies after restart");

    const beforeClearGeneration = rotated.sharedPasswordGeneration;
    await rotated.setConfig({ password: "" });
    assert.ok(rotated.sharedPasswordGeneration > beforeClearGeneration, "clear revokes in-flight admission too");
    assert.equal(rotated.getConfig().password, "");
    assert.equal(inner.getSharedPasswordVerifier(), null, "clear removes the password verifier");
    assert.equal(inner.getSecretsBlob().password, undefined, "clear leaves no recoverable password envelope");
    assert.equal(await rotated.verifySharedPassword(newPassword), "unconfigured");
    assert.ok(!rawPersisted(inner).includes(oldPassword));
    assert.ok(!rawPersisted(inner).includes(newPassword));

    const cleared = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(cleared.getConfig().password, "", "cleared password is not resurrected on restart");
    assert.equal(cleared.sharedPasswordConfigured(), false);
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

test("a notifications patch that leaves out secret leaves keeps every saved push credential", async () => {
    const secrets = new InMemorySecretStore();
    const inner = seeded();
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    const blobBefore = inner.getSecretsBlob();

    // Bypass ConfigService on purpose: the vault itself must never delete a secret by omission.
    await store.setConfig({ notifications: { webpush: { enabled: false } } } as never);

    const live = store.getConfig().notifications;
    assert.equal(live.webpush.enabled, false, "the field the patch names still changes");
    assert.deepEqual(live.fcm.serviceAccount, SA);
    assert.equal(live.fcm.oauthClientSecret, "oauth-secret");
    assert.equal(live.webpush.vapidPrivateKey, "vapid-priv");
    assert.equal(await storedSecret(inner, secrets, "fcm.serviceAccount"), JSON.stringify(SA));
    assert.equal(await storedSecret(inner, secrets, "fcm.oauthClientSecret"), "oauth-secret");
    assert.equal(await storedSecret(inner, secrets, "webpush.vapidPrivateKey"), "vapid-priv");
    assert.deepEqual(inner.getSecretsBlob(), blobBefore, "no envelope is deleted or rewritten");
    const persisted = rawPersisted(inner);
    for (const leak of ["oauth-secret", "vapid-priv", "BEGIN PRIVATE KEY"]) {
        assert.ok(!persisted.includes(leak), `"${leak}" must not appear in persisted bytes`);
    }

    const restarted = (await VaultedConfigStore.create(inner, secrets, silent)).getConfig().notifications;
    assert.deepEqual(restarted.fcm.serviceAccount, SA);
    assert.equal(restarted.fcm.oauthClientSecret, "oauth-secret");
    assert.equal(restarted.webpush.vapidPrivateKey, "vapid-priv");
});

test("writing back the exact public notifications block changes no secret", async () => {
    const secrets = new InMemorySecretStore();
    const inner = seeded();
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    const blobBefore = inner.getSecretsBlob();
    const operation = buildAdminOperations({
        configService: new ConfigService(store, new EventBus<ConfigEvents>(), silent),
        health: () => ({}),
        version: "test",
        startedAt: 0,
        emit: () => {}
    }).find(candidate => candidate.name === "admin-update-config")!;

    const response = await executeOperation(
        operation,
        { input: { notifications: sanitizeConfig(store.getConfig()).notifications }, trusted: true },
        { logger: silent },
        { password: "pw" }
    );

    assert.equal(response.status, 200);
    assert.deepEqual(inner.getSecretsBlob(), blobBefore, "every encrypted credential stays exactly as it was");
});

test("an explicit clear still deletes only the service account", async () => {
    const secrets = new InMemorySecretStore();
    const inner = seeded();
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    const cfg = store.getConfig();

    await store.setConfig({
        notifications: { ...cfg.notifications, fcm: { ...cfg.notifications.fcm, serviceAccount: undefined } }
    });

    assert.equal(store.getConfig().notifications.fcm.serviceAccount, undefined);
    assert.equal(await storedSecret(inner, secrets, "fcm.serviceAccount"), null);
    assert.equal(await storedSecret(inner, secrets, "fcm.oauthClientSecret"), "oauth-secret");
    assert.equal(await storedSecret(inner, secrets, "webpush.vapidPrivateKey"), "vapid-priv");
});

test("Auto Lock tombstones cross ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            autoLockMac: true,
            auto_lock_mac: false
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;

        await store.setConfig({
            autoLockMac: undefined,
            auto_lock_mac: undefined,
            ...(mode === "atomic-password" ? { password: "VAULT_AUTO_LOCK_TOMBSTONE_PASSWORD_CANARY" } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()]) {
            assert.equal(Object.hasOwn(config, "autoLockMac"), false, `${mode}: canonical removed`);
            assert.equal(Object.hasOwn(config, "auto_lock_mac"), false, `${mode}: alias removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(
                store,
                inner,
                "VAULT_AUTO_LOCK_TOMBSTONE_PASSWORD_CANARY",
                "atomic sibling password is verified"
            );
            assert.ok(!rawPersisted(inner).includes("VAULT_AUTO_LOCK_TOMBSTONE_PASSWORD_CANARY"));
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(Object.hasOwn(restarted.getConfig(), "autoLockMac"), false, `${mode}: restart canonical`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "auto_lock_mac"), false, `${mode}: restart alias`);
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed Auto Lock leaf blocks a mixed password before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_AUTO_LOCK_PASSWORD_CANARY";
    const inner = new RecordingStore({ password: "before-password", autoLockMac: false });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            autoLockMac: { marker: canary },
            password: canary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary config commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic secret/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the reviewed validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed password never reaches persistence");
});

test("custom-certificate tombstones cross ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            useCustomCertificate: true,
            use_custom_certificate: false
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;

        await store.setConfig({
            useCustomCertificate: undefined,
            use_custom_certificate: undefined,
            ...(mode === "atomic-password" ? { password: "VAULT_TOMBSTONE_PASSWORD_CANARY" } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()]) {
            assert.equal(Object.hasOwn(config, "useCustomCertificate"), false, `${mode}: canonical removed`);
            assert.equal(Object.hasOwn(config, "use_custom_certificate"), false, `${mode}: alias removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(
                store,
                inner,
                "VAULT_TOMBSTONE_PASSWORD_CANARY",
                "atomic sibling password is verified"
            );
            assert.ok(!rawPersisted(inner).includes("VAULT_TOMBSTONE_PASSWORD_CANARY"));
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(Object.hasOwn(restarted.getConfig(), "useCustomCertificate"), false, `${mode}: restart canonical`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "use_custom_certificate"), false, `${mode}: restart alias`);
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed custom-certificate leaf blocks a mixed password before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_CUSTOM_CERTIFICATE_PASSWORD_CANARY";
    const inner = new RecordingStore({ password: "before-password", useCustomCertificate: false });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            useCustomCertificate: { marker: canary },
            password: canary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary config commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic secret/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the reviewed validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed password never reaches persistence");
});

test("logging alias tombstones cross ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    const specs = [
        { label: "persist logs", canonical: "persistLogs", alias: "persist_logs" },
        {
            label: "error-log ingestion",
            canonical: "errorLogIngestionEnabled",
            alias: "error_log_ingestion_enabled"
        }
    ] as const;

    for (const spec of specs) {
        for (const mode of ["ordinary", "atomic-password"] as const) {
            const secrets = new InMemorySecretStore();
            const inner = new RecordingStore({
                [spec.canonical]: true,
                [spec.alias]: false
            });
            const store = await VaultedConfigStore.create(inner, secrets, silent);
            inner.ordinaryWrites = 0;
            inner.atomicWrites = 0;
            const password = `VAULT_${spec.alias.toUpperCase()}_TOMBSTONE_PASSWORD_CANARY`;

            await store.setConfig({
                [spec.alias]: undefined,
                ...(mode === "atomic-password" ? { password } : {})
            } as never);

            for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
                assert.equal(config[spec.canonical], true, `${spec.label}/${mode}: canonical survives`);
                assert.equal(
                    Object.hasOwn(config, spec.alias),
                    false,
                    `${spec.label}/${mode}: alias is removed`
                );
            }
            assert.equal(
                inner.ordinaryWrites,
                mode === "ordinary" ? 1 : 0,
                `${spec.label}/${mode}: ordinary write count`
            );
            assert.equal(
                inner.atomicWrites,
                mode === "atomic-password" ? 1 : 0,
                `${spec.label}/${mode}: atomic write count`
            );

            if (mode === "atomic-password") {
                await assertSharedPasswordProtected(store, inner, password);
                assert.ok(!rawPersisted(inner).includes(password), `${spec.label}: plaintext stays out of storage`);
            }

            const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
            const restarted = await VaultedConfigStore.create(inner, secrets, silent);
            assert.equal(restarted.getConfig()[spec.canonical], true, `${spec.label}/${mode}: restart canonical`);
            assert.equal(
                Object.hasOwn(restarted.getConfig(), spec.alias),
                false,
                `${spec.label}/${mode}: restart alias`
            );
            assert.equal(
                inner.ordinaryWrites + inner.atomicWrites,
                writesBeforeRestart,
                `${spec.label}/${mode}: restart performs no rewrite`
            );
        }
    }
});

test("malformed logging aliases block a mixed password before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const specs = [
        { canonical: "persistLogs", alias: "persist_logs" },
        { canonical: "errorLogIngestionEnabled", alias: "error_log_ingestion_enabled" }
    ] as const;

    for (const spec of specs) {
        const canary = `VAULT_MALFORMED_${spec.alias.toUpperCase()}_PASSWORD_CANARY`;
        const inner = new RecordingStore({ password: "before-password", [spec.canonical]: false });
        const secrets = new RecordingSecrets();
        const log = recordingLogger();
        const store = await VaultedConfigStore.create(inner, secrets, log.logger);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        secrets.writes = 0;
        secrets.deletes = 0;
        log.calls.length = 0;
        const configBefore = structuredClone(store.getConfig());
        const diskBefore = structuredClone(inner.getConfig());
        const envelopesBefore = inner.getSecretsBlob();

        await assert.rejects(
            store.setConfig({ [spec.alias]: { marker: canary }, password: canary } as never),
            error => error instanceof z.ZodError
        );

        assert.deepEqual(store.getConfig(), configBefore, `${spec.alias}: live config stays unchanged`);
        assert.deepEqual(inner.getConfig(), diskBefore, `${spec.alias}: persisted config stays unchanged`);
        assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, `${spec.alias}: ciphertext stays unchanged`);
        assert.equal(inner.ordinaryWrites, 0, `${spec.alias}: no ordinary commit is attempted`);
        assert.equal(inner.atomicWrites, 0, `${spec.alias}: no atomic commit is attempted`);
        assert.equal(secrets.writes, 0, `${spec.alias}: the data-key store is not written`);
        assert.equal(secrets.deletes, 0, `${spec.alias}: legacy key-store items are not deleted`);
        assert.deepEqual(log.calls, [], `${spec.alias}: validation rejection is not logged`);
        assert.ok(!rawPersisted(inner).includes(canary), `${spec.alias}: mixed password is not persisted`);
    }
});

test("auto-caffeinate alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ autoCaffeinate: true, auto_caffeinate: false });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_AUTO_CAFFEINATE_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            auto_caffeinate: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.autoCaffeinate, true, `${mode}: canonical runtime intent survives`);
            assert.equal(Object.hasOwn(config, "auto_caffeinate"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.ok(!rawPersisted(inner).includes(password), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().autoCaffeinate, true, `${mode}: restart canonical`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "auto_caffeinate"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed auto-caffeinate alias blocks a mixed password before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_AUTO_CAFFEINATE_PASSWORD_CANARY";
    const inner = new RecordingStore({ password: "before-password", autoCaffeinate: false });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ auto_caffeinate: { marker: canary }, password: canary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed password is not persisted");
});

test("auto_start alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ autoStart: false, autoStartMethod: "unset", auto_start: true });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_AUTO_START_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            auto_start: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.autoStart, false, `${mode}: canonical legacy toggle stays off`);
            assert.equal(config.autoStartMethod, "unset", `${mode}: host method stays off`);
            assert.equal(Object.hasOwn(config, "auto_start"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().autoStart, false, `${mode}: restart canonical toggle`);
        assert.equal(restarted.getConfig().autoStartMethod, "unset", `${mode}: restart host method`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "auto_start"), false, `${mode}: restart alias`);
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed auto_start alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_AUTO_START_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_AUTO_START_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        autoStart: false,
        autoStartMethod: "unset",
        auto_start: true
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ auto_start: { marker: aliasCanary }, password: passwordCanary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    await assertSharedPasswordProtected(store, inner, "before-password", "the old password authority stays exact");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("auto_start_method alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ autoStartMethod: "unset", auto_start_method: "launch-agent" });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_AUTO_START_METHOD_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            autoStartMethod: "login-item",
            auto_start_method: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.autoStartMethod, "login-item", `${mode}: canonical host method commits exactly`);
            assert.equal(Object.hasOwn(config, "auto_start_method"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().autoStartMethod, "login-item", `${mode}: restart canonical method`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "auto_start_method"), false, `${mode}: restart alias`);
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed auto_start_method alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_AUTO_START_METHOD_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_AUTO_START_METHOD_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        autoStartMethod: "unset",
        auto_start_method: "launch-agent"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ auto_start_method: { marker: aliasCanary }, password: passwordCanary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    await assertSharedPasswordProtected(store, inner, "before-password", "the old password authority stays exact");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
});

test("enable_private_api alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ enable_private_api: true });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(store.getConfig().enablePrivateApi, false, `${mode}: canonical runtime flag defaults off`);
        assert.equal(store.getConfig().enable_private_api, true, `${mode}: healthy alias stays exact`);
        assert.equal(inner.getConfig().enablePrivateApi, false, `${mode}: inner canonical flag defaults off`);
        assert.equal(inner.getConfig().enable_private_api, true, `${mode}: inner alias stays exact`);

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_MESSAGES_PRIVATE_API_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            enablePrivateApi: true,
            enable_private_api: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.enablePrivateApi, true, `${mode}: canonical runtime flag commits exactly`);
            assert.equal(Object.hasOwn(config, "enable_private_api"), false, `${mode}: alias is removed`);
        }
        const rawAfterCommit = rawPersisted(inner);
        assert.ok(!rawAfterCommit.includes('"enable_private_api"'), `${mode}: raw storage has no retired alias`);
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawAfterCommit.includes(password), "plaintext stays out of config and ciphertext storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().enablePrivateApi, true, `${mode}: restart canonical flag`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "enable_private_api"),
            false,
            `${mode}: restart alias stays absent`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves raw storage byte-stable`);
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed enable_private_api alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_MESSAGES_PRIVATE_API_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_MESSAGES_PRIVATE_API_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        enable_private_api: true
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    assert.equal(store.getConfig().enablePrivateApi, false, "canonical runtime flag defaults off");
    assert.equal(store.getConfig().enable_private_api, true, "healthy alias stays exact before rejection");

    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const rawBefore = rawPersisted(inner);

    await assert.rejects(
        store.setConfig({ enable_private_api: { marker: aliasCanary }, password: passwordCanary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(rawPersisted(inner), rawBefore, "raw config and ciphertext stay byte-stable");
    await assertSharedPasswordProtected(store, inner, "before-password", "the old password authority stays exact");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
});

test("tls_enabled alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ tls_enabled: true });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(store.getConfig().tlsEnabled, false, `${mode}: canonical listener gate defaults off`);
        assert.equal(store.getConfig().tls_enabled, true, `${mode}: healthy alias stays exact`);
        assert.equal(inner.getConfig().tlsEnabled, false, `${mode}: inner canonical listener gate defaults off`);
        assert.equal(inner.getConfig().tls_enabled, true, `${mode}: inner alias stays exact`);

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_TLS_ENABLED_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            tlsEnabled: true,
            tls_enabled: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.tlsEnabled, true, `${mode}: canonical listener gate commits exactly`);
            assert.equal(Object.hasOwn(config, "tls_enabled"), false, `${mode}: alias is removed`);
        }
        const rawAfterCommit = rawPersisted(inner);
        assert.ok(!rawAfterCommit.includes('"tls_enabled"'), `${mode}: raw storage has no retired alias`);
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawAfterCommit.includes(password), "plaintext stays out of config and ciphertext storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().tlsEnabled, true, `${mode}: restart canonical listener gate`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_enabled"), false, `${mode}: restart alias stays absent`);
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves raw storage byte-stable`);
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed tls_enabled alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_TLS_ENABLED_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_TLS_ENABLED_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        tls_enabled: true
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    assert.equal(store.getConfig().tlsEnabled, false, "canonical listener gate defaults off");
    assert.equal(store.getConfig().tls_enabled, true, "healthy alias stays exact before rejection");

    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const rawBefore = rawPersisted(inner);

    await assert.rejects(
        store.setConfig({ tls_enabled: { marker: aliasCanary }, password: passwordCanary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(rawPersisted(inner), rawBefore, "raw config and ciphertext stay byte-stable");
    await assertSharedPasswordProtected(store, inner, "before-password", "the old password authority stays exact");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
});

test("tls_port alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ tls_port: 8443 });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(store.getConfig().tlsPort, 1235, `${mode}: canonical listener port keeps its default`);
        assert.equal(store.getConfig().tls_port, 8443, `${mode}: healthy alias stays exact`);
        assert.equal(inner.getConfig().tlsPort, 1235, `${mode}: inner canonical listener port keeps its default`);
        assert.equal(inner.getConfig().tls_port, 8443, `${mode}: inner alias stays exact`);

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_TLS_PORT_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            tlsPort: 9443,
            tls_port: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.tlsPort, 9443, `${mode}: canonical listener port commits exactly`);
            assert.equal(Object.hasOwn(config, "tls_port"), false, `${mode}: alias is removed`);
        }
        const rawAfterCommit = rawPersisted(inner);
        assert.ok(!rawAfterCommit.includes('"tls_port"'), `${mode}: raw storage has no retired alias`);
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawAfterCommit.includes(password), "plaintext stays out of config and ciphertext storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().tlsPort, 9443, `${mode}: restart canonical listener port`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_port"), false, `${mode}: restart alias stays absent`);
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves raw storage byte-stable`);
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("tls_mode alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ tls_mode: "letsencrypt" });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(store.getConfig().tlsMode, "self-signed", `${mode}: canonical certificate mode keeps its default`);
        assert.equal(store.getConfig().tls_mode, "letsencrypt", `${mode}: healthy alias stays exact`);
        assert.equal(
            inner.getConfig().tlsMode,
            "self-signed",
            `${mode}: inner canonical certificate mode keeps its default`
        );
        assert.equal(inner.getConfig().tls_mode, "letsencrypt", `${mode}: inner alias stays exact`);

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_TLS_MODE_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            tlsMode: "custom",
            tls_mode: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.tlsMode, "custom", `${mode}: canonical certificate mode commits exactly`);
            assert.equal(Object.hasOwn(config, "tls_mode"), false, `${mode}: alias is removed`);
        }
        const rawAfterCommit = rawPersisted(inner);
        assert.ok(!rawAfterCommit.includes('"tls_mode"'), `${mode}: raw storage has no retired alias`);
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawAfterCommit.includes(password), "plaintext stays out of config and ciphertext storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().tlsMode, "custom", `${mode}: restart canonical certificate mode`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_mode"), false, `${mode}: restart alias stays absent`);
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves raw storage byte-stable`);
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("TLS certificate-path alias tombstones cross ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            tls_cert_path: "  ../legacy/Certificate File.pem  ",
            tls_key_path: "../legacy/Private Key.pem\n"
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.tlsCertPath, "", `${mode}: canonical certificate path keeps its default`);
            assert.equal(config.tlsKeyPath, "", `${mode}: canonical key path keeps its default`);
            assert.equal(
                config.tls_cert_path,
                "  ../legacy/Certificate File.pem  ",
                `${mode}: certificate alias stays exact`
            );
            assert.equal(config.tls_key_path, "../legacy/Private Key.pem\n", `${mode}: key alias stays exact`);
        }

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_TLS_CERTIFICATE_PATH_TOMBSTONE_PASSWORD_CANARY";
        const nextCertPath = "  ./current/Certificate File.pem  ";
        const nextKeyPath = "./current/Private Key.pem\n";

        await store.setConfig({
            tlsCertPath: nextCertPath,
            tls_cert_path: undefined,
            tlsKeyPath: nextKeyPath,
            tls_key_path: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.tlsCertPath, nextCertPath, `${mode}: canonical certificate path commits exactly`);
            assert.equal(config.tlsKeyPath, nextKeyPath, `${mode}: canonical key path commits exactly`);
            assert.equal(Object.hasOwn(config, "tls_cert_path"), false, `${mode}: certificate alias is removed`);
            assert.equal(Object.hasOwn(config, "tls_key_path"), false, `${mode}: key alias is removed`);
        }
        const rawAfterCommit = rawPersisted(inner);
        assert.ok(!rawAfterCommit.includes('"tls_cert_path"'), `${mode}: raw storage has no retired cert alias`);
        assert.ok(!rawAfterCommit.includes('"tls_key_path"'), `${mode}: raw storage has no retired key alias`);
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawAfterCommit.includes(password), "plaintext stays out of config and ciphertext storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().tlsCertPath, nextCertPath, `${mode}: restart certificate path`);
        assert.equal(restarted.getConfig().tlsKeyPath, nextKeyPath, `${mode}: restart key path`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "tls_cert_path"),
            false,
            `${mode}: restart certificate alias stays absent`
        );
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "tls_key_path"),
            false,
            `${mode}: restart key alias stays absent`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves raw storage byte-stable`);
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("ARCH-04 product-independent alias tombstones cross ordinary and atomic-password Vault writes", async t => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    const fixtures = [
        {
            name: "TLS domain",
            canonicalKey: "tlsDomain",
            aliasKey: "tls_domain",
            defaultValue: "",
            aliasValue: "  Legacy.MixedCase.Example.test\n  ",
            canonicalValue: "  Current.MixedCase.Example.test\n  "
        },
        {
            name: "RCS enabled",
            canonicalKey: "rcsEnabled",
            aliasKey: "rcs_enabled",
            defaultValue: false,
            aliasValue: true,
            canonicalValue: true
        },
        {
            name: "RCS ping minutes",
            canonicalKey: "rcsPingMinutes",
            aliasKey: "rcs_ping_minutes",
            defaultValue: 20,
            aliasValue: 239,
            canonicalValue: 37
        }
    ] as const;

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            for (const mode of ["ordinary", "atomic-password"] as const) {
                const secrets = new InMemorySecretStore();
                const inner = new RecordingStore({ [fixture.aliasKey]: fixture.aliasValue });
                const store = await VaultedConfigStore.create(inner, secrets, silent);

                for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
                    assert.deepEqual(
                        config[fixture.canonicalKey],
                        fixture.defaultValue,
                        `${mode}: alias-only load keeps the canonical default`
                    );
                    assert.deepEqual(
                        config[fixture.aliasKey],
                        fixture.aliasValue,
                        `${mode}: healthy alias stays byte/value exact`
                    );
                }

                inner.ordinaryWrites = 0;
                inner.atomicWrites = 0;
                const password = `VAULT_${fixture.aliasKey.toUpperCase()}_TOMBSTONE_PASSWORD_CANARY`;
                const patch: Record<string, unknown> = {
                    [fixture.canonicalKey]: fixture.canonicalValue,
                    [fixture.aliasKey]: undefined,
                    ...(mode === "atomic-password" ? { password } : {})
                };
                await store.setConfig(patch as never);

                for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
                    assert.deepEqual(
                        config[fixture.canonicalKey],
                        fixture.canonicalValue,
                        `${mode}: canonical value commits exactly`
                    );
                    assert.equal(Object.hasOwn(config, fixture.aliasKey), false, `${mode}: alias is removed`);
                }
                const rawAfterCommit = rawPersisted(inner);
                assert.equal(
                    rawAfterCommit.includes(`"${fixture.aliasKey}"`),
                    false,
                    `${mode}: raw storage has no retired alias`
                );
                assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
                assert.equal(
                    inner.atomicWrites,
                    mode === "atomic-password" ? 1 : 0,
                    `${mode}: atomic write count`
                );

                if (mode === "atomic-password") {
                    await assertSharedPasswordProtected(store, inner, password);
                    assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret Keychain item");
                    assert.equal(rawAfterCommit.includes(password), false, "plaintext stays out of persisted storage");
                }

                const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
                const restarted = await VaultedConfigStore.create(inner, secrets, silent);
                assert.deepEqual(
                    (restarted.getConfig() as unknown as Record<string, unknown>)[fixture.canonicalKey],
                    fixture.canonicalValue,
                    `${mode}: restart keeps the canonical value exact`
                );
                assert.equal(
                    Object.hasOwn(restarted.getConfig(), fixture.aliasKey),
                    false,
                    `${mode}: restart keeps the alias retired`
                );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
                assert.equal(
                    inner.ordinaryWrites + inner.atomicWrites,
                    writesBeforeRestart,
                    `${mode}: restart performs no rewrite`
                );
                assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves storage byte-stable`);
                assert.equal(rawPersisted(inner).includes(password), false, `${mode}: restart storage has no plaintext`);
            }
        });
    }
});

test("malformed ARCH-04 product-independent aliases block a mixed password before every Vault effect", async t => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const fixtures = [
        {
            name: "TLS domain",
            canonicalKey: "tlsDomain",
            aliasKey: "tls_domain",
            canonicalDefault: "",
            healthyAlias: "legacy.test"
        },
        {
            name: "RCS enabled",
            canonicalKey: "rcsEnabled",
            aliasKey: "rcs_enabled",
            canonicalDefault: false,
            healthyAlias: true
        },
        {
            name: "RCS ping minutes",
            canonicalKey: "rcsPingMinutes",
            aliasKey: "rcs_ping_minutes",
            canonicalDefault: 20,
            healthyAlias: 21
        }
    ] as const;

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            const passwordCanary = `VAULT_MALFORMED_${fixture.aliasKey.toUpperCase()}_PASSWORD_CANARY`;
            const aliasCanary = `VAULT_MALFORMED_${fixture.aliasKey.toUpperCase()}_ALIAS_CANARY`;
            const inner = new RecordingStore({
                password: "before-password",
                [fixture.aliasKey]: fixture.healthyAlias
            });
            const secrets = new RecordingSecrets();
            const log = recordingLogger();
            const store = await VaultedConfigStore.create(inner, secrets, log.logger);
            assert.deepEqual(
                (store.getConfig() as unknown as Record<string, unknown>)[fixture.canonicalKey],
                fixture.canonicalDefault,
                "alias-only load keeps the canonical runtime default"
            );
            assert.deepEqual(
                (store.getConfig() as unknown as Record<string, unknown>)[fixture.aliasKey],
                fixture.healthyAlias,
                "healthy alias is present before the rejected write"
            );

            inner.ordinaryWrites = 0;
            inner.atomicWrites = 0;
            secrets.writes = 0;
            secrets.deletes = 0;
            log.calls.length = 0;
            const configBefore = structuredClone(store.getConfig());
            const diskBefore = structuredClone(inner.getConfig());
            const envelopesBefore = inner.getSecretsBlob();
            const rawBefore = rawPersisted(inner);
            const isRcsRangeCase = fixture.canonicalKey === "rcsPingMinutes";
            const malformedPatch = {
                [isRcsRangeCase ? fixture.canonicalKey : fixture.aliasKey]: isRcsRangeCase
                    ? 240
                    : { marker: aliasCanary },
                ...(isRcsRangeCase ? { [fixture.aliasKey]: undefined } : {}),
                password: passwordCanary
            };

            await assert.rejects(
                store.setConfig(malformedPatch as never),
                error => error instanceof z.ZodError
            );

            assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
            assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
            assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
            assert.equal(rawPersisted(inner), rawBefore, "raw config and ciphertext stay byte-stable");
            await assertSharedPasswordProtected(store, inner, "before-password", "old password authority stays exact");
            assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
            assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
            assert.equal(secrets.writes, 0, "the Keychain data-key store is not written");
            assert.equal(secrets.deletes, 0, "legacy Keychain items are not deleted");
            assert.deepEqual(log.calls, [], "the validation rejection is not logged");
            assert.equal(rawPersisted(inner).includes(aliasCanary), false, "malformed alias is not persisted");
            if (isRcsRangeCase) {
                assert.equal(rawPersisted(inner).includes('"rcsPingMinutes":240'), false, "overflow is not persisted");
            }
            assert.equal(rawPersisted(inner).includes(passwordCanary), false, "mixed password is not persisted");
        });
    }
});

test("tunnel_provider alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ tunnel_provider: "cloudflare" });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(store.getConfig().tunnelProvider, "none", `${mode}: canonical runtime provider defaults off`);
        assert.equal(store.getConfig().tunnel_provider, "cloudflare", `${mode}: healthy legacy alias stays exact`);
        assert.equal(inner.getConfig().tunnelProvider, "none", `${mode}: inner canonical provider defaults off`);
        assert.equal(inner.getConfig().tunnel_provider, "cloudflare", `${mode}: inner legacy alias stays exact`);

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_TUNNEL_PROVIDER_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            tunnelProvider: "zrok",
            tunnel_provider: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.tunnelProvider, "zrok", `${mode}: canonical runtime provider commits exactly`);
            assert.equal(Object.hasOwn(config, "tunnel_provider"), false, `${mode}: legacy alias is removed`);
        }
        const rawAfterCommit = rawPersisted(inner);
        assert.ok(!rawAfterCommit.includes('"tunnel_provider"'), `${mode}: raw storage has no retired alias`);
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawAfterCommit.includes(password), "plaintext stays out of config and ciphertext storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().tunnelProvider, "zrok", `${mode}: restart canonical runtime provider`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "tunnel_provider"),
            false,
            `${mode}: restart alias stays absent`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves raw storage byte-stable`);
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("malformed or unknown tunnel_provider aliases block a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const fixtures = [
        {
            name: "unknown string",
            value: "ngrok",
            canary: "ngrok"
        },
        {
            name: "non-string object",
            value: { marker: "VAULT_MALFORMED_TUNNEL_PROVIDER_ALIAS_CANARY" },
            canary: "VAULT_MALFORMED_TUNNEL_PROVIDER_ALIAS_CANARY"
        }
    ] as const;

    for (const fixture of fixtures) {
        const passwordCanary = `VAULT_MALFORMED_TUNNEL_PROVIDER_PASSWORD_CANARY_${fixture.name}`;
        const inner = new RecordingStore({
            password: "before-password",
            tunnel_provider: "cloudflare"
        });
        const secrets = new RecordingSecrets();
        const log = recordingLogger();
        const store = await VaultedConfigStore.create(inner, secrets, log.logger);
        assert.equal(store.getConfig().tunnelProvider, "none", `${fixture.name}: canonical runtime provider stays off`);
        assert.equal(
            store.getConfig().tunnel_provider,
            "cloudflare",
            `${fixture.name}: healthy alias stays exact before rejection`
        );

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        secrets.writes = 0;
        secrets.deletes = 0;
        log.calls.length = 0;
        const configBefore = structuredClone(store.getConfig());
        const diskBefore = structuredClone(inner.getConfig());
        const envelopesBefore = inner.getSecretsBlob();
        const rawBefore = rawPersisted(inner);

        await assert.rejects(
            store.setConfig({ tunnel_provider: fixture.value, password: passwordCanary } as never),
            error => error instanceof z.ZodError
        );

        assert.deepEqual(store.getConfig(), configBefore, `${fixture.name}: live config stays unchanged`);
        assert.deepEqual(inner.getConfig(), diskBefore, `${fixture.name}: persisted config stays unchanged`);
        assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, `${fixture.name}: ciphertext stays unchanged`);
        assert.equal(rawPersisted(inner), rawBefore, `${fixture.name}: raw state stays byte-stable`);
        await assertSharedPasswordProtected(
            store,
            inner,
            "before-password",
            `${fixture.name}: old password authority stays exact`
        );
        assert.equal(inner.ordinaryWrites, 0, `${fixture.name}: no ordinary commit is attempted`);
        assert.equal(inner.atomicWrites, 0, `${fixture.name}: no atomic commit is attempted`);
        assert.equal(secrets.writes, 0, `${fixture.name}: keychain data-key store is not written`);
        assert.equal(secrets.deletes, 0, `${fixture.name}: legacy keychain items are not deleted`);
        assert.deepEqual(log.calls, [], `${fixture.name}: validation rejection is not logged`);
        assert.ok(!rawPersisted(inner).includes(fixture.canary), `${fixture.name}: rejected alias is not persisted`);
        assert.ok(!rawPersisted(inner).includes(passwordCanary), `${fixture.name}: mixed password is not persisted`);
    }
});

test("enable_ft_private_api alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ enable_ft_private_api: true });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(store.getConfig().enableFtPrivateApi, false, `${mode}: canonical runtime flag defaults off`);
        assert.equal(store.getConfig().enable_ft_private_api, true, `${mode}: healthy alias stays exact`);
        assert.equal(inner.getConfig().enableFtPrivateApi, false, `${mode}: inner canonical flag defaults off`);
        assert.equal(inner.getConfig().enable_ft_private_api, true, `${mode}: inner alias stays exact`);

        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_FT_PRIVATE_API_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            enableFtPrivateApi: true,
            enable_ft_private_api: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.enableFtPrivateApi, true, `${mode}: canonical runtime flag commits exactly`);
            assert.equal(Object.hasOwn(config, "enable_ft_private_api"), false, `${mode}: alias is removed`);
        }
        const rawAfterCommit = rawPersisted(inner);
        assert.ok(!rawAfterCommit.includes('"enable_ft_private_api"'), `${mode}: raw storage has no retired alias`);
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawAfterCommit.includes(password), "plaintext stays out of config and ciphertext storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().enableFtPrivateApi, true, `${mode}: restart canonical flag`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "enable_ft_private_api"),
            false,
            `${mode}: restart alias stays absent`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves raw storage byte-stable`);
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed enable_ft_private_api alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_FT_PRIVATE_API_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_FT_PRIVATE_API_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        enable_ft_private_api: true
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    assert.equal(store.getConfig().enableFtPrivateApi, false, "canonical runtime flag defaults off");
    assert.equal(store.getConfig().enable_ft_private_api, true, "healthy alias stays exact before rejection");

    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const rawBefore = rawPersisted(inner);

    await assert.rejects(
        store.setConfig({ enable_ft_private_api: { marker: aliasCanary }, password: passwordCanary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(rawPersisted(inner), rawBefore, "raw config and ciphertext stay byte-stable");
    await assertSharedPasswordProtected(store, inner, "before-password", "the old password authority stays exact");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
});

test("encrypt_coms alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ encryptComs: false, encrypt_coms: true });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_ENCRYPT_COMS_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            encryptComs: true,
            encrypt_coms: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.encryptComs, true, `${mode}: canonical live encryption intent survives`);
            assert.equal(Object.hasOwn(config, "encrypt_coms"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().encryptComs, true, `${mode}: restart canonical flag`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "encrypt_coms"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed encrypt_coms alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_ENCRYPT_COMS_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_ENCRYPT_COMS_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        encryptComs: false,
        encrypt_coms: true
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            encrypt_coms: { marker: aliasCanary },
            password: passwordCanary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    await assertSharedPasswordProtected(store, inner, "before-password", "the old password authority stays exact");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("Find My startup alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            openFindmyOnStartup: false,
            open_findmy_on_startup: true
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_FINDMY_STARTUP_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            open_findmy_on_startup: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.openFindmyOnStartup, false, `${mode}: canonical false survives exactly`);
            assert.equal(Object.hasOwn(config, "open_findmy_on_startup"), false, `${mode}: alias is removed`);
        }
        assert.equal(
            rawPersisted(inner).includes("open_findmy_on_startup"),
            false,
            `${mode}: raw persistence retires the alias`
        );
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "the password is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "password plaintext stays out of persistence");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().openFindmyOnStartup, false, `${mode}: restart canonical false`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "open_findmy_on_startup"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed Find My startup alias blocks a mixed password before every downstream effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_FINDMY_STARTUP_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_FINDMY_STARTUP_ALIAS_CANARY";
    const inner = new RecordingStore({ password: "before-password", openFindmyOnStartup: false });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const publishedKeys: string[] = [];
    let launcherAdmissions = 0;
    const bus = new EventBus<ConfigEvents>();
    bus.on("config-changed", changes => {
        publishedKeys.push(...changes.map(change => change.key));
        if (changes.some(change => change.key === "openFindmyOnStartup" || change.key === "open_findmy_on_startup")) {
            launcherAdmissions += 1;
        }
    });
    const configService = new ConfigService(store, bus, log.logger);

    await assert.rejects(
        configService.update({
            open_findmy_on_startup: { marker: aliasCanary },
            password: passwordCanary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic password/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.deepEqual(publishedKeys, [], "no config event is published");
    assert.equal(launcherAdmissions, 0, "no event-driven launcher admission is possible");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("socket-port alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ socketPort: 4321, socket_port: 5678 });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_SOCKET_PORT_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            socket_port: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.socketPort, 4321, `${mode}: canonical port survives exactly`);
            assert.equal(Object.hasOwn(config, "socket_port"), false, `${mode}: alias is removed`);
        }
        assert.equal(
            rawPersisted(inner).includes("socket_port"),
            false,
            `${mode}: raw persistence retires the alias`
        );
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "the password is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "password plaintext stays out of persistence");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().socketPort, 4321, `${mode}: restart canonical port`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "socket_port"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed socket-port alias blocks a mixed password before every downstream effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_SOCKET_PORT_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_SOCKET_PORT_ALIAS_CANARY";
    const inner = new RecordingStore({ password: "before-password", socketPort: 4321 });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const publishedKeys: string[] = [];
    let listenerEffects = 0;
    let postCommitEffects = 0;
    const bus = new EventBus<ConfigEvents>();
    bus.on("config-changed", changes => {
        publishedKeys.push(...changes.map(change => change.key));
        if (changes.some(change => change.key === "socketPort" || change.key === "socket_port")) {
            listenerEffects += 1;
        }
    });
    const configService = new ConfigService(store, bus, log.logger);

    await assert.rejects(
        configService.update(
            {
                socket_port: { marker: aliasCanary },
                password: passwordCanary
            } as never,
            () => {
                postCommitEffects += 1;
            }
        ),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic password/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.deepEqual(publishedKeys, [], "no config event is published");
    assert.equal(listenerEffects, 0, "no event-driven listener effect is possible");
    assert.equal(postCommitEffects, 0, "the post-commit callback is not admitted");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("message-backup SMB username alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            messageBackupSmbUsername: "canonical-user",
            message_backup_smb_username: "legacy-user"
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const smbPassword = "VAULT_MESSAGE_BACKUP_SMB_USERNAME_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            message_backup_smb_username: undefined,
            ...(mode === "atomic-secret" ? { messageBackupSmbPassword: smbPassword } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.messageBackupSmbUsername, "canonical-user", `${mode}: canonical username survives`);
            assert.equal(
                Object.hasOwn(config, "message_backup_smb_username"),
                false,
                `${mode}: alias is removed`
            );
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().messageBackupSmbPassword, smbPassword, "live secret is hydrated");
            assert.equal(inner.getConfig().messageBackupSmbPassword, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "messageBackupSmbPassword"), smbPassword);
            assert.ok(!rawPersisted(inner).includes(smbPassword), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().messageBackupSmbUsername, "canonical-user", `${mode}: restart canonical`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "message_backup_smb_username"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            restarted.getConfig().messageBackupSmbPassword,
            mode === "atomic-secret" ? smbPassword : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed message-backup SMB username alias blocks a mixed SMB password before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_MESSAGE_BACKUP_SMB_USERNAME_PASSWORD_CANARY";
    const inner = new RecordingStore({ messageBackupSmbUsername: "before-user" });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            message_backup_smb_username: { marker: canary },
            messageBackupSmbPassword: canary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed SMB password is not persisted");
});

test("message-backup interval alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            messageBackupInterval: "weekly",
            message_backup_interval: "hourly"
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_MESSAGE_BACKUP_INTERVAL_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            message_backup_interval: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.messageBackupInterval, "weekly", `${mode}: canonical cadence survives`);
            assert.equal(
                Object.hasOwn(config, "message_backup_interval"),
                false,
                `${mode}: alias is removed`
            );
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.ok(!rawPersisted(inner).includes(password), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().messageBackupInterval, "weekly", `${mode}: restart canonical`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "message_backup_interval"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed message-backup interval alias blocks a mixed password before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_MESSAGE_BACKUP_INTERVAL_PASSWORD_CANARY";
    const inner = new RecordingStore({ password: "before-password", messageBackupInterval: "daily" });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ message_backup_interval: "monthly", password: canary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed password is not persisted");
});

test("message-backup retain-snapshots alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            messageBackupRetainSnapshots: 7,
            message_backup_retain_snapshots: 11
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_MESSAGE_BACKUP_RETAIN_SNAPSHOTS_PASSWORD_CANARY";

        await store.setConfig({
            message_backup_retain_snapshots: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.messageBackupRetainSnapshots, 7, `${mode}: canonical retention survives exactly`);
            assert.equal(
                Object.hasOwn(config, "message_backup_retain_snapshots"),
                false,
                `${mode}: alias is removed`
            );
        }
        assert.equal(
            rawPersisted(inner).includes("message_backup_retain_snapshots"),
            false,
            `${mode}: raw persistence retires the alias`
        );
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "the password is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "password plaintext stays out of persistence");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().messageBackupRetainSnapshots, 7, `${mode}: restart canonical retention`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "message_backup_retain_snapshots"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed message-backup retain-snapshots alias blocks a mixed password before every effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MESSAGE_BACKUP_RETAIN_SNAPSHOTS_PASSWORD_REJECTION_CANARY";
    const aliasCanary = "VAULT_MESSAGE_BACKUP_RETAIN_SNAPSHOTS_ALIAS_REJECTION_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        messageBackupRetainSnapshots: 7,
        message_backup_retain_snapshots: 11
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const publishedKeys: string[] = [];
    let retentionEffects = 0;
    let postCommitEffects = 0;
    const bus = new EventBus<ConfigEvents>();
    bus.on("config-changed", changes => {
        publishedKeys.push(...changes.map(change => change.key));
        if (
            changes.some(
                change =>
                    change.key === "messageBackupRetainSnapshots" ||
                    change.key === "message_backup_retain_snapshots"
            )
        ) {
            retentionEffects += 1;
        }
    });
    const configService = new ConfigService(store, bus, log.logger);

    await assert.rejects(
        configService.update(
            {
                message_backup_retain_snapshots: { marker: aliasCanary },
                password: passwordCanary
            } as never,
            () => {
                postCommitEffects += 1;
            }
        ),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic password/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.deepEqual(publishedKeys, [], "no config event is published");
    assert.equal(retentionEffects, 0, "no retention effect is possible");
    assert.equal(postCommitEffects, 0, "the post-commit callback is not admitted");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("message-backup destination-type alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            messageBackupDestinationType: "folder",
            message_backup_destination_type: "smb"
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_MESSAGE_BACKUP_DESTINATION_TYPE_PASSWORD_CANARY";

        await store.setConfig({
            message_backup_destination_type: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.messageBackupDestinationType, "folder", `${mode}: canonical destination survives`);
            assert.equal(
                Object.hasOwn(config, "message_backup_destination_type"),
                false,
                `${mode}: alias is removed`
            );
        }
        assert.equal(
            rawPersisted(inner).includes("message_backup_destination_type"),
            false,
            `${mode}: raw persistence retires the alias`
        );
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "the password is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "password plaintext stays out of persistence");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(
            restarted.getConfig().messageBackupDestinationType,
            "folder",
            `${mode}: restart canonical destination`
        );
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "message_backup_destination_type"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed message-backup destination-type alias blocks a mixed password before every effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MESSAGE_BACKUP_DESTINATION_TYPE_PASSWORD_REJECTION_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        messageBackupDestinationType: "folder",
        message_backup_destination_type: "smb"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const publishedKeys: string[] = [];
    let destinationEffects = 0;
    let postCommitEffects = 0;
    const bus = new EventBus<ConfigEvents>();
    bus.on("config-changed", changes => {
        publishedKeys.push(...changes.map(change => change.key));
        if (
            changes.some(
                change =>
                    change.key === "messageBackupDestinationType" ||
                    change.key === "message_backup_destination_type"
            )
        ) {
            destinationEffects += 1;
        }
    });
    const configService = new ConfigService(store, bus, log.logger);

    await assert.rejects(
        configService.update(
            {
                message_backup_destination_type: "ftp",
                password: passwordCanary
            } as never,
            () => {
                postCommitEffects += 1;
            }
        ),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic password/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.deepEqual(publishedKeys, [], "no config event is published");
    assert.equal(destinationEffects, 0, "no destination effect is possible");
    assert.equal(postCommitEffects, 0, "the post-commit callback is not admitted");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.equal(rawPersisted(inner).includes("ftp"), false, "the malformed alias is not persisted");
});

test("message-backup folder-path alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const canonicalPath = "/Volumes/Canonical Backups";
        const legacyPath = "/Users/legacy/Private Backups";
        const inner = new RecordingStore({
            messageBackupFolderPath: canonicalPath,
            message_backup_folder_path: legacyPath
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_MESSAGE_BACKUP_FOLDER_PATH_PASSWORD_CANARY";

        await store.setConfig({
            message_backup_folder_path: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.messageBackupFolderPath, canonicalPath, `${mode}: canonical folder path survives`);
            assert.equal(
                Object.hasOwn(config, "message_backup_folder_path"),
                false,
                `${mode}: alias is removed`
            );
        }
        assert.equal(
            rawPersisted(inner).includes("message_backup_folder_path"),
            false,
            `${mode}: raw persistence retires the alias key`
        );
        assert.equal(
            rawPersisted(inner).includes(legacyPath),
            false,
            `${mode}: raw persistence retires the private alias value`
        );
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "the password is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "password plaintext stays out of persistence");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(
            restarted.getConfig().messageBackupFolderPath,
            canonicalPath,
            `${mode}: restart canonical folder path`
        );
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "message_backup_folder_path"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed message-backup folder-path alias blocks a mixed password before every effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const privatePathCanary = "/Users/private/VAULT_MESSAGE_BACKUP_FOLDER_PATH_REJECTION_CANARY";
    const passwordCanary = "VAULT_MESSAGE_BACKUP_FOLDER_PATH_PASSWORD_REJECTION_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        messageBackupFolderPath: "/Volumes/Canonical Backups",
        message_backup_folder_path: "/Volumes/Legacy Backups"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const publishedKeys: string[] = [];
    let folderPathEffects = 0;
    let postCommitEffects = 0;
    const bus = new EventBus<ConfigEvents>();
    bus.on("config-changed", changes => {
        publishedKeys.push(...changes.map(change => change.key));
        if (
            changes.some(
                change => change.key === "messageBackupFolderPath" || change.key === "message_backup_folder_path"
            )
        ) {
            folderPathEffects += 1;
        }
    });
    const configService = new ConfigService(store, bus, log.logger);

    await assert.rejects(
        configService.update(
            {
                message_backup_folder_path: { path: privatePathCanary },
                password: passwordCanary
            } as never,
            () => {
                postCommitEffects += 1;
            }
        ),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic password/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.deepEqual(publishedKeys, [], "no config event is published");
    assert.equal(folderPathEffects, 0, "no folder-path effect is possible");
    assert.equal(postCommitEffects, 0, "the post-commit callback is not admitted");
    const observable = JSON.stringify({
        live: store.getConfig(),
        disk: inner.getConfig(),
        envelopes: inner.getSecretsBlob(),
        logs: log.calls,
        publishedKeys
    });
    assert.equal(observable.includes(privatePathCanary), false, "the private path is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
    assert.equal(rawPersisted(inner).includes(privatePathCanary), false, "the malformed path is not persisted");
    assert.equal(rawPersisted(inner).includes(passwordCanary), false, "the mixed password is not persisted");
});

test("message-backup enabled alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            messageBackupEnabled: true,
            message_backup_enabled: false
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_MESSAGE_BACKUP_ENABLED_PASSWORD_CANARY";

        await store.setConfig({
            message_backup_enabled: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.messageBackupEnabled, true, `${mode}: canonical enabled setting survives`);
            assert.equal(Object.hasOwn(config, "message_backup_enabled"), false, `${mode}: alias is removed`);
        }
        const durableRaw = rawPersisted(inner);
        assert.equal(
            durableRaw.includes("message_backup_enabled"),
            false,
            `${mode}: raw persistence retires the alias key`
        );
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "the password is never a per-secret keychain item");
            assert.equal(durableRaw.includes(password), false, "password plaintext stays out of persistence");
        }

        const envelopesBeforeRestart = inner.getSecretsBlob();
        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().messageBackupEnabled, true, `${mode}: restart canonical enabled setting`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "message_backup_enabled"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(rawPersisted(inner), durableRaw, `${mode}: restart leaves raw persistence byte-stable`);
        assert.deepEqual(inner.getSecretsBlob(), envelopesBeforeRestart, `${mode}: restart preserves ciphertext`);
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed message-backup enabled alias blocks a mixed password before every effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const privateFlagCanary = "VAULT_MESSAGE_BACKUP_ENABLED_REJECTION_CANARY";
    const passwordCanary = "VAULT_MESSAGE_BACKUP_ENABLED_PASSWORD_REJECTION_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        messageBackupEnabled: false,
        message_backup_enabled: true
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    const publishedKeys: string[] = [];
    let backupEffects = 0;
    let postCommitEffects = 0;
    const bus = new EventBus<ConfigEvents>();
    bus.on("config-changed", changes => {
        publishedKeys.push(...changes.map(change => change.key));
        if (
            changes.some(
                change => change.key === "messageBackupEnabled" || change.key === "message_backup_enabled"
            )
        ) {
            backupEffects += 1;
        }
    });
    const configService = new ConfigService(store, bus, log.logger);

    await assert.rejects(
        configService.update(
            {
                message_backup_enabled: { marker: privateFlagCanary },
                password: passwordCanary
            } as never,
            () => {
                postCommitEffects += 1;
            }
        ),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic password/config commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.deepEqual(publishedKeys, [], "no config event is published");
    assert.equal(backupEffects, 0, "no backup enablement effect is possible");
    assert.equal(postCommitEffects, 0, "the post-commit callback is not admitted");
    const observable = JSON.stringify({
        live: store.getConfig(),
        disk: inner.getConfig(),
        envelopes: inner.getSecretsBlob(),
        logs: log.calls,
        publishedKeys
    });
    assert.equal(observable.includes(privateFlagCanary), false, "the malformed flag is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
    assert.equal(rawPersisted(inner).includes(privateFlagCanary), false, "the malformed flag is not persisted");
    assert.equal(rawPersisted(inner).includes(passwordCanary), false, "the mixed password is not persisted");
});

test("message-backup SMB URL alias tombstone survives ordinary and atomic SMB-password rotation", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const oldPassword = `VAULT_MESSAGE_BACKUP_SMB_URL_OLD_PASSWORD_CANARY_${mode}`;
        const newPassword = `VAULT_MESSAGE_BACKUP_SMB_URL_NEW_PASSWORD_CANARY_${mode}`;
        const canonicalUrl = "smb://canonical-nas/backup";
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            messageBackupSmbUrl: canonicalUrl,
            message_backup_smb_url: "//legacy-nas/backup",
            messageBackupSmbPassword: oldPassword
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        const oldEnvelope = inner.getSecretsBlob().messageBackupSmbPassword;
        assert.equal(await storedSecret(inner, secrets, "messageBackupSmbPassword"), oldPassword);
        assert.equal(typeof oldEnvelope, "string", `${mode}: the starting password has ciphertext`);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;

        await store.setConfig({
            message_backup_smb_url: undefined,
            ...(mode === "atomic-password" ? { messageBackupSmbPassword: newPassword } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.messageBackupSmbUrl, canonicalUrl, `${mode}: canonical SMB URL survives`);
            assert.equal(Object.hasOwn(config, "message_backup_smb_url"), false, `${mode}: alias is removed`);
        }
        const expectedPassword = mode === "atomic-password" ? newPassword : oldPassword;
        const envelope = inner.getSecretsBlob().messageBackupSmbPassword;
        assert.equal(store.getConfig().messageBackupSmbPassword, expectedPassword, `${mode}: live password`);
        assert.equal(inner.getConfig().messageBackupSmbPassword, "", `${mode}: inner password stays redacted`);
        assert.equal(
            await storedSecret(inner, secrets, "messageBackupSmbPassword"),
            expectedPassword,
            `${mode}: ciphertext decrypts exactly`
        );
        assert.equal(typeof envelope, "string", `${mode}: password ciphertext is persisted`);
        assert.notEqual(envelope, expectedPassword, `${mode}: ciphertext is not password plaintext`);
        assert.equal(
            envelope === oldEnvelope,
            mode === "ordinary",
            `${mode}: only an atomic password rotation replaces ciphertext`
        );
        assert.equal(
            await secrets.get("messageBackupSmbPassword"),
            null,
            `${mode}: the password is never a per-secret keychain item`
        );
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        const durableRaw = rawPersisted(inner);
        assert.equal(durableRaw.includes("message_backup_smb_url"), false, `${mode}: raw alias is retired`);
        assert.equal(durableRaw.includes(oldPassword), false, `${mode}: old password plaintext is absent`);
        assert.equal(durableRaw.includes(newPassword), false, `${mode}: new password plaintext is absent`);
        const envelopesBeforeRestart = inner.getSecretsBlob();
        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().messageBackupSmbUrl, canonicalUrl, `${mode}: restart canonical SMB URL`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "message_backup_smb_url"),
            false,
            `${mode}: restart alias stays retired`
        );
        assert.equal(
            restarted.getConfig().messageBackupSmbPassword,
            expectedPassword,
            `${mode}: restart hydrates the password`
        );
        assert.equal(rawPersisted(inner), durableRaw, `${mode}: restart leaves raw persistence byte-stable`);
        assert.deepEqual(inner.getSecretsBlob(), envelopesBeforeRestart, `${mode}: restart preserves ciphertext`);
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("invalid SMB URL winners block a mixed SMB password before every Vault and admin effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const typeCanary = "VAULT_MESSAGE_BACKUP_SMB_URL_TYPE_REJECTION_CANARY";
    const credentialCanary = "VAULT_MESSAGE_BACKUP_SMB_URL_CREDENTIAL_REJECTION_CANARY";
    const fixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        canaries: string[];
    }> = [
        {
            name: "later non-string alias",
            input: {
                messageBackupSmbUrl: "smb://accepted-loser/backup",
                message_backup_smb_url: { marker: typeCanary },
                message_backup_smb_password: "VAULT_MESSAGE_BACKUP_SMB_URL_TYPE_PASSWORD_CANARY"
            },
            canaries: [typeCanary, "VAULT_MESSAGE_BACKUP_SMB_URL_TYPE_PASSWORD_CANARY"]
        },
        {
            name: "later credential-bearing canonical URL",
            input: {
                message_backup_smb_url: "//accepted-loser/backup",
                messageBackupSmbUrl: `smb://user:${credentialCanary}@nas/backup`,
                message_backup_smb_password: "VAULT_MESSAGE_BACKUP_SMB_URL_CREDENTIAL_PASSWORD_CANARY"
            },
            canaries: [credentialCanary, "VAULT_MESSAGE_BACKUP_SMB_URL_CREDENTIAL_PASSWORD_CANARY"]
        }
    ];

    for (const fixture of fixtures) {
        const inner = new RecordingStore({
            messageBackupSmbUrl: "smb://before-nas/backup",
            message_backup_smb_url: "//before-legacy/backup",
            messageBackupSmbPassword: "before-smb-password"
        });
        const secrets = new RecordingSecrets();
        const log = recordingLogger();
        const store = await VaultedConfigStore.create(inner, secrets, log.logger);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        secrets.writes = 0;
        secrets.deletes = 0;
        log.calls.length = 0;
        const configBefore = structuredClone(store.getConfig());
        const diskBefore = structuredClone(inner.getConfig());
        const envelopesBefore = inner.getSecretsBlob();
        const rawBefore = rawPersisted(inner);
        const publishedKeys: string[] = [];
        let backupEffects = 0;
        const bus = new EventBus<ConfigEvents>();
        bus.on("config-changed", changes => {
            publishedKeys.push(...changes.map(change => change.key));
            if (
                changes.some(
                    change => change.key === "messageBackupSmbUrl" || change.key === "message_backup_smb_url"
                )
            ) {
                backupEffects += 1;
            }
        });
        const configService = new ConfigService(store, bus, log.logger);
        const emitted: Array<{ event: string; data: unknown }> = [];
        let postCommitEffects = 0;
        const operation = buildAdminOperations({
            configService,
            health: () => ({}),
            version: "test",
            startedAt: 0,
            emit: (event, data) => {
                postCommitEffects += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;

        const response = await executeOperation(
            operation,
            { input: fixture.input, trusted: true },
            { logger: log.logger },
            { password: "pw" }
        );

        assert.equal(response.status, 400, `${fixture.name}: fixed validation status`);
        assert.deepEqual(response.error, {
            message: "configuration patch validation failed",
            type: "validation",
            retryable: false
        });
        assert.deepEqual(store.getConfig(), configBefore, `${fixture.name}: live config stays unchanged`);
        assert.deepEqual(inner.getConfig(), diskBefore, `${fixture.name}: persisted config stays unchanged`);
        assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, `${fixture.name}: ciphertext stays unchanged`);
        assert.equal(rawPersisted(inner), rawBefore, `${fixture.name}: raw persistence stays byte-stable`);
        assert.equal(inner.ordinaryWrites, 0, `${fixture.name}: no ordinary commit is attempted`);
        assert.equal(inner.atomicWrites, 0, `${fixture.name}: no atomic secret commit is attempted`);
        assert.equal(secrets.writes, 0, `${fixture.name}: the keychain data key is not written`);
        assert.equal(secrets.deletes, 0, `${fixture.name}: no keychain item is deleted`);
        assert.deepEqual(log.calls, [], `${fixture.name}: the fixed validation rejection is not logged`);
        assert.deepEqual(publishedKeys, [], `${fixture.name}: no config event is published`);
        assert.equal(backupEffects, 0, `${fixture.name}: no backup effect is possible`);
        assert.deepEqual(emitted, [], `${fixture.name}: no legacy config event is emitted`);
        assert.equal(postCommitEffects, 0, `${fixture.name}: no post-commit publisher is admitted`);
        const observable = JSON.stringify({
            response,
            live: store.getConfig(),
            disk: inner.getConfig(),
            envelopes: inner.getSecretsBlob(),
            logs: log.calls,
            publishedKeys,
            emitted
        });
        for (const canary of fixture.canaries) {
            assert.equal(observable.includes(canary), false, `${fixture.name}: ${canary} is not reflected`);
            assert.equal(rawPersisted(inner).includes(canary), false, `${fixture.name}: ${canary} is not persisted`);
        }
    }
});

test("ACME email alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            acmeEmail: "canonical@example.com",
            acme_email: "legacy@example.com"
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const apiToken = "VAULT_ACME_EMAIL_TOMBSTONE_CLOUDFLARE_TOKEN_CANARY";

        await store.setConfig({
            acme_email: undefined,
            ...(mode === "atomic-secret" ? { cloudflareDdnsApiToken: apiToken } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.acmeEmail, "canonical@example.com", `${mode}: canonical email survives`);
            assert.equal(Object.hasOwn(config, "acme_email"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().cloudflareDdnsApiToken, apiToken, "live secret is hydrated");
            assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), apiToken);
            assert.ok(!rawPersisted(inner).includes(apiToken), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().acmeEmail, "canonical@example.com", `${mode}: restart canonical`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "acme_email"), false, `${mode}: restart alias`);
        assert.equal(
            restarted.getConfig().cloudflareDdnsApiToken,
            mode === "atomic-secret" ? apiToken : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed ACME email alias blocks a mixed Cloudflare token before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_ACME_EMAIL_CLOUDFLARE_TOKEN_CANARY";
    const inner = new RecordingStore({
        acmeEmail: "before@example.com",
        cloudflareDdnsApiToken: "before-token"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ acme_email: { marker: canary }, cloudflareDdnsApiToken: canary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed Cloudflare token is not persisted");
});

test("ACME staging alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ acmeStaging: true, acme_staging: false });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const apiToken = "VAULT_ACME_STAGING_TOMBSTONE_CLOUDFLARE_TOKEN_CANARY";

        await store.setConfig({
            acme_staging: undefined,
            ...(mode === "atomic-secret" ? { cloudflareDdnsApiToken: apiToken } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.acmeStaging, true, `${mode}: canonical selection survives`);
            assert.equal(Object.hasOwn(config, "acme_staging"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().cloudflareDdnsApiToken, apiToken, "live secret is hydrated");
            assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), apiToken);
            assert.ok(!rawPersisted(inner).includes(apiToken), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().acmeStaging, true, `${mode}: restart canonical`);
        assert.equal(Object.hasOwn(restarted.getConfig(), "acme_staging"), false, `${mode}: restart alias`);
        assert.equal(
            restarted.getConfig().cloudflareDdnsApiToken,
            mode === "atomic-secret" ? apiToken : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed ACME staging alias blocks a mixed Cloudflare token before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_ACME_STAGING_CLOUDFLARE_TOKEN_CANARY";
    const inner = new RecordingStore({ acmeStaging: false, cloudflareDdnsApiToken: "before-token" });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ acme_staging: "true", cloudflareDdnsApiToken: canary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed Cloudflare token is not persisted");
});

test("Cloudflare DDNS enabled alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ cloudflareDdnsEnabled: false, cloudflare_ddns_enabled: true });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const apiToken = "VAULT_CLOUDFLARE_DDNS_ENABLED_TOMBSTONE_TOKEN_CANARY";

        await store.setConfig({
            cloudflare_ddns_enabled: undefined,
            ...(mode === "atomic-secret" ? { cloudflareDdnsApiToken: apiToken } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.cloudflareDdnsEnabled, false, `${mode}: canonical enablement survives`);
            assert.equal(Object.hasOwn(config, "cloudflare_ddns_enabled"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().cloudflareDdnsApiToken, apiToken, "live secret is hydrated");
            assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), apiToken);
            assert.ok(!rawPersisted(inner).includes(apiToken), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().cloudflareDdnsEnabled, false, `${mode}: restart canonical`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_enabled"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            restarted.getConfig().cloudflareDdnsApiToken,
            mode === "atomic-secret" ? apiToken : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed Cloudflare DDNS enabled alias blocks a mixed API token before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_CLOUDFLARE_DDNS_ENABLED_TOKEN_CANARY";
    const inner = new RecordingStore({ cloudflareDdnsEnabled: false, cloudflareDdnsApiToken: "before-token" });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ cloudflare_ddns_enabled: "false", cloudflareDdnsApiToken: canary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed API token is not persisted");
});

test("Cloudflare DDNS record alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            cloudflareDdnsRecord: "  Canonical.Example.TEST.  ",
            cloudflare_ddns_record: "  Legacy.Example.TEST.  "
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const apiToken = "VAULT_CLOUDFLARE_DDNS_RECORD_TOMBSTONE_TOKEN_CANARY";

        await store.setConfig({
            cloudflare_ddns_record: undefined,
            ...(mode === "atomic-secret" ? { cloudflareDdnsApiToken: apiToken } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(
                config.cloudflareDdnsRecord,
                "  Canonical.Example.TEST.  ",
                `${mode}: canonical record survives exactly`
            );
            assert.equal(Object.hasOwn(config, "cloudflare_ddns_record"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().cloudflareDdnsApiToken, apiToken, "live secret is hydrated");
            assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), apiToken);
            assert.ok(!rawPersisted(inner).includes(apiToken), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(
            restarted.getConfig().cloudflareDdnsRecord,
            "  Canonical.Example.TEST.  ",
            `${mode}: restart canonical record`
        );
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_record"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            restarted.getConfig().cloudflareDdnsApiToken,
            mode === "atomic-secret" ? apiToken : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed Cloudflare DDNS record alias blocks a mixed API token before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const tokenCanary = "VAULT_MALFORMED_CLOUDFLARE_DDNS_RECORD_TOKEN_CANARY";
    const aliasCanary = "VAULT_MALFORMED_CLOUDFLARE_DDNS_RECORD_ALIAS_CANARY";
    const inner = new RecordingStore({
        cloudflareDdnsRecord: "before.example.test",
        cloudflareDdnsApiToken: "before-token"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            cloudflare_ddns_record: { marker: aliasCanary },
            cloudflareDdnsApiToken: tokenCanary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(tokenCanary), "the mixed API token is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("Cloudflare DDNS zone alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            cloudflareDdnsZone: "  Canonical.Example.TEST.  ",
            cloudflare_ddns_zone: "  Legacy.Example.TEST.  "
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const apiToken = "VAULT_CLOUDFLARE_DDNS_ZONE_TOMBSTONE_TOKEN_CANARY";

        await store.setConfig({
            cloudflare_ddns_zone: undefined,
            ...(mode === "atomic-secret" ? { cloudflareDdnsApiToken: apiToken } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(
                config.cloudflareDdnsZone,
                "  Canonical.Example.TEST.  ",
                `${mode}: canonical zone survives exactly`
            );
            assert.equal(Object.hasOwn(config, "cloudflare_ddns_zone"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().cloudflareDdnsApiToken, apiToken, "live secret is hydrated");
            assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), apiToken);
            assert.ok(!rawPersisted(inner).includes(apiToken), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(
            restarted.getConfig().cloudflareDdnsZone,
            "  Canonical.Example.TEST.  ",
            `${mode}: restart canonical zone`
        );
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_zone"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            restarted.getConfig().cloudflareDdnsApiToken,
            mode === "atomic-secret" ? apiToken : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed Cloudflare DDNS zone alias blocks a mixed API token before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const tokenCanary = "VAULT_MALFORMED_CLOUDFLARE_DDNS_ZONE_TOKEN_CANARY";
    const aliasCanary = "VAULT_MALFORMED_CLOUDFLARE_DDNS_ZONE_ALIAS_CANARY";
    const inner = new RecordingStore({
        cloudflareDdnsZone: "before.example.test",
        cloudflareDdnsApiToken: "before-token"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            cloudflare_ddns_zone: { marker: aliasCanary },
            cloudflareDdnsApiToken: tokenCanary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(tokenCanary), "the mixed API token is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("Cloudflare DDNS proxied alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({ cloudflareDdnsProxied: false, cloudflare_ddns_proxied: true });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const apiToken = "VAULT_CLOUDFLARE_DDNS_PROXIED_TOMBSTONE_TOKEN_CANARY";

        await store.setConfig({
            cloudflare_ddns_proxied: undefined,
            ...(mode === "atomic-secret" ? { cloudflareDdnsApiToken: apiToken } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.cloudflareDdnsProxied, false, `${mode}: canonical proxy mode survives`);
            assert.equal(Object.hasOwn(config, "cloudflare_ddns_proxied"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().cloudflareDdnsApiToken, apiToken, "live secret is hydrated");
            assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), apiToken);
            assert.ok(!rawPersisted(inner).includes(apiToken), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().cloudflareDdnsProxied, false, `${mode}: restart canonical`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_proxied"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            restarted.getConfig().cloudflareDdnsApiToken,
            mode === "atomic-secret" ? apiToken : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed Cloudflare DDNS proxied alias blocks a mixed API token before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_CLOUDFLARE_DDNS_PROXIED_TOKEN_CANARY";
    const inner = new RecordingStore({ cloudflareDdnsProxied: false, cloudflareDdnsApiToken: "before-token" });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ cloudflare_ddns_proxied: "false", cloudflareDdnsApiToken: canary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed API token is not persisted");
});

test("Cloudflare DDNS interval alias tombstone crosses ordinary and atomic-secret Vault writes", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-secret"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            cloudflareDdnsIntervalSeconds: 600,
            cloudflare_ddns_interval_seconds: 60
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const apiToken = "VAULT_CLOUDFLARE_DDNS_INTERVAL_TOMBSTONE_TOKEN_CANARY";

        await store.setConfig({
            cloudflare_ddns_interval_seconds: undefined,
            ...(mode === "atomic-secret" ? { cloudflareDdnsApiToken: apiToken } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.cloudflareDdnsIntervalSeconds, 600, `${mode}: canonical cadence survives`);
            assert.equal(
                Object.hasOwn(config, "cloudflare_ddns_interval_seconds"),
                false,
                `${mode}: alias is removed`
            );
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-secret" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-secret") {
            assert.equal(store.getConfig().cloudflareDdnsApiToken, apiToken, "live secret is hydrated");
            assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "inner config stays redacted");
            assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), apiToken);
            assert.ok(!rawPersisted(inner).includes(apiToken), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().cloudflareDdnsIntervalSeconds, 600, `${mode}: restart canonical`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_interval_seconds"),
            false,
            `${mode}: restart alias`
        );
        assert.equal(
            restarted.getConfig().cloudflareDdnsApiToken,
            mode === "atomic-secret" ? apiToken : "",
            `${mode}: restart secret`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
    }
});

test("a malformed Cloudflare DDNS interval alias blocks a mixed API token before Vault effects", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const canary = "VAULT_MALFORMED_CLOUDFLARE_DDNS_INTERVAL_TOKEN_CANARY";
    const inner = new RecordingStore({
        cloudflareDdnsIntervalSeconds: 300,
        cloudflareDdnsApiToken: "before-token"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({ cloudflare_ddns_interval_seconds: 59, cloudflareDdnsApiToken: canary } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy key-store items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(canary), "the mixed API token is not persisted");
});

test("RCS discovery-minutes alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            rcsDiscoveryMinutes: 5,
            rcs_discovery_minutes: Number.MAX_VALUE
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_RCS_DISCOVERY_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            rcs_discovery_minutes: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.rcsDiscoveryMinutes, 5, `${mode}: canonical cadence survives exactly`);
            assert.equal(Object.hasOwn(config, "rcs_discovery_minutes"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().rcsDiscoveryMinutes, 5, `${mode}: restart canonical cadence`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "rcs_discovery_minutes"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed RCS discovery-minutes alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_RCS_DISCOVERY_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_RCS_DISCOVERY_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        rcsDiscoveryMinutes: 5,
        rcs_discovery_minutes: 9
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            rcs_discovery_minutes: { marker: aliasCanary },
            password: passwordCanary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("server-address alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const historicalCanonical = "http://public-legacy.example.test:1234";
        const inner = new RecordingStore({
            serverAddress: historicalCanonical,
            server_address: "https://legacy-alias.example.test:4321"
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_SERVER_ADDRESS_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            server_address: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(
                config.serverAddress,
                historicalCanonical,
                `${mode}: the historical canonical address survives exactly`
            );
            assert.equal(Object.hasOwn(config, "server_address"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "the password is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "password plaintext stays out of persistence");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(
            restarted.getConfig().serverAddress,
            historicalCanonical,
            `${mode}: restart preserves the canonical address exactly`
        );
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "server_address"),
            false,
            `${mode}: restart keeps the alias absent`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a non-string server-address alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_SERVER_ADDRESS_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_SERVER_ADDRESS_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        serverAddress: "https://before.example.test",
        server_address: "http://historical-public.example.test:1234"
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            server_address: { marker: aliasCanary },
            password: passwordCanary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    await assertSharedPasswordProtected(store, inner, "before-password", "the old password authority stays exact");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("RCS reconcile-enabled alias tombstone crosses ordinary and atomic-password Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    for (const mode of ["ordinary", "atomic-password"] as const) {
        const secrets = new InMemorySecretStore();
        const inner = new RecordingStore({
            rcsReconcileEnabled: false,
            rcs_reconcile_enabled: true
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        inner.ordinaryWrites = 0;
        inner.atomicWrites = 0;
        const password = "VAULT_RCS_RECONCILE_TOMBSTONE_PASSWORD_CANARY";

        await store.setConfig({
            rcs_reconcile_enabled: undefined,
            ...(mode === "atomic-password" ? { password } : {})
        });

        for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.rcsReconcileEnabled, false, `${mode}: canonical flag remains off exactly`);
            assert.equal(Object.hasOwn(config, "rcs_reconcile_enabled"), false, `${mode}: alias is removed`);
        }
        assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
        assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${mode}: atomic write count`);

        if (mode === "atomic-password") {
            await assertSharedPasswordProtected(store, inner, password);
            assert.equal(await secrets.get("password"), null, "plaintext is never a per-secret keychain item");
            assert.ok(!rawPersisted(inner).includes(password), "plaintext stays out of storage");
        }

        const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(restarted.getConfig().rcsReconcileEnabled, false, `${mode}: restart canonical flag`);
        assert.equal(
            Object.hasOwn(restarted.getConfig(), "rcs_reconcile_enabled"),
            false,
            `${mode}: restart alias`
        );
        await assertSharedPasswordState(
            restarted,
            inner,
            mode === "atomic-password" ? password : null,
            `${mode}: restart password state`
        );
        assert.equal(
            inner.ordinaryWrites + inner.atomicWrites,
            writesBeforeRestart,
            `${mode}: restart performs no rewrite`
        );
        assert.ok(!rawPersisted(inner).includes(password), `${mode}: restart storage has no plaintext`);
    }
});

test("a malformed RCS reconcile-enabled alias blocks a mixed password before every Vault effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    class RecordingSecrets extends InMemorySecretStore {
        writes = 0;
        deletes = 0;

        override async set(account: string, secret: string): Promise<void> {
            this.writes += 1;
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            this.deletes += 1;
            return super.delete(account);
        }
    }

    const passwordCanary = "VAULT_MALFORMED_RCS_RECONCILE_PASSWORD_CANARY";
    const aliasCanary = "VAULT_MALFORMED_RCS_RECONCILE_ALIAS_CANARY";
    const inner = new RecordingStore({
        password: "before-password",
        rcsReconcileEnabled: false,
        rcs_reconcile_enabled: true
    });
    const secrets = new RecordingSecrets();
    const log = recordingLogger();
    const store = await VaultedConfigStore.create(inner, secrets, log.logger);
    inner.ordinaryWrites = 0;
    inner.atomicWrites = 0;
    secrets.writes = 0;
    secrets.deletes = 0;
    log.calls.length = 0;
    const configBefore = structuredClone(store.getConfig());
    const diskBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();

    await assert.rejects(
        store.setConfig({
            rcs_reconcile_enabled: { marker: aliasCanary },
            password: passwordCanary
        } as never),
        error => error instanceof z.ZodError
    );

    assert.deepEqual(store.getConfig(), configBefore, "live config stays unchanged");
    assert.deepEqual(inner.getConfig(), diskBefore, "persisted config stays unchanged");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "ciphertext stays unchanged");
    assert.equal(inner.ordinaryWrites, 0, "no ordinary commit is attempted");
    assert.equal(inner.atomicWrites, 0, "no atomic commit is attempted");
    assert.equal(secrets.writes, 0, "the keychain data-key store is not written");
    assert.equal(secrets.deletes, 0, "legacy keychain items are not deleted");
    assert.deepEqual(log.calls, [], "the validation rejection is not logged");
    assert.ok(!rawPersisted(inner).includes(passwordCanary), "the mixed password is not persisted");
    assert.ok(!rawPersisted(inner).includes(aliasCanary), "the malformed alias is not persisted");
});

test("a missing encrypted-blob writer cannot silently redact or accept a credential", async () => {
    const migrationInner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "MIGRATION_CANARY" });
    await assert.rejects(
        VaultedConfigStore.create(withoutEnvelopeWriter(migrationInner), new InMemorySecretStore(), silent),
        error => error instanceof SecretStorageUnavailableError && error.status === 503
    );
    assert.equal(
        migrationInner.getConfig().cloudflareDdnsApiToken,
        "MIGRATION_CANARY",
        "startup aborts before redacting the only plaintext copy"
    );

    const writeInner = new InMemoryConfigStore({});
    const writeSecrets = new InMemorySecretStore();
    await VaultedConfigStore.create(writeInner, writeSecrets, silent);
    const store = await VaultedConfigStore.create(withoutEnvelopeWriter(writeInner), writeSecrets, silent);
    await assert.rejects(
        store.setConfig({ cloudflareDdnsApiToken: "NEW_WRITE_CANARY" } as never),
        error => error instanceof SecretStorageUnavailableError && error.status === 503
    );
    assert.ok(!rawPersisted(writeInner).includes("NEW_WRITE_CANARY"));
});

test("retired Zrok token envelopes are stripped and purged before any data-key read", async () => {
    const timeline: string[] = [];
    class TrackingStore extends InMemoryConfigStore {
        constructor() {
            super({}, { retiredZrokTokenCleanupComplete: false });
        }

        override async stripRetiredZrokTokenStorage() {
            timeline.push("store:strip");
            return super.stripRetiredZrokTokenStorage();
        }

        override async compact(): Promise<void> {
            timeline.push("store:compact");
            return super.compact();
        }

        override async setConfigAndSecrets(...args: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>) {
            timeline.push(
                Object.hasOwn(args[1], "__bbd_plaintext_purge_pending_v1__")
                    ? "store:marker-present"
                    : "store:marker-cleared"
            );
            return super.setConfigAndSecrets(...args);
        }
    }
    class UnavailableTrackingSecrets extends InMemorySecretStore {
        readonly reads: string[] = [];

        constructor() {
            super(false);
        }

        override async get(account: string): Promise<string | null> {
            this.reads.push(account);
            return super.get(account);
        }

        async peek(account: string): Promise<string | null> {
            return super.get(account);
        }
    }

    const inner = new TrackingStore();
    await inner.setConfigAndSecrets({}, {
        zrokToken: "RETIRED_CANONICAL_ENVELOPE_CANARY",
        zrok_token: "RETIRED_ALIAS_ENVELOPE_CANARY"
    });
    timeline.length = 0;
    const secrets = new UnavailableTrackingSecrets();

    await VaultedConfigStore.create(inner, secrets, silent);

    assert.deepEqual(inner.getSecretsBlob(), {}, "both envelopes and the completed purge marker are absent");
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), false, "Keychain cleanup remains pending");
    assert.equal(secrets.reads.includes("__bbd_secrets_data_key__"), false, "cleanup needs no data key");
    assert.equal(await secrets.peek("__bbd_secrets_data_key__"), null, "cleanup does not mint a data key");
    assert.deepEqual(timeline.slice(0, 3), ["store:strip", "store:compact", "store:marker-cleared"]);
});

test("retired Zrok Gator-Keychain cleanup retries throw, no-op, and partial failures", async t => {
    type FailureMode = "throw" | "noop";
    class CleanupSecrets extends InMemorySecretStore {
        readonly events: string[];
        readonly failures = new Map<string, FailureMode>();

        constructor(events: string[]) {
            super();
            this.events = events;
        }

        async seed(account: string, value: string): Promise<void> {
            await super.set(account, value);
        }

        override async available(): Promise<boolean> {
            this.events.push("secret:available");
            return super.available();
        }

        override async get(account: string): Promise<string | null> {
            this.events.push(`secret:get:${account}`);
            return super.get(account);
        }

        override async delete(account: string): Promise<void> {
            this.events.push(`secret:delete:${account}`);
            const mode = this.failures.get(account);
            if (mode === "throw") throw new Error("simulated retired-token deletion failure");
            if (mode === "noop") return;
            return super.delete(account);
        }
    }
    class CleanupStore extends InMemoryConfigStore {
        readonly events: string[];

        constructor(events: string[]) {
            super({}, { retiredZrokTokenCleanupComplete: false });
            this.events = events;
        }

        override async stripRetiredZrokTokenStorage() {
            this.events.push("store:strip");
            return super.stripRetiredZrokTokenStorage();
        }

        override async markRetiredZrokTokenCleanupComplete(): Promise<void> {
            this.events.push("store:mark-complete");
            return super.markRetiredZrokTokenCleanupComplete();
        }
    }

    const fixtures = [
        { name: "throw", failedAccount: "zrokToken", mode: "throw" },
        { name: "no-op", failedAccount: "zrokToken", mode: "noop" },
        { name: "partial second-account failure", failedAccount: "zrok_token", mode: "throw" }
    ] as const;
    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            const events: string[] = [];
            const inner = new CleanupStore(events);
            const secrets = new CleanupSecrets(events);
            await secrets.seed("zrokToken", "RETIRED_CANONICAL_KEYCHAIN_CANARY");
            await secrets.seed("zrok_token", "RETIRED_ALIAS_KEYCHAIN_CANARY");
            secrets.failures.set(fixture.failedAccount, fixture.mode);

            await VaultedConfigStore.create(inner, secrets, silent);

            assert.equal(inner.isRetiredZrokTokenCleanupComplete(), false, "partial cleanup is not acknowledged");
            assert.notEqual(await secrets.get(fixture.failedAccount), null, "the failed item remains for retry");
            const successfulAccount = fixture.failedAccount === "zrokToken" ? "zrok_token" : "zrokToken";
            assert.equal(await secrets.get(successfulAccount), null, "the independent account still cleans up");
            assert.equal(events.includes("store:mark-complete"), false, "completion is never written early");

            secrets.failures.clear();
            events.length = 0;
            await VaultedConfigStore.create(inner, secrets, silent);
            const retryStartupEvents = [...events];
            assert.equal(await secrets.get("zrokToken"), null);
            assert.equal(await secrets.get("zrok_token"), null);
            assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true);
            const markIndex = retryStartupEvents.indexOf("store:mark-complete");
            const lastReadbackIndex = Math.max(
                retryStartupEvents.lastIndexOf("secret:get:zrokToken"),
                retryStartupEvents.lastIndexOf("secret:get:zrok_token")
            );
            assert.ok(markIndex > lastReadbackIndex, "completion is written only after both readbacks");

            events.length = 0;
            await VaultedConfigStore.create(inner, secrets, silent);
            assert.deepEqual(
                events.filter(event => event.includes("zrokToken") || event.includes("zrok_token")),
                [],
                "a completed restart does not repeat Keychain cleanup"
            );
            assert.equal(events.includes("store:mark-complete"), false, "a completed restart is idempotent");
        });
    }
});

test("retired Zrok cleanup deletes present empty Keychain items and detects an empty no-op", async t => {
    class EmptyItemSecrets extends InMemorySecretStore {
        blockedAccount: string | null = null;

        override async delete(account: string): Promise<void> {
            if (account === this.blockedAccount) return;
            return super.delete(account);
        }
    }

    for (const blockedAccount of ["zrokToken", "zrok_token"] as const) {
        await t.test(blockedAccount, async () => {
            const inner = new InMemoryConfigStore({}, { retiredZrokTokenCleanupComplete: false });
            const secrets = new EmptyItemSecrets();
            await secrets.set("zrokToken", "");
            await secrets.set("zrok_token", "");
            secrets.blockedAccount = blockedAccount;

            await VaultedConfigStore.create(inner, secrets, silent);

            assert.equal(await secrets.get(blockedAccount), "", "a present empty item remains detectable");
            assert.equal(
                await secrets.get(blockedAccount === "zrokToken" ? "zrok_token" : "zrokToken"),
                null,
                "the other present empty item is deleted"
            );
            assert.equal(inner.isRetiredZrokTokenCleanupComplete(), false, "a silent no-op stays pending");

            secrets.blockedAccount = null;
            await VaultedConfigStore.create(inner, secrets, silent);
            assert.equal(await secrets.get("zrokToken"), null);
            assert.equal(await secrets.get("zrok_token"), null);
            assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true);
        });
    }
});

test("retired Zrok cleanup defers while Keychain is unavailable and completes after unlock", async () => {
    class TrackingSecrets extends InMemorySecretStore {
        readonly reads: string[] = [];

        override async get(account: string): Promise<string | null> {
            this.reads.push(account);
            return super.get(account);
        }

        async peek(account: string): Promise<string | null> {
            return super.get(account);
        }
    }

    const inner = new InMemoryConfigStore({}, { retiredZrokTokenCleanupComplete: false });
    const secrets = new TrackingSecrets(false);
    await secrets.set("zrokToken", "RETIRED_UNAVAILABLE_CANONICAL_CANARY");
    await secrets.set("zrok_token", "RETIRED_UNAVAILABLE_ALIAS_CANARY");

    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), false);
    assert.equal(secrets.reads.includes("zrokToken"), false, "locked Keychain items are not probed");
    assert.equal(secrets.reads.includes("zrok_token"), false, "locked Keychain items are not probed");
    assert.notEqual(await secrets.peek("zrokToken"), null, "canonical item remains for the retry");
    assert.notEqual(await secrets.peek("zrok_token"), null, "alias item remains for the retry");

    secrets.setAvailable(true);
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(await secrets.get("zrokToken"), null);
    assert.equal(await secrets.get("zrok_token"), null);
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true);
});

test("retired Zrok completion retries after a final-marker failure and remains idempotent", async () => {
    const events: string[] = [];
    class FailingCompletionStore extends InMemoryConfigStore {
        failCompletion = true;

        constructor() {
            super({}, { retiredZrokTokenCleanupComplete: false });
        }

        override async markRetiredZrokTokenCleanupComplete(): Promise<void> {
            events.push("store:mark-complete");
            if (this.failCompletion) throw new Error("simulated completion-marker failure");
            return super.markRetiredZrokTokenCleanupComplete();
        }
    }
    class TrackingSecrets extends InMemorySecretStore {
        override async get(account: string): Promise<string | null> {
            events.push(`secret:get:${account}`);
            return super.get(account);
        }

        override async delete(account: string): Promise<void> {
            events.push(`secret:delete:${account}`);
            return super.delete(account);
        }
    }

    const inner = new FailingCompletionStore();
    const secrets = new TrackingSecrets();
    await secrets.set("zrokToken", "RETIRED_MARKER_CANONICAL_CANARY");
    await secrets.set("zrok_token", "RETIRED_MARKER_ALIAS_CANARY");
    events.length = 0;
    await VaultedConfigStore.create(inner, secrets, silent);
    const failedMarkerStartupEvents = [...events];
    assert.equal(await secrets.get("zrokToken"), null, "Keychain cleanup commits before the marker attempt");
    assert.equal(await secrets.get("zrok_token"), null, "both items are already absent");
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), false, "failed final marker remains pending");
    const firstMark = failedMarkerStartupEvents.indexOf("store:mark-complete");
    const lastReadback = Math.max(
        failedMarkerStartupEvents.lastIndexOf("secret:get:zrokToken"),
        failedMarkerStartupEvents.lastIndexOf("secret:get:zrok_token")
    );
    assert.ok(firstMark > lastReadback, "the marker is attempted only after both deletion readbacks");

    inner.failCompletion = false;
    events.length = 0;
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true, "the next boot records completion");

    events.length = 0;
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(events.includes("store:mark-complete"), false);
    assert.deepEqual(
        events.filter(event => event.includes("zrokToken") || event.includes("zrok_token")),
        [],
        "completed cleanup remains a no-op on later boots"
    );
});

test("shared legacy Keychain compatibility never reads retired Zrok token accounts", async () => {
    const sharedReads: string[] = [];
    const sharedLegacyReader = {
        get: async (account: string): Promise<string | null> => {
            sharedReads.push(account);
            return account === "zrokToken" || account === "zrok_token"
                ? "SHARED_BLUEBUBBLES_ZROK_CANARY"
                : null;
        }
    };

    await VaultedConfigStore.create(
        new InMemoryConfigStore({}),
        new InMemorySecretStore(),
        silent,
        sharedLegacyReader
    );

    assert.ok(sharedReads.length > 0, "the focused fixture exercised shared legacy inventory");
    assert.equal(sharedReads.includes("zrokToken"), false);
    assert.equal(sharedReads.includes("zrok_token"), false);
});

test("final metadata, tutorial, and Zrok-enable tombstones cross ordinary and atomic Vault writes", async () => {
    class RecordingStore extends SharedPasswordVerifierRecordingStore {
        ordinaryWrites = 0;
        atomicWrites = 0;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    const fixtures = [
        ["config_schema_version", 1],
        ["setup_state", "complete"],
        ["tutorialIsDone", true],
        ["tutorial_is_done", false],
        ["enableZrok", true],
        ["enable_zrok", false]
    ] as const;

    for (const [key, initialValue] of fixtures) {
        for (const mode of ["ordinary", "atomic-password"] as const) {
            const inner = new RecordingStore({ [key]: initialValue });
            const secrets = new InMemorySecretStore();
            const store = await VaultedConfigStore.create(inner, secrets, silent);
            assert.equal((store.getConfig() as Record<string, unknown>)[key], initialValue, `${key}:${mode}: seed`);
            inner.ordinaryWrites = 0;
            inner.atomicWrites = 0;
            const password = `FINAL_TOMBSTONE_${key.toUpperCase()}_PASSWORD_CANARY`;

            await store.setConfig({
                [key]: undefined,
                ...(mode === "atomic-password" ? { password } : {})
            } as never);

            assert.equal(Object.hasOwn(store.getConfig(), key), false, `${key}:${mode}: live key is absent`);
            assert.equal(Object.hasOwn(inner.getConfig(), key), false, `${key}:${mode}: durable key is absent`);
            assert.equal(rawPersisted(inner).includes(`"${key}"`), false, `${key}:${mode}: raw key is absent`);
            assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${key}:${mode}: ordinary writes`);
            assert.equal(inner.atomicWrites, mode === "atomic-password" ? 1 : 0, `${key}:${mode}: atomic writes`);
            if (mode === "atomic-password") {
                await assertSharedPasswordProtected(store, inner, password, `${key}:${mode}: password verifies`);
                assert.ok(!rawPersisted(inner).includes(password), `${key}:${mode}: password plaintext stays absent`);
            }

            const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
            const restarted = await VaultedConfigStore.create(inner, secrets, silent);
            assert.equal(Object.hasOwn(restarted.getConfig(), key), false, `${key}:${mode}: restart key is absent`);
            assert.equal(
                inner.ordinaryWrites + inner.atomicWrites,
                writesBeforeRestart,
                `${key}:${mode}: restart performs no write`
            );
        }
    }
});

test("direct secret aliases normalize to canonical ciphertext, clear, and survive restart", async () => {
    const families = [
        {
            canonical: "cloudflareDdnsApiToken",
            alias: "cloudflare_ddns_api_token",
            initial: "DIRECT_CF_INITIAL_CANARY",
            staleAlias: "DIRECT_CF_STALE_ALIAS_CANARY",
            replacement: "DIRECT_CF_REPLACEMENT_CANARY",
            clearedAfterRestart: ""
        },
        {
            canonical: "messageBackupSmbPassword",
            alias: "message_backup_smb_password",
            initial: "DIRECT_SMB_INITIAL_CANARY",
            staleAlias: "DIRECT_SMB_STALE_ALIAS_CANARY",
            replacement: "DIRECT_SMB_REPLACEMENT_CANARY",
            clearedAfterRestart: ""
        }
    ] as const;

    for (const fixture of families) {
        const secrets = new InMemorySecretStore();
        const inner = new InMemoryConfigStore({
            [fixture.canonical]: fixture.initial,
            [fixture.alias]: fixture.staleAlias
        });
        const store = await VaultedConfigStore.create(inner, secrets, silent);
        const patch = { [fixture.alias]: fixture.replacement };
        const patchBefore = structuredClone(patch);

        await store.setConfig(patch as never);

        const hydrated = store.getConfig() as Record<string, unknown>;
        assert.equal(hydrated[fixture.canonical], fixture.replacement, `${fixture.alias}: canonical hydrated value`);
        assert.equal(Object.hasOwn(hydrated, fixture.alias), false, `${fixture.alias}: live alias is absent`);
        assert.equal(
            await storedSecret(inner, secrets, fixture.canonical),
            fixture.replacement,
            `${fixture.alias}: canonical ciphertext decrypts`
        );
        assert.equal(await storedSecret(inner, secrets, fixture.alias), null, `${fixture.alias}: no legacy envelope remains`);
        assert.deepEqual(patch, patchBefore, `${fixture.alias}: the caller's patch is not mutated`);
        for (const canary of [fixture.initial, fixture.staleAlias, fixture.replacement]) {
            assert.ok(!rawPersisted(inner).includes(canary), `${fixture.alias}: ${canary} is absent from persisted JSON`);
        }

        const restarted = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(
            (restarted.getConfig() as Record<string, unknown>)[fixture.canonical],
            fixture.replacement,
            `${fixture.alias}: restart hydrates the canonical credential`
        );
        assert.equal(Object.hasOwn(restarted.getConfig(), fixture.alias), false, `${fixture.alias}: restart keeps alias absent`);

        await restarted.setConfig({ [fixture.alias]: "" } as never);
        assert.equal(await storedSecret(inner, secrets, fixture.canonical), null, `${fixture.alias}: clear removes ciphertext`);
        assert.equal(Object.hasOwn(restarted.getConfig(), fixture.alias), false, `${fixture.alias}: clear keeps alias absent`);
        const cleared = await VaultedConfigStore.create(inner, secrets, silent);
        assert.equal(
            (cleared.getConfig() as Record<string, unknown>)[fixture.canonical],
            fixture.clearedAfterRestart,
            `${fixture.alias}: cleared state survives restart`
        );
    }
});

test("direct secret canonical spellings win over aliases independent of property order", async () => {
    const families = [
        ["cloudflareDdnsApiToken", "cloudflare_ddns_api_token"],
        ["messageBackupSmbPassword", "message_backup_smb_password"]
    ] as const;

    for (const [canonical, alias] of families) {
        for (const order of ["alias-first", "canonical-first"] as const) {
            const canonicalValue = `${canonical}_${order}_CANONICAL_CANARY`;
            const aliasValue = `${alias}_${order}_LOSING_ALIAS_CANARY`;
            const entries: Array<readonly [string, string]> =
                order === "alias-first"
                    ? [[alias, aliasValue], [canonical, canonicalValue]]
                    : [[canonical, canonicalValue], [alias, aliasValue]];
            const patch = Object.fromEntries(entries);
            const inner = new InMemoryConfigStore({});
            const secrets = new InMemorySecretStore();
            const store = await VaultedConfigStore.create(inner, secrets, silent);

            await store.setConfig(patch as never);

            const hydrated = store.getConfig() as Record<string, unknown>;
            assert.equal(hydrated[canonical], canonicalValue, `${canonical}:${order}: canonical own value wins`);
            assert.equal(Object.hasOwn(hydrated, alias), false, `${canonical}:${order}: alias is absent`);
            assert.equal(await storedSecret(inner, secrets, canonical), canonicalValue, `${canonical}:${order}`);
            assert.equal(await storedSecret(inner, secrets, alias), null, `${alias}:${order}: no alias envelope`);
            assert.ok(!rawPersisted(inner).includes(canonicalValue), `${canonical}:${order}: no plaintext canonical`);
            assert.ok(!rawPersisted(inner).includes(aliasValue), `${canonical}:${order}: losing alias never persists`);
        }
    }
});

test("direct secret aliases reject invalid or unavailable writes without any partial effect", async () => {
    class RecordingStore extends InMemoryConfigStore {
        ordinaryWrites = 0;
        atomicWrites = 0;
        failAtomicWrites = false;

        override async setConfig(patch: Parameters<InMemoryConfigStore["setConfig"]>[0]) {
            this.ordinaryWrites += 1;
            return super.setConfig(patch);
        }

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            this.atomicWrites += 1;
            if (this.failAtomicWrites) throw new Error("simulated direct-alias atomic failure");
            return super.setConfigAndSecrets(patch, blob);
        }
    }

    const families = [
        ["cloudflareDdnsApiToken", "cloudflare_ddns_api_token"],
        ["messageBackupSmbPassword", "message_backup_smb_password"]
    ] as const;

    for (const [canonical, alias] of families) {
        const invalidInner = new RecordingStore({});
        const invalidStore = await VaultedConfigStore.create(invalidInner, new InMemorySecretStore(), silent);
        invalidInner.ordinaryWrites = 0;
        invalidInner.atomicWrites = 0;
        await assert.rejects(invalidStore.setConfig({ [alias]: { invalid: true } } as never), z.ZodError);
        assert.equal(invalidInner.ordinaryWrites, 0, `${alias}: invalid input performs no ordinary write`);
        assert.equal(invalidInner.atomicWrites, 0, `${alias}: invalid input performs no atomic write`);

        const unavailableCanary = `${alias}_UNAVAILABLE_CANARY`;
        const unavailableInner = new RecordingStore({});
        const unavailableStore = await VaultedConfigStore.create(
            unavailableInner,
            new InMemorySecretStore(false),
            silent
        );
        const unavailableConfigBefore = structuredClone(unavailableInner.getConfig());
        const unavailableEnvelopesBefore = unavailableInner.getSecretsBlob();
        unavailableInner.ordinaryWrites = 0;
        unavailableInner.atomicWrites = 0;
        await assert.rejects(
            unavailableStore.setConfig({ [alias]: unavailableCanary } as never),
            error => error instanceof SecretStorageUnavailableError && error.status === 503
        );
        assert.deepEqual(unavailableInner.getConfig(), unavailableConfigBefore, `${alias}: outage preserves config`);
        assert.deepEqual(unavailableInner.getSecretsBlob(), unavailableEnvelopesBefore, `${alias}: outage preserves envelopes`);
        assert.equal(unavailableInner.ordinaryWrites, 0, `${alias}: outage performs no ordinary write`);
        assert.equal(unavailableInner.atomicWrites, 0, `${alias}: outage performs no atomic write`);
        assert.ok(!rawPersisted(unavailableInner).includes(unavailableCanary), `${alias}: outage persists no canary`);

        const atomicCanary = `${alias}_ATOMIC_FAILURE_CANARY`;
        const atomicInner = new RecordingStore({});
        const atomicSecrets = new InMemorySecretStore();
        const atomicStore = await VaultedConfigStore.create(atomicInner, atomicSecrets, silent);
        const atomicConfigBefore = structuredClone(atomicInner.getConfig());
        const atomicEnvelopesBefore = atomicInner.getSecretsBlob();
        atomicInner.ordinaryWrites = 0;
        atomicInner.atomicWrites = 0;
        atomicInner.failAtomicWrites = true;
        await assert.rejects(
            atomicStore.setConfig({ [alias]: atomicCanary } as never),
            error => error instanceof SecretStorageUnavailableError && error.status === 503
        );
        assert.deepEqual(atomicInner.getConfig(), atomicConfigBefore, `${alias}: failed transaction preserves config`);
        assert.deepEqual(atomicInner.getSecretsBlob(), atomicEnvelopesBefore, `${alias}: failed transaction preserves envelopes`);
        assert.equal(atomicInner.ordinaryWrites, 0, `${alias}: failed transaction performs no ordinary write`);
        assert.equal(atomicInner.atomicWrites, 1, `${alias}: exactly one atomic write is attempted`);
        assert.ok(!rawPersisted(atomicInner).includes(atomicCanary), `${alias}: failed transaction persists no canary`);

        assert.equal((invalidStore.getConfig() as Record<string, unknown>)[canonical] ?? "", "", `${alias}: invalid live state`);
    }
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

test("an invalid unused envelope data key is replaced before the first credential write", async () => {
    const secrets = new InMemorySecretStore();
    await secrets.set("__bbd_secrets_data_key__", "not-a-valid-32-byte-data-key");
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    const replacement = await secrets.get("__bbd_secrets_data_key__");
    assert.ok(replacement);
    assert.notEqual(replacement, "not-a-valid-32-byte-data-key");

    await store.setConfig({ cloudflareDdnsApiToken: "ENVELOPE_FAILURE_CANARY" } as never);

    assert.equal(store.getConfig().cloudflareDdnsApiToken, "ENVELOPE_FAILURE_CANARY");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "ENVELOPE_FAILURE_CANARY");
    assert.ok(!rawPersisted(inner).includes("ENVELOPE_FAILURE_CANARY"));
});

test("an encrypted-blob write failure persists neither the credential nor sibling config changes", async () => {
    class FailingEnvelopeStore extends InMemoryConfigStore {
        override async setConfigAndSecrets(): Promise<never> {
            throw new Error("encrypted blob unavailable");
        }
    }
    const inner = new FailingEnvelopeStore({});
    const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(), silent);

    await assert.rejects(
        store.setConfig({
            cloudflareDdnsApiToken: "BLOB_WRITE_FAILURE_CANARY",
            acmeEmail: "must-not-be-saved@example.test"
        } as never),
        error => error instanceof SecretStorageUnavailableError && error.status === 503
    );

    assert.equal(store.getConfig().cloudflareDdnsApiToken, "");
    assert.notEqual(store.getConfig().acmeEmail, "must-not-be-saved@example.test");
    assert.deepEqual(inner.getSecretsBlob(), {});
    assert.ok(!rawPersisted(inner).includes("BLOB_WRITE_FAILURE_CANARY"));
    assert.ok(!rawPersisted(inner).includes("must-not-be-saved@example.test"));
});

test("failed password rotation and clear leave the previous credential intact", async () => {
    class ToggleAtomicFailureStore extends InMemoryConfigStore {
        failAtomicWrites = false;

        override async setConfigAndSecretsAndSharedPasswordVerifier(
            ...args: Parameters<InMemoryConfigStore["setConfigAndSecretsAndSharedPasswordVerifier"]>
        ) {
            if (this.failAtomicWrites) throw new Error("simulated atomic store rejection");
            return super.setConfigAndSecretsAndSharedPasswordVerifier(...args);
        }
    }

    const oldPassword = "PASSWORD_ATOMIC_OLD_CANARY_blue_jay";
    const rejectedPassword = "PASSWORD_ATOMIC_REJECTED_CANARY_red_kite";
    const secrets = new InMemorySecretStore();
    const inner = new ToggleAtomicFailureStore({ password: oldPassword });
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    await assertSharedPasswordProtected(store, inner, oldPassword);
    const liveMarkerBefore = store.getConfig().password;
    const verifierBefore = inner.getSharedPasswordVerifier();
    const persistedConfigBefore = structuredClone(inner.getConfig());
    const envelopesBefore = inner.getSecretsBlob();
    inner.failAtomicWrites = true;

    for (const password of [rejectedPassword, ""]) {
        await assert.rejects(
            store.setConfig({ password, acmeEmail: "must-not-commit@example.test" }),
            error => error instanceof SecretStorageUnavailableError && error.status === 503
        );
        assert.equal(store.getConfig().password, liveMarkerBefore, "failed request preserves the live change marker");
        assert.equal(inner.getSharedPasswordVerifier(), verifierBefore, "failed request preserves verifier authority");
        assert.equal(await store.verifySharedPassword(oldPassword), "ok", "the previous password remains authorized");
        assert.equal(await store.verifySharedPassword(rejectedPassword), "unauthorized");
        assert.deepEqual(inner.getConfig(), persistedConfigBefore, "redacted config row rolled back");
        assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "previous ciphertext remained intact");
    }

    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    await assertSharedPasswordProtected(restarted, inner, oldPassword, "restart preserves the prior authority");
    assert.ok(!rawPersisted(inner).includes(rejectedPassword));
    assert.ok(!rawPersisted(inner).includes("must-not-commit@example.test"));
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

test("clearing works when delete is broken but no stale legacy item exists", async () => {
    class NoDeleteSecrets extends InMemorySecretStore {
        override async delete(): Promise<void> {
            throw new Error("delete unsupported");
        }
    }
    const secrets = new NoDeleteSecrets();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    await store.setConfig({ cloudflareDdnsApiToken: "" } as never);

    // This fixture began with plaintext config and never had a per-secret legacy Keychain item,
    // so strict cleanup observes there is nothing to delete and can safely commit the clear.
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

test("a failed plaintext purge is durably retried on restart", async () => {
    class FlakyCompactionStore extends InMemoryConfigStore {
        compactionAttempts = 0;

        override async compact(): Promise<void> {
            this.compactionAttempts += 1;
            if (this.compactionAttempts === 1) throw new Error("simulated interrupted purge");
        }
    }

    const password = "PASSWORD_PURGE_RETRY_CANARY_copper_wren";
    const secrets = new InMemorySecretStore();
    const inner = new FlakyCompactionStore({ password });
    const firstLog = recordingLogger();
    const first = await VaultedConfigStore.create(inner, secrets, firstLog.logger);
    await assertSharedPasswordProtected(first, inner, password);
    assert.equal(inner.getConfig().password, "", "logical redaction committed before physical purge");
    assert.equal(inner.compactionAttempts, 1);
    assert.ok(
        Object.keys(inner.getSecretsBlob()).some(key => key.includes("plaintext_purge_pending")),
        "the failed purge leaves a durable retry marker"
    );
    assert.match(
        firstLog.calls.map(call => call.message).join("\n"),
        /config vault plaintext purge failed; retry remains pending/
    );

    secrets.setAvailable(false);
    const restartLog = recordingLogger();
    const unavailableRestart = await VaultedConfigStore.create(inner, secrets, restartLog.logger);
    assert.equal(inner.compactionAttempts, 2, "startup retries before normal vault hydration");
    await assertSharedPasswordProtected(
        unavailableRestart,
        inner,
        password,
        "verifier authentication remains available while Keychain is locked"
    );
    assert.ok(!Object.keys(inner.getSecretsBlob()).some(key => key.includes("plaintext_purge_pending")));
    assert.match(
        restartLog.calls.map(call => call.message).join("\n"),
        /config vault plaintext purge completed/
    );

    secrets.setAvailable(true);
    const hydratedRestart = await VaultedConfigStore.create(inner, secrets, silent);
    await assertSharedPasswordProtected(hydratedRestart, inner, password);
    assert.equal(inner.compactionAttempts, 2, "a cleared marker does not trigger another purge");
    assert.ok(!rawPersisted(inner).includes(password));
});

test("a failed legacy migration keeps the only Keychain copy recoverable", async () => {
    class FailingAtomicStore extends InMemoryConfigStore {
        failAtomicWrites = true;

        override async setConfigAndSecrets(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecrets"]>[1]
        ) {
            if (this.failAtomicWrites) throw new Error("atomic persistence unavailable");
            return super.setConfigAndSecrets(patch, blob);
        }

        override async setConfigAndSecretsAndMarkKeychainNamespaceEvaluated(
            patch: Parameters<InMemoryConfigStore["setConfigAndSecretsAndMarkKeychainNamespaceEvaluated"]>[0],
            blob: Parameters<InMemoryConfigStore["setConfigAndSecretsAndMarkKeychainNamespaceEvaluated"]>[1]
        ) {
            if (this.failAtomicWrites) throw new Error("atomic persistence unavailable");
            return super.setConfigAndSecretsAndMarkKeychainNamespaceEvaluated(patch, blob);
        }
    }
    const secrets = new InMemorySecretStore();
    await secrets.set("cloudflareDdnsApiToken", "LEGACY_PERSIST_FAILURE_CANARY");
    const inner = new FailingAtomicStore({});

    await assert.rejects(
        VaultedConfigStore.create(inner, secrets, silent),
        error => error instanceof SecretStorageUnavailableError && error.status === 503
    );

    assert.equal(
        await secrets.get("cloudflareDdnsApiToken"),
        "LEGACY_PERSIST_FAILURE_CANARY",
        "the legacy source is deleted only after ciphertext commits"
    );
    assert.deepEqual(inner.getSecretsBlob(), {});
    assert.ok(!rawPersisted(inner).includes("LEGACY_PERSIST_FAILURE_CANARY"));

    inner.failAtomicWrites = false;
    const retried = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(retried.getConfig().cloudflareDdnsApiToken, "LEGACY_PERSIST_FAILURE_CANARY");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "LEGACY_PERSIST_FAILURE_CANARY");
    assert.equal(await secrets.get("cloudflareDdnsApiToken"), null, "successful retry performs cleanup");
});

test("clear fails closed when stale legacy cleanup throws or silently does nothing", async t => {
    for (const mode of ["throw", "noop"] as const) {
        await t.test(mode, async () => {
            class StickyLegacySecretStore extends InMemorySecretStore {
                allowDelete = false;

                override async delete(account: string): Promise<void> {
                    if (!this.allowDelete && account === "cloudflareDdnsApiToken") {
                        if (mode === "throw") throw new Error("legacy cleanup unavailable");
                        return;
                    }
                    return super.delete(account);
                }
            }

            const secrets = new StickyLegacySecretStore();
            await secrets.set("cloudflareDdnsApiToken", `legacy-${mode}`);
            const inner = new InMemoryConfigStore({});
            const store = await VaultedConfigStore.create(inner, secrets, silent);
            const envelopeBefore = inner.getSecretsBlob()["cloudflareDdnsApiToken"];
            assert.ok(envelopeBefore, "legacy migration committed an authoritative envelope");
            assert.equal(await secrets.get("cloudflareDdnsApiToken"), `legacy-${mode}`, "stale copy remains");

            await assert.rejects(
                store.setConfig({ cloudflareDdnsApiToken: "" } as never),
                error => error instanceof SecretStorageUnavailableError && error.status === 503
            );
            assert.equal(store.getConfig().cloudflareDdnsApiToken, `legacy-${mode}`);
            assert.equal(inner.getSecretsBlob()["cloudflareDdnsApiToken"], envelopeBefore);
            const restarted = await VaultedConfigStore.create(inner, secrets, silent);
            assert.equal(restarted.getConfig().cloudflareDdnsApiToken, `legacy-${mode}`);

            secrets.allowDelete = true;
            await restarted.setConfig({ cloudflareDdnsApiToken: "" } as never);
            assert.equal(await secrets.get("cloudflareDdnsApiToken"), null);
            assert.equal(inner.getSecretsBlob()["cloudflareDdnsApiToken"], undefined);
            const cleared = await VaultedConfigStore.create(inner, secrets, silent);
            assert.equal(cleared.getConfig().cloudflareDdnsApiToken, "");
        });
    }
});

test("an explicit blank removes a stale legacy item even when the live secret is already blank", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    await secrets.set("cloudflareDdnsApiToken", "STALE_BLANK_CLEAR_CANARY");

    await store.setConfig({ cloudflareDdnsApiToken: "" } as never);

    assert.equal(await secrets.get("cloudflareDdnsApiToken"), null);
    assert.deepEqual(inner.getSecretsBlob(), {});
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "");
});

test("REFUSES a legacy keychain value that was truncated by the old 96-byte limit", async () => {
    const secrets = new InMemorySecretStore();
    // Exactly what prod holds: a real ~1.7KB service account cut to 96 bytes by the CLI. Prod's
    // key order is project_id, client_email, private_key, so the cut lands mid-client_email and
    // the fragment is unparseable JSON — which is precisely the tell isPlausible relies on.
    const real = JSON.stringify({
        project_id: "bluegreengatorapps-35710",
        client_email: "firebase-adminsdk-fbsvc@bluegreengatorapps-35710.iam.gserviceaccount.com",
        private_key: `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw".repeat(
            40
        )}\n-----END PRIVATE KEY-----\n`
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
    assert.equal(
        await secrets.get("notifications.fcm.serviceAccount"),
        truncated,
        "the rejected read-only compatibility source is preserved for its owner"
    );
});

test("a mixed startup migration keeps every hydrated credential redacted", async () => {
    const secrets = new InMemorySecretStore();
    const cloudflareToken = "MIXED_EXISTING_CLOUDFLARE_CANARY_indigo_tern";
    const smbPassword = "MIXED_NEW_SMB_PASSWORD_CANARY_copper_auk";
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: cloudflareToken });

    await VaultedConfigStore.create(inner, secrets, silent);
    const cloudflareEnvelope = inner.getSecretsBlob().cloudflareDdnsApiToken;
    assert.ok(cloudflareEnvelope, "sanity: the first credential is already vaulted");
    await inner.setConfig({ messageBackupSmbPassword: smbPassword } as never);
    assert.ok(rawPersisted(inner).includes(smbPassword), "sanity: the second credential starts as plaintext");

    const restarted = await VaultedConfigStore.create(inner, secrets, silent);

    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, cloudflareToken);
    assert.equal(restarted.getConfig().messageBackupSmbPassword, smbPassword);
    assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "the hydrated token is re-redacted");
    assert.equal(inner.getConfig().messageBackupSmbPassword, "", "the new password is redacted");
    assert.equal(
        inner.getSecretsBlob().cloudflareDdnsApiToken,
        cloudflareEnvelope,
        "the existing ciphertext stays byte-identical"
    );
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), cloudflareToken);
    assert.equal(await storedSecret(inner, secrets, "messageBackupSmbPassword"), smbPassword);
    assert.ok(!rawPersisted(inner).includes(cloudflareToken), "the hydrated token never returns to plaintext");
    assert.ok(!rawPersisted(inner).includes(smbPassword), "the newly migrated password is no longer plaintext");

    const persistedAfterMigration = rawPersisted(inner);
    const stableRestart = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(stableRestart.getConfig().cloudflareDdnsApiToken, cloudflareToken);
    assert.equal(stableRestart.getConfig().messageBackupSmbPassword, smbPassword);
    assert.equal(rawPersisted(inner), persistedAfterMigration, "a healthy restart performs no rewrite");
});

test("a missing data key defers recoverable secrets while password authority remains independent", async () => {
    const secrets = new InMemorySecretStore();
    const lostKeyPassword = "PASSWORD_LOST_KEY_CANARY_crimson_wren";
    const cloudflareToken = "LOST_KEY_CLOUDFLARE_CANARY_amber_swift";
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: cloudflareToken });
    await VaultedConfigStore.create(inner, secrets, silent);
    const originalDataKey = await secrets.get("__bbd_secrets_data_key__");
    assert.ok(originalDataKey, "sanity: the original data key exists");
    await inner.setConfig({ password: lostKeyPassword });
    const envelopesBefore = inner.getSecretsBlob();
    assert.ok(envelopesBefore.cloudflareDdnsApiToken, "sanity: a cloud-token envelope exists");
    assert.equal(envelopesBefore.password, undefined, "sanity: no password envelope exists yet");

    // Simulate a Keychain reset while keeping recoverable ciphertext in config.db.
    await secrets.delete("__bbd_secrets_data_key__");
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);

    // The encrypted token is unavailable this run, but the password moves independently to its
    // dedicated verifier. Crucially, no replacement data key is minted for recoverable secrets.
    await assertSharedPasswordProtected(restarted, inner, lostKeyPassword);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "");
    assert.equal(await secrets.get("__bbd_secrets_data_key__"), null, "no replacement key is created");
    assert.equal(inner.getSecretsBlob().cloudflareDdnsApiToken, envelopesBefore.cloudflareDdnsApiToken);
    assert.ok(!rawPersisted(inner).includes(lostKeyPassword), "password plaintext is retired during startup");

    // Unrelated and verifier-only writes remain available; recoverable-secret writes stay blocked.
    await restarted.setConfig({ acmeEmail: "owner@example.com" } as never);
    await assert.rejects(
        restarted.setConfig({ cloudflareDdnsApiToken: "" } as never),
        error => error instanceof SecretStorageUnavailableError && error.status === 503
    );
    const replacementPassword = "PASSWORD_LOST_KEY_REPLACEMENT_CANARY";
    await restarted.setConfig({ password: replacementPassword });
    await assertSharedPasswordProtected(restarted, inner, replacementPassword);
    await restarted.setConfig({ password: "" });
    await assertSharedPasswordState(restarted, inner, null, "password clear does not require the data key");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "all recoverable ciphertext is preserved");
    assert.ok(!rawPersisted(inner).includes(replacementPassword));
    assert.equal(await secrets.get("__bbd_secrets_data_key__"), null, "ordinary writes do not mint a key");

    await secrets.set("__bbd_secrets_data_key__", originalDataKey);
    const recovered = await VaultedConfigStore.create(inner, secrets, silent);
    await assertSharedPasswordState(recovered, inner, null, "cleared password remains absent after recovery");
    assert.equal(recovered.getConfig().cloudflareDdnsApiToken, cloudflareToken);
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), cloudflareToken);
    assert.equal(inner.getConfig().cloudflareDdnsApiToken, "", "the original token stays redacted");
    assert.ok(!rawPersisted(inner).includes(lostKeyPassword));
    assert.ok(!rawPersisted(inner).includes(cloudflareToken));
});

test("a wrong but valid data key cannot split a mixed vault", async () => {
    const secrets = new InMemorySecretStore();
    const cloudflareToken = "WRONG_KEY_CLOUDFLARE_CANARY_green_crane";
    const smbPassword = "WRONG_KEY_SMB_PASSWORD_CANARY_scarlet_ibis";
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: cloudflareToken });
    await VaultedConfigStore.create(inner, secrets, silent);
    const originalDataKey = await secrets.get("__bbd_secrets_data_key__");
    assert.ok(originalDataKey);
    const envelopesBefore = inner.getSecretsBlob();
    await inner.setConfig({ messageBackupSmbPassword: smbPassword } as never);
    const persistedBeforeRestart = rawPersisted(inner);

    const wrongDataKey = generateDataKey();
    assert.notEqual(wrongDataKey, originalDataKey);
    await secrets.set("__bbd_secrets_data_key__", wrongDataKey);
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);

    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "", "old ciphertext is not mis-hydrated");
    assert.equal(restarted.getConfig().messageBackupSmbPassword, smbPassword, "plaintext remains recoverable");
    assert.equal(await secrets.get("__bbd_secrets_data_key__"), wrongDataKey, "the Vault does not rewrite Keychain");
    assert.equal(rawPersisted(inner), persistedBeforeRestart, "startup performs no partial migration");
    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "old ciphertext remains byte-identical");
    await assert.rejects(
        restarted.setConfig({ messageBackupSmbPassword: "WRONG_KEY_REPLACEMENT_CANARY" } as never),
        error => error instanceof SecretStorageUnavailableError && error.status === 503
    );

    await secrets.set("__bbd_secrets_data_key__", originalDataKey);
    const recovered = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(recovered.getConfig().cloudflareDdnsApiToken, cloudflareToken);
    assert.equal(recovered.getConfig().messageBackupSmbPassword, smbPassword);
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), cloudflareToken);
    assert.equal(await storedSecret(inner, secrets, "messageBackupSmbPassword"), smbPassword);
    assert.ok(!rawPersisted(inner).includes(cloudflareToken));
    assert.ok(!rawPersisted(inner).includes(smbPassword));
});

test("future ciphertext blocks data-key replacement but not password verifier migration", async t => {
    for (const mode of ["missing", "wrong"] as const) {
        await t.test(mode, async () => {
            const originalDataKey = generateDataKey();
            const futureCredential = `FUTURE_ENVELOPE_CANARY_${mode}_violet_puffin`;
            const password = `FUTURE_MIXED_PASSWORD_CANARY_${mode}_blue_jay`;
            const futureEnvelope = wrap(futureCredential, originalDataKey);
            const inner = new InMemoryConfigStore({ password });
            await inner.setConfigAndSecrets({}, { futureCredential: futureEnvelope });
            const secrets = new InMemorySecretStore();
            const wrongDataKey = generateDataKey();
            if (mode === "wrong") await secrets.set("__bbd_secrets_data_key__", wrongDataKey);

            const deferred = await VaultedConfigStore.create(inner, secrets, silent);

            await assertSharedPasswordProtected(
                deferred,
                inner,
                password,
                `${mode}: password migrates independently to a verifier`
            );
            assert.equal(
                await secrets.get("__bbd_secrets_data_key__"),
                mode === "missing" ? null : wrongDataKey,
                `${mode}: Keychain is not rewritten`
            );
            assert.ok(!rawPersisted(inner).includes(password), `${mode}: startup retires password plaintext`);
            assert.equal(inner.getSecretsBlob().futureCredential, futureEnvelope, `${mode}: future ciphertext stays exact`);
            const replacementPassword = `FUTURE_REPLACEMENT_CANARY_${mode}`;
            await deferred.setConfig({ password: replacementPassword });
            await assertSharedPasswordProtected(deferred, inner, replacementPassword);

            await secrets.set("__bbd_secrets_data_key__", originalDataKey);
            const recovered = await VaultedConfigStore.create(inner, secrets, silent);
            await assertSharedPasswordProtected(
                recovered,
                inner,
                replacementPassword,
                `${mode}: replacement password verifies after recovery`
            );
            assert.equal(inner.getSecretsBlob().futureCredential, futureEnvelope, `${mode}: future envelope is preserved`);
            assert.equal(unwrap(inner.getSecretsBlob().futureCredential!, originalDataKey), futureCredential);
            assert.ok(!rawPersisted(inner).includes(password), `${mode}: recovered storage contains no password plaintext`);
            assert.ok(!rawPersisted(inner).includes(replacementPassword));
        });
    }
});

test("re-saving an unchanged secret does not rewrite its envelope", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    const before = inner.getSecretsBlob()["cloudflareDdnsApiToken"];

    // An unrelated config write. Every save used to re-vault every secret, which is why one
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

test("unavailable Keychain preserves recoverable secrets while password verifiers remain writable", async () => {
    const secrets = new InMemorySecretStore(false); // available=false
    const legacyPassword = "PASSWORD_UNAVAILABLE_KEYCHAIN_CANARY_silver_lark";
    const inner = new InMemoryConfigStore({
        password: legacyPassword,
        cloudflareDdnsApiToken: "legacy-plaintext-token"
    });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // The legacy password is retired into its Keychain-independent verifier, while an unrelated
    // recoverable secret remains untouched and ordinary settings stay writable.
    await assertSharedPasswordProtected(store, inner, legacyPassword);
    assert.equal(store.getConfig().cloudflareDdnsApiToken, "legacy-plaintext-token");

    await store.setConfig({ acmeEmail: "owner@example.test" });
    assert.equal((inner.getConfig() as Record<string, unknown>).password, "");
    const replacementPassword = "PASSWORD_UNAVAILABLE_REPLACEMENT_CANARY";
    await store.setConfig({ password: replacementPassword });
    await assertSharedPasswordProtected(store, inner, replacementPassword);
    assert.equal(await store.verifySharedPassword(legacyPassword), "unauthorized");
    await store.setConfig({ password: "" });
    await assertSharedPasswordState(store, inner, null, "password clear succeeds without Keychain");
    await assert.rejects(store.setConfig({ cloudflareDdnsApiToken: "UNAVAILABLE_STORE_CANARY" } as never), error => {
        assert.ok(error instanceof SecretStorageUnavailableError);
        assert.equal(error.status, 503);
        assert.equal(error.type, "secret_storage_unavailable");
        return true;
    });

    assert.equal(store.getConfig().password, "");
    assert.equal((inner.getConfig() as Record<string, unknown>).password, "");
    assert.equal(store.getConfig().cloudflareDdnsApiToken, "legacy-plaintext-token");
    assert.equal((inner.getConfig() as Record<string, unknown>).cloudflareDdnsApiToken, "legacy-plaintext-token");
    assert.ok(!rawPersisted(inner).includes(legacyPassword));
    assert.ok(!rawPersisted(inner).includes(replacementPassword));
    assert.ok(!rawPersisted(inner).includes("UNAVAILABLE_STORE_CANARY"));
});

test("a Keychain outage preserves recoverable ciphertext while password verifiers stay usable", async () => {
    const secrets = new InMemorySecretStore();
    const outagePassword = "PASSWORD_KEYCHAIN_OUTAGE_CANARY_teal_finch";
    const inner = new InMemoryConfigStore({
        password: outagePassword,
        cloudflareDdnsApiToken: "encrypted-token"
    });
    const available = await VaultedConfigStore.create(inner, secrets, silent);
    await assertSharedPasswordProtected(available, inner, outagePassword);
    const envelopesBefore = inner.getSecretsBlob();
    const verifierBefore = inner.getSharedPasswordVerifier();
    assert.equal(envelopesBefore.password, undefined);
    assert.ok(envelopesBefore["cloudflareDdnsApiToken"]);
    assert.ok(!rawPersisted(inner).includes(outagePassword));

    secrets.setAvailable(false);
    const unavailable = await VaultedConfigStore.create(inner, secrets, silent);
    await assertSharedPasswordProtected(
        unavailable,
        inner,
        outagePassword,
        "locked Keychain does not disable verifier authentication"
    );
    await unavailable.setConfig({ acmeEmail: "owner@example.com" } as never);
    assert.equal(inner.getSharedPasswordVerifier(), verifierBefore, "a public write leaves verifier authority unchanged");
    assert.deepEqual(
        inner.getSecretsBlob(),
        envelopesBefore,
        "a public write leaves ciphertext byte-for-byte unchanged"
    );

    for (const cloudflareDdnsApiToken of ["OUTAGE_REPLACEMENT_CANARY", ""]) {
        await assert.rejects(
            unavailable.setConfig({ cloudflareDdnsApiToken } as never),
            error => error instanceof SecretStorageUnavailableError && error.status === 503
        );
    }
    const replacementPassword = "PASSWORD_OUTAGE_REPLACEMENT_CANARY";
    await unavailable.setConfig({ password: replacementPassword });
    await assertSharedPasswordProtected(unavailable, inner, replacementPassword);
    assert.notEqual(inner.getSharedPasswordVerifier(), verifierBefore);
    await unavailable.setConfig({ password: "" });
    await assertSharedPasswordState(unavailable, inner, null, "password clear succeeds during the outage");

    assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, "password rotation and clear preserve other ciphertext");
    assert.ok(!rawPersisted(inner).includes("OUTAGE_REPLACEMENT_CANARY"));
    assert.ok(!rawPersisted(inner).includes("PASSWORD_OUTAGE_REPLACEMENT_CANARY"));
});

test("an unavailable secret write crosses the operation boundary as a retryable typed 503", async () => {
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(false), silent);
    const op = defineOperation({
        name: "test-secure-config-write",
        method: "POST",
        path: "/test-secure-config-write",
        auth: false,
        input: z.object({}),
        outputSchema: z.never(),
        errors: [
            {
                status: 503,
                description: "The credential cannot be stored securely while Keychain is unavailable.",
                type: "secret_storage_unavailable",
                retryable: true,
                exampleMessage:
                    "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator."
            }
        ],
        handler: async () => {
            await store.setConfig({ cloudflareDdnsApiToken: "OPERATION_CANARY" } as never);
            throw new Error("unavailable secret write unexpectedly succeeded");
        }
    });

    const result = await executeOperation(op, { input: {} }, { logger: silent }, { password: "" });

    assert.equal(result.status, 503);
    assert.equal(result.error?.type, "secret_storage_unavailable");
    assert.equal(result.error?.retryable, true);
    // The vault only checks the Keychain at startup, so the message must ask for a restart.
    assert.equal(
        result.error?.message,
        "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator."
    );
    assert.ok(!rawPersisted(inner).includes("OPERATION_CANARY"));
});

test("secureStorageAvailable says whether saved credentials could be unlocked at startup", async () => {
    const locked = await VaultedConfigStore.create(new InMemoryConfigStore({}), new InMemorySecretStore(false), silent);
    assert.equal(locked.secureStorageAvailable, false, "a locked Keychain leaves saved credentials locked");

    const unlocked = await VaultedConfigStore.create(new InMemoryConfigStore({}), new InMemorySecretStore(), silent);
    assert.equal(unlocked.secureStorageAvailable, true);
});

test("vault logging accepts only reviewed strings and never private error or credential data", async t => {
    await t.test("availability failure keeps hostile error prose out of logs", async () => {
        const availabilityFailure = hostileError("EACCES", "availability-family-canary");
        class ThrowingAvailabilityStore extends InMemorySecretStore {
            override async available(): Promise<boolean> {
                throw availabilityFailure;
            }
        }

        const { logger, calls } = recordingLogger();
        const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: PRIVATE_LOG_CANARIES[0] });
        const store = await VaultedConfigStore.create(inner, new ThrowingAvailabilityStore(), logger);

        assert.equal(
            store.getConfig().cloudflareDdnsApiToken,
            PRIVATE_LOG_CANARIES[0],
            "the swallowed availability error must preserve the existing functional fallback"
        );
        const lines = assertVaultLoggerSafe(calls, ["availability-family-canary"]);
        assert.match(lines, /config vault availability check failed; code=EACCES/);
        assert.match(lines, /config vault unavailable;/);
    });

    await t.test("data-key and legacy keychain read failures expose only safe classifications", async () => {
        const dataKeyFailure = hostileError("EIO", "data-key-read-family-canary");
        class ThrowingDataKeyReadStore extends InMemorySecretStore {
            override async get(account: string): Promise<string | null> {
                if (account === "__bbd_secrets_data_key__") throw dataKeyFailure;
                return super.get(account);
            }
        }

        const dataKeyLog = recordingLogger();
        const plaintextInner = new InMemoryConfigStore({ cloudflareDdnsApiToken: PRIVATE_LOG_CANARIES[0] });
        const unavailable = await VaultedConfigStore.create(
            plaintextInner,
            new ThrowingDataKeyReadStore(),
            dataKeyLog.logger
        );
        assert.equal(unavailable.getConfig().cloudflareDdnsApiToken, PRIVATE_LOG_CANARIES[0]);
        assert.match(
            assertVaultLoggerSafe(dataKeyLog.calls, ["data-key-read-family-canary"]),
            /config vault data-key acquisition failed; code=EIO/
        );

        const legacyReadFailure = hostileError("EACCES", "legacy-read-family-canary");
        class ThrowingLegacyReadStore extends InMemorySecretStore {
            override async get(account: string): Promise<string | null> {
                if (account === "cloudflareDdnsApiToken") throw legacyReadFailure;
                return super.get(account);
            }
        }

        const legacyLog = recordingLogger();
        const legacyStore = await VaultedConfigStore.create(
            new InMemoryConfigStore({}),
            new ThrowingLegacyReadStore(),
            legacyLog.logger
        );
        assert.equal(legacyStore.getConfig().cloudflareDdnsApiToken, "");
        assert.match(
            assertVaultLoggerSafe(legacyLog.calls, ["legacy-read-family-canary"]),
            /config vault legacy namespace inventory failed; migration deferred; code=EACCES/
        );
    });

    await t.test("migration and compaction logs omit plaintext and the actual ciphertext envelope", async () => {
        const plaintext = `${PRIVATE_LOG_CANARIES[0]}_migration`;
        class ThrowingCompactionStore extends InMemoryConfigStore {
            override async compact(): Promise<void> {
                const actualCiphertext = Object.values(this.getSecretsBlob()).join("|");
                throw hostileError("ENOSPC", `compaction-family-canary | ${plaintext} | ${actualCiphertext}`);
            }
        }

        const { logger, calls } = recordingLogger();
        const inner = new ThrowingCompactionStore({ cloudflareDdnsApiToken: plaintext });
        const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(), logger);
        const actualEnvelope = inner.getSecretsBlob()["cloudflareDdnsApiToken"];
        assert.ok(actualEnvelope, "migration must still persist its envelope before best-effort compaction");
        assert.equal(store.getConfig().cloudflareDdnsApiToken, plaintext);
        assert.notEqual(inner.getConfig().cloudflareDdnsApiToken, plaintext);

        const lines = assertVaultLoggerSafe(calls, [plaintext, actualEnvelope, "compaction-family-canary"]);
        assert.match(lines, /config vault plaintext purge failed; retry remains pending; code=ENOSPC/);
        assert.match(lines, /config vault commit completed; plaintext purge remains pending/);
        assert.doesNotMatch(lines, /config vault migration completed/);
    });

    await t.test("migration encryption and cleanup failures retain plaintext without logging it", async () => {
        const cleanupFailure = hostileError("EPERM", "migration-cleanup-family-canary");
        class ThrowingCleanupStore extends InMemorySecretStore {
            override async delete(account: string): Promise<void> {
                if (account === "notifications.fcm.serviceAccount") throw cleanupFailure;
                return super.delete(account);
            }
        }

        const serviceAccount = {
            private_key: PRIVATE_LOG_CANARIES[0],
            // structuredClone supports bigint, while JSON.stringify rejects it. That reaches
            // the migration encryption catch without relying on a test-only production seam.
            unsupported: 1n
        };
        const { logger, calls } = recordingLogger();
        const inner = new InMemoryConfigStore({ notifications: { fcm: { serviceAccount } } });
        const store = await VaultedConfigStore.create(inner, new ThrowingCleanupStore(), logger);

        assert.equal(
            (store.getConfig().notifications.fcm.serviceAccount as typeof serviceAccount).private_key,
            PRIVATE_LOG_CANARIES[0],
            "failed migration must preserve its plaintext source"
        );
        const lines = assertVaultLoggerSafe(calls, ["migration-cleanup-family-canary"]);
        assert.match(lines, /config vault migration encryption failed; kind=fcm_service_account; details=omitted/);
        assert.match(lines, /config vault unverified-item cleanup failed; kind=fcm_service_account; code=EPERM/);
    });

    await t.test("update encryption preserves the hostile cause for callers but not loggers", async () => {
        const encryptionFailure = hostileError("EINVAL", "update-encryption-family-canary");
        const hostileServiceAccount = {
            private_key: PRIVATE_LOG_CANARIES[0],
            toJSON(): never {
                throw encryptionFailure;
            }
        };
        const { logger, calls } = recordingLogger();
        const inner = new InMemoryConfigStore({});
        const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(), logger);

        await assert.rejects(
            store.setConfig({ notifications: { fcm: { serviceAccount: hostileServiceAccount } } } as never),
            error => {
                assert.ok(error instanceof SecretStorageUnavailableError);
                assert.equal(error.cause, encryptionFailure, "the functional error keeps its original cause");
                assert.match((error.cause as Error).message, /update-encryption-family-canary/);
                return true;
            }
        );
        assert.equal(store.getConfig().notifications.fcm.serviceAccount, undefined);
        assert.ok(!rawPersisted(inner).includes(PRIVATE_LOG_CANARIES[0]));
        assert.match(
            assertVaultLoggerSafe(calls, ["update-encryption-family-canary"]),
            /config vault update encryption failed; kind=fcm_service_account; code=EINVAL/
        );
    });

    await t.test("ciphertext write failure cause remains actionable without reaching Logger", async () => {
        const writeFailure = hostileError("EIO", "ciphertext-write-family-canary");
        class ThrowingEnvelopeWriteStore extends InMemoryConfigStore {
            override async setConfigAndSecrets(): Promise<never> {
                throw writeFailure;
            }
        }

        const { logger, calls } = recordingLogger();
        const inner = new ThrowingEnvelopeWriteStore({});
        const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(), logger);
        await assert.rejects(
            store.setConfig({ cloudflareDdnsApiToken: PRIVATE_LOG_CANARIES[0] } as never),
            error => {
                assert.ok(error instanceof SecretStorageUnavailableError);
                assert.equal(error.cause, writeFailure, "the storage error remains available to functional callers");
                assert.match((error.cause as Error).message, /ciphertext-write-family-canary/);
                return true;
            }
        );

        assert.deepEqual(inner.getSecretsBlob(), {});
        assert.ok(!rawPersisted(inner).includes(PRIVATE_LOG_CANARIES[0]));
        assertVaultLoggerSafe(calls, ["ciphertext-write-family-canary"]);
    });

    await t.test("missing-key deferral never logs the preserved ciphertext or its plaintext", async () => {
        const plaintext = `${PRIVATE_LOG_CANARIES[0]}_hydration`;
        const secrets = new InMemorySecretStore();
        const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: plaintext });
        await VaultedConfigStore.create(inner, secrets, silent);
        const envelope = inner.getSecretsBlob()["cloudflareDdnsApiToken"];
        assert.ok(envelope);
        await secrets.delete("__bbd_secrets_data_key__");

        const { logger, calls } = recordingLogger();
        const restarted = await VaultedConfigStore.create(inner, secrets, logger);
        assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "");
        assert.equal(inner.getSecretsBlob()["cloudflareDdnsApiToken"], envelope);
        assert.equal(await secrets.get("__bbd_secrets_data_key__"), null, "deferral does not mint a replacement");
        assert.match(
            assertVaultLoggerSafe(calls, [plaintext, envelope]),
            /config vault data-key acquisition failed; details=omitted/
        );
    });

    await t.test("legacy migration outcomes use closed labels instead of account identifiers", async () => {
        const migratedLog = recordingLogger();
        const legacySecrets = new InMemorySecretStore();
        await legacySecrets.set("cloudflareDdnsApiToken", PRIVATE_LOG_CANARIES[0]);
        const migrated = await VaultedConfigStore.create(
            new InMemoryConfigStore({}),
            legacySecrets,
            migratedLog.logger
        );
        assert.equal(migrated.getConfig().cloudflareDdnsApiToken, PRIVATE_LOG_CANARIES[0]);
        assert.match(
            assertVaultLoggerSafe(migratedLog.calls),
            /config vault legacy credential migrated; kind=cloudflare_ddns_api_token/
        );

        const rejectedLog = recordingLogger();
        const truncatedSecrets = new InMemorySecretStore();
        await truncatedSecrets.set(
            "notifications.fcm.serviceAccount",
            `{"private_key":"${PRIVATE_LOG_CANARIES[0]}`
        );
        const rejected = await VaultedConfigStore.create(
            new InMemoryConfigStore({}),
            truncatedSecrets,
            rejectedLog.logger
        );
        assert.equal(rejected.getConfig().notifications.fcm.serviceAccount, undefined);
        assert.match(
            assertVaultLoggerSafe(rejectedLog.calls),
            /config vault legacy credential rejected; kind=fcm_service_account/
        );
    });
});
