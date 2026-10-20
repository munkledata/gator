import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { defineOperation } from "../src/api/Operation";
import { executeOperation } from "../src/api/execute";
import { buildAdminOperations } from "../src/api/operations/adminOperations";
import { SharedPasswordAuthority } from "../src/api/sharedPasswordAuthority";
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

/**
 * Counts the inner store's config commits for the two tables below: `ordinaryWrites` counts
 * setConfig calls, and `atomicWrites` counts setConfigAndSecrets and
 * setConfigAndSecretsAndSharedPasswordVerifier calls (config committed together with ciphertext or
 * the password verifier).
 */
class WriteCountingStore extends SharedPasswordVerifierRecordingStore {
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

/** Counts writes and deletes in the in-memory Keychain stand-in. */
class WriteCountingSecrets extends InMemorySecretStore {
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

/**
 * The credential a table row sends in the same write as its config change. The vault stores the
 * shared password as a verifier, and the Cloudflare token and the SMB password as ciphertext.
 */
type MixedSecret = "password" | "cloudflareDdnsApiToken" | "messageBackupSmbPassword";

/** Check a credential that was saved in the same write as a config change. */
async function assertMixedSecretSaved(
    store: VaultedConfigStore,
    inner: InMemoryConfigStore,
    secrets: InMemorySecretStore,
    secret: MixedSecret,
    value: string,
    label: string
): Promise<void> {
    assert.equal(await secrets.get(secret), null, `${label}: the credential is never its own Keychain item`);
    if (secret === "password") {
        await assertSharedPasswordProtected(store, inner, value, `${label}: the new password verifies`);
        return;
    }
    assert.equal(store.getConfig()[secret], value, `${label}: the live credential is hydrated`);
    assert.equal(inner.getConfig()[secret], "", `${label}: the stored config stays redacted`);
    assert.equal(await storedSecret(inner, secrets, secret), value, `${label}: the ciphertext decrypts`);
}

/** After a restart, check that the credential came back (`value`) or is still unset (null). */
async function assertMixedSecretAfterRestart(
    restarted: VaultedConfigStore,
    inner: InMemoryConfigStore,
    secret: MixedSecret,
    value: string | null,
    label: string
): Promise<void> {
    if (secret === "password") {
        await assertSharedPasswordState(restarted, inner, value, `${label}: restart password state`);
        return;
    }
    assert.equal(restarted.getConfig()[secret], value ?? "", `${label}: restart credential`);
}

interface ClearedFieldCase {
    /** Subtest name: the field or fields the write clears. */
    name: string;
    /** What the inner store holds when the vault starts. It holds every field the write clears. */
    seed: Record<string, unknown>;
    /** Values the live and stored config show right after startup, when worth pinning. */
    loaded?: Record<string, unknown>;
    /** The write. A field set to undefined must be removed; any other field is set in the same write. */
    patch: Record<string, unknown>;
    /** Values the live, stored and restarted config must hold after the write. */
    expected: Record<string, unknown>;
    /** Other text that must be gone from storage after the write. */
    goneText?: string;
    /** The credential written alongside in "atomic" mode. Defaults to the shared password. */
    secret?: MixedSecret;
}

/**
 * Each row clears one or two optional config fields. A new optional setting needs a row here. Rows
 * that also set a canonical value check that it commits in the same write. The other optional
 * fields have their own tests in this file: the SMB URL alias, the metadata, tutorial and
 * Zrok-enable fields, and the two credential aliases.
 */
const CLEARED_FIELD_CASES: ClearedFieldCase[] = [
    {
        name: "useCustomCertificate and use_custom_certificate",
        seed: { useCustomCertificate: true, use_custom_certificate: false },
        patch: { useCustomCertificate: undefined, use_custom_certificate: undefined },
        expected: {}
    },
    {
        name: "persist_logs",
        seed: { persistLogs: true, persist_logs: false },
        patch: { persist_logs: undefined },
        expected: { persistLogs: true }
    },
    {
        name: "error_log_ingestion_enabled",
        seed: { errorLogIngestionEnabled: true, error_log_ingestion_enabled: false },
        patch: { error_log_ingestion_enabled: undefined },
        expected: { errorLogIngestionEnabled: true }
    },
    {
        name: "auto_caffeinate",
        seed: { autoCaffeinate: true, auto_caffeinate: false },
        patch: { auto_caffeinate: undefined },
        expected: { autoCaffeinate: true }
    },
    {
        name: "auto_start",
        seed: { autoStart: false, autoStartMethod: "unset", auto_start: true },
        patch: { auto_start: undefined },
        expected: { autoStart: false, autoStartMethod: "unset" }
    },
    {
        name: "auto_start_method",
        seed: { autoStartMethod: "unset", auto_start_method: "launch-agent" },
        patch: { autoStartMethod: "login-item", auto_start_method: undefined },
        expected: { autoStartMethod: "login-item" }
    },
    {
        name: "enable_private_api",
        seed: { enable_private_api: true },
        loaded: { enablePrivateApi: false, enable_private_api: true },
        patch: { enablePrivateApi: true, enable_private_api: undefined },
        expected: { enablePrivateApi: true }
    },
    {
        name: "tls_enabled",
        seed: { tls_enabled: true },
        loaded: { tlsEnabled: false, tls_enabled: true },
        patch: { tlsEnabled: true, tls_enabled: undefined },
        expected: { tlsEnabled: true }
    },
    {
        name: "tls_port",
        seed: { tls_port: 8443 },
        loaded: { tlsPort: 1235, tls_port: 8443 },
        patch: { tlsPort: 9443, tls_port: undefined },
        expected: { tlsPort: 9443 }
    },
    {
        name: "tls_mode",
        seed: { tls_mode: "letsencrypt" },
        loaded: { tlsMode: "self-signed", tls_mode: "letsencrypt" },
        patch: { tlsMode: "custom", tls_mode: undefined },
        expected: { tlsMode: "custom" }
    },
    {
        name: "tls_cert_path and tls_key_path",
        seed: { tls_cert_path: "  ../legacy/Certificate File.pem  ", tls_key_path: "../legacy/Private Key.pem\n" },
        loaded: {
            tlsCertPath: "",
            tlsKeyPath: "",
            tls_cert_path: "  ../legacy/Certificate File.pem  ",
            tls_key_path: "../legacy/Private Key.pem\n"
        },
        patch: {
            tlsCertPath: "  ./current/Certificate File.pem  ",
            tls_cert_path: undefined,
            tlsKeyPath: "./current/Private Key.pem\n",
            tls_key_path: undefined
        },
        expected: { tlsCertPath: "  ./current/Certificate File.pem  ", tlsKeyPath: "./current/Private Key.pem\n" }
    },
    {
        name: "tls_domain",
        seed: { tls_domain: "  Legacy.MixedCase.Example.test\n  " },
        loaded: { tlsDomain: "", tls_domain: "  Legacy.MixedCase.Example.test\n  " },
        patch: { tlsDomain: "  Current.MixedCase.Example.test\n  ", tls_domain: undefined },
        expected: { tlsDomain: "  Current.MixedCase.Example.test\n  " }
    },
    {
        name: "rcs_enabled",
        seed: { rcs_enabled: true },
        loaded: { rcsEnabled: false, rcs_enabled: true },
        patch: { rcsEnabled: true, rcs_enabled: undefined },
        expected: { rcsEnabled: true }
    },
    {
        name: "rcs_ping_minutes",
        seed: { rcs_ping_minutes: 239 },
        loaded: { rcsPingMinutes: 20, rcs_ping_minutes: 239 },
        patch: { rcsPingMinutes: 37, rcs_ping_minutes: undefined },
        expected: { rcsPingMinutes: 37 }
    },
    {
        name: "tunnel_provider",
        seed: { tunnel_provider: "cloudflare" },
        loaded: { tunnelProvider: "none", tunnel_provider: "cloudflare" },
        patch: { tunnelProvider: "zrok", tunnel_provider: undefined },
        expected: { tunnelProvider: "zrok" }
    },
    {
        name: "enable_ft_private_api",
        seed: { enable_ft_private_api: true },
        loaded: { enableFtPrivateApi: false, enable_ft_private_api: true },
        patch: { enableFtPrivateApi: true, enable_ft_private_api: undefined },
        expected: { enableFtPrivateApi: true }
    },
    {
        name: "encrypt_coms",
        seed: { encryptComs: false, encrypt_coms: true },
        patch: { encryptComs: true, encrypt_coms: undefined },
        expected: { encryptComs: true }
    },
    {
        name: "open_findmy_on_startup",
        seed: { openFindmyOnStartup: false, open_findmy_on_startup: true },
        patch: { open_findmy_on_startup: undefined },
        expected: { openFindmyOnStartup: false }
    },
    {
        name: "socket_port",
        seed: { socketPort: 4321, socket_port: 5678 },
        patch: { socket_port: undefined },
        expected: { socketPort: 4321 }
    },
    {
        name: "message_backup_smb_username",
        seed: { messageBackupSmbUsername: "canonical-user", message_backup_smb_username: "legacy-user" },
        patch: { message_backup_smb_username: undefined },
        expected: { messageBackupSmbUsername: "canonical-user" },
        secret: "messageBackupSmbPassword"
    },
    {
        name: "message_backup_interval",
        seed: { messageBackupInterval: "weekly", message_backup_interval: "hourly" },
        patch: { message_backup_interval: undefined },
        expected: { messageBackupInterval: "weekly" }
    },
    {
        name: "message_backup_retain_snapshots",
        seed: { messageBackupRetainSnapshots: 7, message_backup_retain_snapshots: 11 },
        patch: { message_backup_retain_snapshots: undefined },
        expected: { messageBackupRetainSnapshots: 7 }
    },
    {
        name: "message_backup_destination_type",
        seed: { messageBackupDestinationType: "folder", message_backup_destination_type: "smb" },
        patch: { message_backup_destination_type: undefined },
        expected: { messageBackupDestinationType: "folder" }
    },
    {
        name: "message_backup_folder_path",
        seed: {
            messageBackupFolderPath: "/Volumes/Canonical Backups",
            message_backup_folder_path: "/Users/legacy/Private Backups"
        },
        patch: { message_backup_folder_path: undefined },
        expected: { messageBackupFolderPath: "/Volumes/Canonical Backups" },
        goneText: "/Users/legacy/Private Backups"
    },
    {
        name: "message_backup_enabled",
        seed: { messageBackupEnabled: true, message_backup_enabled: false },
        patch: { message_backup_enabled: undefined },
        expected: { messageBackupEnabled: true }
    },
    {
        name: "acme_email",
        seed: { acmeEmail: "canonical@example.com", acme_email: "legacy@example.com" },
        patch: { acme_email: undefined },
        expected: { acmeEmail: "canonical@example.com" },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "acme_staging",
        seed: { acmeStaging: true, acme_staging: false },
        patch: { acme_staging: undefined },
        expected: { acmeStaging: true },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_enabled",
        seed: { cloudflareDdnsEnabled: false, cloudflare_ddns_enabled: true },
        patch: { cloudflare_ddns_enabled: undefined },
        expected: { cloudflareDdnsEnabled: false },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_record",
        seed: {
            cloudflareDdnsRecord: "  Canonical.Example.TEST.  ",
            cloudflare_ddns_record: "  Legacy.Example.TEST.  "
        },
        patch: { cloudflare_ddns_record: undefined },
        expected: { cloudflareDdnsRecord: "  Canonical.Example.TEST.  " },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_zone",
        seed: { cloudflareDdnsZone: "  Canonical.Example.TEST.  ", cloudflare_ddns_zone: "  Legacy.Example.TEST.  " },
        patch: { cloudflare_ddns_zone: undefined },
        expected: { cloudflareDdnsZone: "  Canonical.Example.TEST.  " },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_proxied",
        seed: { cloudflareDdnsProxied: false, cloudflare_ddns_proxied: true },
        patch: { cloudflare_ddns_proxied: undefined },
        expected: { cloudflareDdnsProxied: false },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_interval_seconds",
        seed: { cloudflareDdnsIntervalSeconds: 600, cloudflare_ddns_interval_seconds: 60 },
        patch: { cloudflare_ddns_interval_seconds: undefined },
        expected: { cloudflareDdnsIntervalSeconds: 600 },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "rcs_discovery_minutes",
        seed: { rcsDiscoveryMinutes: 5, rcs_discovery_minutes: Number.MAX_VALUE },
        patch: { rcs_discovery_minutes: undefined },
        expected: { rcsDiscoveryMinutes: 5 }
    },
    {
        name: "server_address",
        seed: {
            serverAddress: "http://public-legacy.example.test:1234",
            server_address: "https://legacy-alias.example.test:4321"
        },
        patch: { server_address: undefined },
        expected: { serverAddress: "http://public-legacy.example.test:1234" }
    },
    {
        name: "rcs_reconcile_enabled",
        seed: { rcsReconcileEnabled: false, rcs_reconcile_enabled: true },
        patch: { rcs_reconcile_enabled: undefined },
        expected: { rcsReconcileEnabled: false }
    },
    {
        // A defined proxyService makes the schema drop proxy_service, so each spelling gets its own row.
        name: "proxyService",
        seed: { proxyService: "lan-url" },
        patch: { proxyService: undefined },
        expected: {}
    },
    {
        name: "proxy_service",
        seed: { proxy_service: "lan-url" },
        patch: { proxy_service: undefined },
        expected: {}
    },
    {
        name: "startViaTerminal and start_via_terminal",
        seed: { startViaTerminal: true, start_via_terminal: false },
        patch: { startViaTerminal: undefined, start_via_terminal: undefined },
        expected: {}
    },
    {
        name: "hideDockIcon and hide_dock_icon",
        seed: { hideDockIcon: true, hide_dock_icon: false },
        patch: { hideDockIcon: undefined, hide_dock_icon: undefined },
        expected: {}
    },
    {
        name: "startMinimized and start_minimized",
        seed: { startMinimized: true, start_minimized: false },
        patch: { startMinimized: undefined, start_minimized: undefined },
        expected: {}
    },
    {
        name: "facetimeCalling and facetime_calling",
        seed: { facetimeCalling: true, facetime_calling: false },
        patch: { facetimeCalling: undefined, facetime_calling: undefined },
        expected: {}
    }
];

// Each row clears fields with explicit undefined, once in an ordinary write and once in the same
// write as a credential (an atomic commit), then restarts the vault. The inner store keeps its own
// copy of the config and merges each write over that copy, so the vault must pass every clear on to
// it or the stored config keeps the old value. VaultedConfigStore does this with one loop over the
// patch, and a row fails if that loop skips its field.
test("cleared optional config fields stay cleared through ordinary and atomic Vault writes and a restart", async t => {
    for (const row of CLEARED_FIELD_CASES) {
        await t.test(row.name, async () => {
            const secret = row.secret ?? "password";
            const secretValue = `VAULT_CLEARED_FIELD_${secret.toUpperCase()}_CANARY`;
            const clearedKeys = Object.keys(row.patch).filter(key => row.patch[key] === undefined);
            const assertFieldsAfterWrite = (config: Record<string, unknown>, label: string): void => {
                for (const key of clearedKeys) {
                    assert.equal(Object.hasOwn(config, key), false, `${label}: ${key} is removed`);
                }
                for (const [key, value] of Object.entries(row.expected)) {
                    assert.deepEqual(config[key], value, `${label}: ${key}`);
                }
            };

            for (const mode of ["ordinary", "atomic"] as const) {
                const secrets = new InMemorySecretStore();
                const inner = new WriteCountingStore(row.seed);
                const store = await VaultedConfigStore.create(inner, secrets, silent);
                for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
                    for (const key of clearedKeys) {
                        assert.equal(Object.hasOwn(config, key), true, `${mode}: ${key} is present before the write`);
                    }
                    for (const [key, value] of Object.entries(row.loaded ?? {})) {
                        assert.deepEqual(config[key], value, `${mode}: ${key} after startup`);
                    }
                }
                inner.ordinaryWrites = 0;
                inner.atomicWrites = 0;

                await store.setConfig({
                    ...row.patch,
                    ...(mode === "atomic" ? { [secret]: secretValue } : {})
                } as never);

                assertFieldsAfterWrite(store.getConfig() as Record<string, unknown>, `${mode} live`);
                assertFieldsAfterWrite(inner.getConfig() as Record<string, unknown>, `${mode} stored`);
                const rawAfterCommit = rawPersisted(inner);
                for (const text of [...clearedKeys, ...(row.goneText === undefined ? [] : [row.goneText])]) {
                    assert.equal(rawAfterCommit.includes(text), false, `${mode}: storage no longer holds ${text}`);
                }
                assert.equal(
                    rawAfterCommit.includes(secretValue),
                    false,
                    `${mode}: credential plaintext is not stored`
                );
                assert.equal(inner.ordinaryWrites, mode === "ordinary" ? 1 : 0, `${mode}: ordinary write count`);
                assert.equal(inner.atomicWrites, mode === "atomic" ? 1 : 0, `${mode}: atomic write count`);
                if (mode === "atomic") {
                    await assertMixedSecretSaved(store, inner, secrets, secret, secretValue, mode);
                }

                const envelopesBeforeRestart = inner.getSecretsBlob();
                const writesBeforeRestart = inner.ordinaryWrites + inner.atomicWrites;
                const restarted = await VaultedConfigStore.create(inner, secrets, silent);
                assertFieldsAfterWrite(restarted.getConfig() as Record<string, unknown>, `${mode} restarted`);
                await assertMixedSecretAfterRestart(
                    restarted,
                    inner,
                    secret,
                    mode === "atomic" ? secretValue : null,
                    mode
                );
                assert.equal(
                    inner.ordinaryWrites + inner.atomicWrites,
                    writesBeforeRestart,
                    `${mode}: restart performs no rewrite`
                );
                assert.equal(rawPersisted(inner), rawAfterCommit, `${mode}: restart leaves storage byte-stable`);
                assert.deepEqual(
                    inner.getSecretsBlob(),
                    envelopesBeforeRestart,
                    `${mode}: restart keeps the ciphertext`
                );
                assert.equal(
                    rawPersisted(inner).includes(secretValue),
                    false,
                    `${mode}: restart storage has no plaintext`
                );
            }
        });
    }
});

/** Marker inside the invalid object values below; it must never reach storage, logs or events. */
const REJECTED_VALUE_CANARY = "VAULT_REJECTED_VALUE_CANARY";

interface RejectedWriteCase {
    /** Subtest name. */
    name: string;
    /** What the inner store holds when the vault starts. A `password` here must still verify afterwards. */
    seed: Record<string, unknown>;
    /** Values the live and stored config show right after startup, when worth pinning. */
    loaded?: Record<string, unknown>;
    /** The invalid part of the write. The test adds a new value for `secret`. */
    patch: Record<string, unknown>;
    /** Text of the invalid value that must not be stored or echoed anywhere. */
    rejectedText?: string;
    /** The credential sent in the same write. Defaults to the shared password. */
    secret?: MixedSecret;
}

/** One row per invalid value. Object values carry REJECTED_VALUE_CANARY. */
const REJECTED_WRITE_CASES: RejectedWriteCase[] = [
    {
        name: "useCustomCertificate as an object",
        seed: { password: "before-password", useCustomCertificate: false },
        patch: { useCustomCertificate: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "persist_logs as an object",
        seed: { password: "before-password", persistLogs: false },
        patch: { persist_logs: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "error_log_ingestion_enabled as an object",
        seed: { password: "before-password", errorLogIngestionEnabled: false },
        patch: { error_log_ingestion_enabled: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "auto_caffeinate as an object",
        seed: { password: "before-password", autoCaffeinate: false },
        patch: { auto_caffeinate: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "auto_start as an object",
        seed: { password: "before-password", autoStart: false, autoStartMethod: "unset", auto_start: true },
        patch: { auto_start: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "auto_start_method as an object",
        seed: { password: "before-password", autoStartMethod: "unset", auto_start_method: "launch-agent" },
        patch: { auto_start_method: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "enable_private_api as an object",
        seed: { password: "before-password", enable_private_api: true },
        loaded: { enablePrivateApi: false, enable_private_api: true },
        patch: { enable_private_api: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "tls_enabled as an object",
        seed: { password: "before-password", tls_enabled: true },
        loaded: { tlsEnabled: false, tls_enabled: true },
        patch: { tls_enabled: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "tls_domain as an object",
        seed: { password: "before-password", tls_domain: "legacy.test" },
        loaded: { tlsDomain: "", tls_domain: "legacy.test" },
        patch: { tls_domain: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "rcs_enabled as an object",
        seed: { password: "before-password", rcs_enabled: true },
        loaded: { rcsEnabled: false, rcs_enabled: true },
        patch: { rcs_enabled: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "rcsPingMinutes above its maximum while clearing rcs_ping_minutes",
        seed: { password: "before-password", rcs_ping_minutes: 21 },
        loaded: { rcsPingMinutes: 20, rcs_ping_minutes: 21 },
        patch: { rcsPingMinutes: 240, rcs_ping_minutes: undefined },
        rejectedText: '"rcsPingMinutes":240'
    },
    {
        name: "tunnel_provider as an unknown provider",
        seed: { password: "before-password", tunnel_provider: "cloudflare" },
        loaded: { tunnelProvider: "none", tunnel_provider: "cloudflare" },
        patch: { tunnel_provider: "ngrok" },
        rejectedText: '"ngrok"'
    },
    {
        name: "tunnel_provider as an object",
        seed: { password: "before-password", tunnel_provider: "cloudflare" },
        loaded: { tunnelProvider: "none", tunnel_provider: "cloudflare" },
        patch: { tunnel_provider: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "enable_ft_private_api as an object",
        seed: { password: "before-password", enable_ft_private_api: true },
        loaded: { enableFtPrivateApi: false, enable_ft_private_api: true },
        patch: { enable_ft_private_api: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "encrypt_coms as an object",
        seed: { password: "before-password", encryptComs: false, encrypt_coms: true },
        patch: { encrypt_coms: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "open_findmy_on_startup as an object",
        seed: { password: "before-password", openFindmyOnStartup: false },
        patch: { open_findmy_on_startup: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "socket_port as an object",
        seed: { password: "before-password", socketPort: 4321 },
        patch: { socket_port: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "message_backup_smb_username as an object",
        seed: { messageBackupSmbUsername: "before-user" },
        patch: { message_backup_smb_username: { marker: REJECTED_VALUE_CANARY } },
        secret: "messageBackupSmbPassword"
    },
    {
        name: "message_backup_interval as an unknown interval",
        seed: { password: "before-password", messageBackupInterval: "daily" },
        patch: { message_backup_interval: "monthly" }
    },
    {
        name: "message_backup_retain_snapshots as an object",
        seed: { password: "before-password", messageBackupRetainSnapshots: 7, message_backup_retain_snapshots: 11 },
        patch: { message_backup_retain_snapshots: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "message_backup_destination_type as an unknown type",
        seed: {
            password: "before-password",
            messageBackupDestinationType: "folder",
            message_backup_destination_type: "smb"
        },
        patch: { message_backup_destination_type: "ftp" },
        rejectedText: '"ftp"'
    },
    {
        name: "message_backup_folder_path as an object holding a private path",
        seed: {
            password: "before-password",
            messageBackupFolderPath: "/Volumes/Canonical Backups",
            message_backup_folder_path: "/Volumes/Legacy Backups"
        },
        patch: { message_backup_folder_path: { path: `/Users/private/${REJECTED_VALUE_CANARY}` } }
    },
    {
        name: "message_backup_enabled as an object",
        seed: { password: "before-password", messageBackupEnabled: false, message_backup_enabled: true },
        patch: { message_backup_enabled: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "acme_email as an object",
        seed: { acmeEmail: "before@example.com", cloudflareDdnsApiToken: "before-token" },
        patch: { acme_email: { marker: REJECTED_VALUE_CANARY } },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "acme_staging as a string",
        seed: { acmeStaging: false, cloudflareDdnsApiToken: "before-token" },
        patch: { acme_staging: "true" },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_enabled as a string",
        seed: { cloudflareDdnsEnabled: false, cloudflareDdnsApiToken: "before-token" },
        patch: { cloudflare_ddns_enabled: "false" },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_record as an object",
        seed: { cloudflareDdnsRecord: "before.example.test", cloudflareDdnsApiToken: "before-token" },
        patch: { cloudflare_ddns_record: { marker: REJECTED_VALUE_CANARY } },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_zone as an object",
        seed: { cloudflareDdnsZone: "before.example.test", cloudflareDdnsApiToken: "before-token" },
        patch: { cloudflare_ddns_zone: { marker: REJECTED_VALUE_CANARY } },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_proxied as a string",
        seed: { cloudflareDdnsProxied: false, cloudflareDdnsApiToken: "before-token" },
        patch: { cloudflare_ddns_proxied: "false" },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "cloudflare_ddns_interval_seconds below its minimum",
        seed: { cloudflareDdnsIntervalSeconds: 300, cloudflareDdnsApiToken: "before-token" },
        patch: { cloudflare_ddns_interval_seconds: 59 },
        secret: "cloudflareDdnsApiToken"
    },
    {
        name: "rcs_discovery_minutes as an object",
        seed: { password: "before-password", rcsDiscoveryMinutes: 5, rcs_discovery_minutes: 9 },
        patch: { rcs_discovery_minutes: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "server_address as an object",
        seed: {
            password: "before-password",
            serverAddress: "https://before.example.test",
            server_address: "http://historical-public.example.test:1234"
        },
        patch: { server_address: { marker: REJECTED_VALUE_CANARY } }
    },
    {
        name: "rcs_reconcile_enabled as an object",
        seed: { password: "before-password", rcsReconcileEnabled: false, rcs_reconcile_enabled: true },
        patch: { rcs_reconcile_enabled: { marker: REJECTED_VALUE_CANARY } }
    }
];

// Each row sends an invalid value together with a new credential. The whole write must be rejected
// with a ZodError before anything is stored, logged or published. Every row is sent straight to the
// vault and through ConfigService.update with a post-commit callback (ConfigService is the only
// production code that calls the vault's setConfig).
test("an invalid optional config value blocks a mixed credential before any Vault or ConfigService effect", async t => {
    for (const row of REJECTED_WRITE_CASES) {
        await t.test(row.name, async () => {
            const secret = row.secret ?? "password";
            const secretValue = `VAULT_REJECTED_WRITE_${secret.toUpperCase()}_CANARY`;
            for (const via of ["vault", "ConfigService"] as const) {
                const inner = new WriteCountingStore(row.seed);
                const secrets = new WriteCountingSecrets();
                const log = recordingLogger();
                const store = await VaultedConfigStore.create(inner, secrets, log.logger);
                for (const config of [store.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
                    for (const [key, value] of Object.entries(row.loaded ?? {})) {
                        assert.deepEqual(config[key], value, `${via}: ${key} after startup`);
                    }
                }
                inner.ordinaryWrites = 0;
                inner.atomicWrites = 0;
                secrets.writes = 0;
                secrets.deletes = 0;
                log.calls.length = 0;
                const configBefore = structuredClone(store.getConfig());
                const diskBefore = structuredClone(inner.getConfig());
                const envelopesBefore = inner.getSecretsBlob();
                const rawBefore = rawPersisted(inner);
                const published: unknown[] = [];
                const bus = new EventBus<ConfigEvents>();
                bus.on("config-changed", changes => {
                    published.push(changes);
                });
                const configService = new ConfigService(store, bus, log.logger);
                let postCommitCalls = 0;
                const write = { ...row.patch, [secret]: secretValue } as never;

                await assert.rejects(
                    via === "vault"
                        ? store.setConfig(write)
                        : configService.update(write, () => {
                              postCommitCalls += 1;
                          }),
                    error => error instanceof z.ZodError
                );

                assert.deepEqual(store.getConfig(), configBefore, `${via}: live config stays unchanged`);
                assert.deepEqual(inner.getConfig(), diskBefore, `${via}: stored config stays unchanged`);
                assert.deepEqual(inner.getSecretsBlob(), envelopesBefore, `${via}: ciphertext stays unchanged`);
                assert.equal(rawPersisted(inner), rawBefore, `${via}: storage stays byte-stable`);
                if (typeof row.seed.password === "string") {
                    await assertSharedPasswordProtected(
                        store,
                        inner,
                        row.seed.password,
                        `${via}: the old password still verifies`
                    );
                }
                assert.equal(inner.ordinaryWrites, 0, `${via}: no ordinary commit is attempted`);
                assert.equal(inner.atomicWrites, 0, `${via}: no atomic commit is attempted`);
                assert.equal(secrets.writes, 0, `${via}: the Keychain data-key store is not written`);
                assert.equal(secrets.deletes, 0, `${via}: no Keychain item is deleted`);
                assert.deepEqual(log.calls, [], `${via}: the validation rejection is not logged`);
                assert.deepEqual(published, [], `${via}: no config event is published`);
                assert.equal(postCommitCalls, 0, `${via}: the post-commit callback does not run`);
                const observable = JSON.stringify({
                    live: store.getConfig(),
                    disk: inner.getConfig(),
                    envelopes: inner.getSecretsBlob(),
                    logs: log.calls,
                    published
                });
                const rejectedTexts = [secretValue, REJECTED_VALUE_CANARY];
                if (row.rejectedText !== undefined) rejectedTexts.push(row.rejectedText);
                for (const text of rejectedTexts) {
                    assert.equal(observable.includes(text), false, `${via}: ${text} is not echoed`);
                    assert.equal(rawPersisted(inner).includes(text), false, `${via}: ${text} is not stored`);
                }
            }
        });
    }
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

        override async markRetiredZrokTokenCleanupComplete(): Promise<void> {
            timeline.push("store:mark-complete");
            return super.markRetiredZrokTokenCleanupComplete();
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
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true, "completion waits only for the purge");
    assert.deepEqual(secrets.reads, [], "cleanup reads no Keychain item, not even the data key");
    assert.equal(await secrets.peek("__bbd_secrets_data_key__"), null, "cleanup does not mint a data key");
    assert.deepEqual(timeline.slice(0, 4), [
        "store:strip",
        "store:compact",
        "store:marker-cleared",
        "store:mark-complete"
    ]);
});

test("retired Zrok cleanup completes after the purge without reading or deleting Keychain items", async () => {
    const events: string[] = [];
    class RecordingSecrets extends InMemorySecretStore {
        async peek(account: string): Promise<string | null> {
            return super.get(account);
        }

        override async get(account: string): Promise<string | null> {
            events.push(`secret:get:${account}`);
            return super.get(account);
        }

        override async delete(account: string): Promise<void> {
            events.push(`secret:delete:${account}`);
            return super.delete(account);
        }
    }
    class CleanupStore extends InMemoryConfigStore {
        constructor() {
            super({}, { retiredZrokTokenCleanupComplete: false });
        }

        override async markRetiredZrokTokenCleanupComplete(): Promise<void> {
            events.push("store:mark-complete");
            return super.markRetiredZrokTokenCleanupComplete();
        }
    }

    const inner = new CleanupStore();
    const secrets = new RecordingSecrets();
    // No Gator build ever wrote these accounts in its own service. If such items appeared anyway,
    // startup leaves them alone; the privacy erase still lists them.
    await secrets.set("zrokToken", "RETIRED_CANONICAL_KEYCHAIN_CANARY");
    await secrets.set("zrok_token", "");

    await VaultedConfigStore.create(inner, secrets, silent);

    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true, "nothing pending in config.db means complete");
    assert.equal(events.filter(event => event === "store:mark-complete").length, 1, "completion is written once");
    assert.deepEqual(
        events.filter(event => event.includes("zrokToken") || event.includes("zrok_token")),
        [],
        "no Keychain call names a retired Zrok account"
    );
    assert.equal(
        events.some(event => event.startsWith("secret:delete:")),
        false,
        "startup deletes no Keychain item"
    );
    assert.equal(await secrets.peek("zrokToken"), "RETIRED_CANONICAL_KEYCHAIN_CANARY", "the item is left alone");
    assert.equal(await secrets.peek("zrok_token"), "", "the empty item is left alone");

    events.length = 0;
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(events.includes("store:mark-complete"), false, "a completed restart writes nothing again");
    assert.deepEqual(
        events.filter(event => event.includes("zrokToken") || event.includes("zrok_token")),
        [],
        "a completed restart makes no Zrok Keychain call either"
    );
});

test("retired Zrok cleanup completes while the Keychain is locked and unlocking adds no Zrok call", async () => {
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
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true, "a locked Keychain does not delay completion");
    assert.deepEqual(secrets.reads, [], "the locked Keychain is not read");

    secrets.setAvailable(true);
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(
        secrets.reads.some(account => account === "zrokToken" || account === "zrok_token"),
        false,
        "an unlocked restart reads no retired Zrok account"
    );
    assert.equal(await secrets.peek("zrokToken"), "RETIRED_UNAVAILABLE_CANONICAL_CANARY", "the item is left alone");
    assert.equal(await secrets.peek("zrok_token"), "RETIRED_UNAVAILABLE_ALIAS_CANARY", "the item is left alone");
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
    const keychainCalls: string[] = [];
    class TrackingSecrets extends InMemorySecretStore {
        async peek(account: string): Promise<string | null> {
            return super.get(account);
        }

        override async get(account: string): Promise<string | null> {
            keychainCalls.push(`secret:get:${account}`);
            return super.get(account);
        }

        override async delete(account: string): Promise<void> {
            keychainCalls.push(`secret:delete:${account}`);
            return super.delete(account);
        }
    }

    const inner = new FailingCompletionStore();
    const secrets = new TrackingSecrets();
    await secrets.set("zrokToken", "RETIRED_MARKER_CANONICAL_CANARY");
    await secrets.set("zrok_token", "RETIRED_MARKER_ALIAS_CANARY");
    events.length = 0;
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), false, "failed final marker remains pending");
    assert.deepEqual(events, ["store:mark-complete"], "the marker is attempted once");

    inner.failCompletion = false;
    events.length = 0;
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true, "the next boot records completion");

    events.length = 0;
    await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(events.includes("store:mark-complete"), false, "completed cleanup remains a no-op on later boots");
    assert.deepEqual(
        keychainCalls.filter(call => call.includes("zrokToken") || call.includes("zrok_token")),
        [],
        "no boot makes a Keychain call for a retired Zrok account"
    );
    assert.equal(await secrets.peek("zrokToken"), "RETIRED_MARKER_CANONICAL_CANARY", "the item is left alone");
    assert.equal(await secrets.peek("zrok_token"), "RETIRED_MARKER_ALIAS_CANARY", "the item is left alone");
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

test("migrating and clearing a secret never ask the Keychain to delete anything", async () => {
    class NoDeleteSecrets extends InMemorySecretStore {
        deleteAttempts = 0;

        override async delete(): Promise<void> {
            this.deleteAttempts += 1;
            throw new Error("delete unsupported");
        }
    }
    const secrets = new NoDeleteSecrets();
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: "cf-token" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    await store.setConfig({ cloudflareDdnsApiToken: "" } as never);

    // The envelope was the credential's only stored copy, so dropping it completes the clear.
    assert.equal(secrets.deleteAttempts, 0, "neither the migration nor the clear deletes a Keychain item");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), null);
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "");
});

// The migration path off the old keychain layout, and the guard that stops a value truncated by
// the old 96-byte ceiling from overwriting a good credential.
test("migrates a legacy keychain secret into an envelope and leaves the read-only source alone", async () => {
    const secrets = new InMemorySecretStore();
    await secrets.set("cloudflareDdnsApiToken", "legacy-token");
    const inner = new InMemoryConfigStore({}); // disk blank — the value only exists in the keychain
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    assert.equal(store.getConfig().cloudflareDdnsApiToken, "legacy-token", "hydrated from the keychain");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "legacy-token", "now an envelope");
    // With no separate reader, the vault reads this store's per-secret items through a read-only
    // view, the same way production reads the old shared service. A source is never deleted.
    assert.equal(await secrets.get("cloudflareDdnsApiToken"), "legacy-token", "the read-only source is untouched");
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
        "a failed migration leaves the read-only source in place"
    );
    assert.deepEqual(inner.getSecretsBlob(), {});
    assert.ok(!rawPersisted(inner).includes("LEGACY_PERSIST_FAILURE_CANARY"));

    inner.failAtomicWrites = false;
    const retried = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(retried.getConfig().cloudflareDdnsApiToken, "LEGACY_PERSIST_FAILURE_CANARY");
    assert.equal(await storedSecret(inner, secrets, "cloudflareDdnsApiToken"), "LEGACY_PERSIST_FAILURE_CANARY");
    assert.equal(
        await secrets.get("cloudflareDdnsApiToken"),
        "LEGACY_PERSIST_FAILURE_CANARY",
        "a successful retry leaves the read-only source in place"
    );
});

test("clearing a migrated secret neither deletes nor resurrects its read-only legacy source", async () => {
    class NoDeleteSecrets extends InMemorySecretStore {
        deleteAttempts = 0;

        override async delete(): Promise<void> {
            this.deleteAttempts += 1;
            throw new Error("legacy cleanup unavailable");
        }
    }

    const secrets = new NoDeleteSecrets();
    await secrets.set("cloudflareDdnsApiToken", "legacy-token");
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    assert.ok(inner.getSecretsBlob()["cloudflareDdnsApiToken"], "legacy migration committed an authoritative envelope");

    await store.setConfig({ cloudflareDdnsApiToken: "" } as never);

    assert.equal(store.getConfig().cloudflareDdnsApiToken, "");
    assert.equal(inner.getSecretsBlob()["cloudflareDdnsApiToken"], undefined, "the clear drops the envelope");
    assert.equal(await secrets.get("cloudflareDdnsApiToken"), "legacy-token", "the source item is untouched");
    assert.equal(secrets.deleteAttempts, 0, "no Keychain delete is attempted");
    // The one-time legacy inventory already ran on the first boot, so a restart cannot import the
    // untouched source again.
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "", "the cleared credential stays cleared");
});

test("an explicit blank leaves a stale per-secret Keychain item alone", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);
    await secrets.set("cloudflareDdnsApiToken", "STALE_BLANK_CLEAR_CANARY");

    await store.setConfig({ cloudflareDdnsApiToken: "" } as never);

    assert.equal(await secrets.get("cloudflareDdnsApiToken"), "STALE_BLANK_CLEAR_CANARY", "the item is not deleted");
    assert.deepEqual(inner.getSecretsBlob(), {});
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "", "the item is never read back in");
});

/**
 * Records every call the vault makes to Gator's own Keychain service. Production passes a separate
 * read-only reader for the old shared service, so a test that does the same sees only Gator's items.
 */
class RecordingGatorKeychain extends InMemorySecretStore {
    readonly calls: string[] = [];

    override async available(): Promise<boolean> {
        this.calls.push("available");
        return super.available();
    }

    override async get(account: string): Promise<string | null> {
        this.calls.push(`get:${account}`);
        return super.get(account);
    }

    override async set(account: string, secret: string): Promise<void> {
        this.calls.push(`set:${account}`);
        return super.set(account, secret);
    }

    override async delete(account: string): Promise<void> {
        this.calls.push(`delete:${account}`);
        return super.delete(account);
    }

    /** Return the calls recorded since the last take and start a new list. */
    take(): string[] {
        return this.calls.splice(0);
    }
}

/**
 * Let a password save's post-commit work finish. It starts on the next setImmediate and, for a new
 * password, first warms the verifier cache; verifying that password waits for the same derivation.
 */
async function settlePasswordMaintenance(store: VaultedConfigStore, password?: string): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (password !== undefined) assert.equal(await store.verifySharedPassword(password), "ok");
    await new Promise<void>(resolve => setImmediate(resolve));
}

test("a credential save succeeds when the Keychain stops answering after startup", async () => {
    class KeychainFailingAfterStartup extends InMemorySecretStore {
        failing = false;
        readonly callsWhileFailing: string[] = [];

        override async get(account: string): Promise<string | null> {
            if (this.failing) {
                this.callsWhileFailing.push(`get:${account}`);
                throw new Error("simulated Keychain read failure after startup");
            }
            return super.get(account);
        }

        override async set(account: string, secret: string): Promise<void> {
            if (this.failing) {
                this.callsWhileFailing.push(`set:${account}`);
                throw new Error("simulated Keychain write failure after startup");
            }
            return super.set(account, secret);
        }

        override async delete(account: string): Promise<void> {
            if (this.failing) {
                this.callsWhileFailing.push(`delete:${account}`);
                throw new Error("simulated Keychain delete failure after startup");
            }
            return super.delete(account);
        }
    }

    const keychain = new KeychainFailingAfterStartup();
    const inner = new InMemoryConfigStore({
        password: SHARED_PASSWORD,
        cloudflareDdnsApiToken: "LATER_LOCK_OLD_CANARY"
    });
    const store = await VaultedConfigStore.create(inner, keychain, silent);
    // Startup already holds the data key in memory, which is all a later save needs.
    keychain.failing = true;

    await store.setConfig({ cloudflareDdnsApiToken: "LATER_LOCK_NEW_CANARY" } as never);
    await store.setConfig({ messageBackupSmbPassword: "LATER_LOCK_SMB_CANARY" } as never);
    await store.setConfig({ messageBackupSmbPassword: "" } as never);
    await store.setConfig({ password: "LATER_LOCK_PASSWORD_CANARY" });
    await settlePasswordMaintenance(store, "LATER_LOCK_PASSWORD_CANARY");

    assert.deepEqual(keychain.callsWhileFailing, [], "no save reads, writes, or deletes a Keychain item");
    assert.equal(store.getConfig().cloudflareDdnsApiToken, "LATER_LOCK_NEW_CANARY");
    assert.equal(inner.getSecretsBlob().messageBackupSmbPassword, undefined, "the clear committed");
    for (const canary of ["LATER_LOCK_OLD_CANARY", "LATER_LOCK_NEW_CANARY", "LATER_LOCK_SMB_CANARY"]) {
        assert.ok(!rawPersisted(inner).includes(canary), `${canary} is never stored as plaintext`);
    }

    keychain.failing = false;
    assert.equal(await storedSecret(inner, keychain, "cloudflareDdnsApiToken"), "LATER_LOCK_NEW_CANARY");
    const restarted = await VaultedConfigStore.create(inner, keychain, silent);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "LATER_LOCK_NEW_CANARY");
    assert.equal(restarted.getConfig().messageBackupSmbPassword, "");
    await assertSharedPasswordProtected(restarted, inner, "LATER_LOCK_PASSWORD_CANARY");
});

test("startup and saves touch only the data key in Gator's own Keychain service", async () => {
    const dataKey = "__bbd_secrets_data_key__";
    const keychain = new RecordingGatorKeychain();
    const oldServiceReader = { get: async (): Promise<string | null> => null };
    const inner = new InMemoryConfigStore(
        {
            password: SHARED_PASSWORD,
            cloudflareDdnsApiToken: "CALL_LOG_CLOUDFLARE_CANARY",
            messageBackupSmbPassword: "CALL_LOG_SMB_CANARY",
            notifications: {
                fcm: { serviceAccount: SA, oauthClientSecret: "CALL_LOG_OAUTH_CANARY" },
                webpush: { vapidPrivateKey: "CALL_LOG_VAPID_CANARY" }
            }
        },
        { retiredZrokTokenCleanupComplete: false }
    );

    // The upgrade boot encrypts five plaintext credentials, turns the password into a verifier, and
    // finishes the retired Zrok cleanup. Only the probe and the new data key reach the Keychain.
    await VaultedConfigStore.create(inner, keychain, silent, oldServiceReader);
    assert.deepEqual(keychain.take(), ["available", `get:${dataKey}`, `set:${dataKey}`, `get:${dataKey}`]);
    assert.equal(inner.isRetiredZrokTokenCleanupComplete(), true);

    const store = await VaultedConfigStore.create(inner, keychain, silent, oldServiceReader);
    assert.deepEqual(keychain.take(), ["available", `get:${dataKey}`], "an ordinary restart reads only the data key");

    await store.setConfig({ cloudflareDdnsApiToken: "CALL_LOG_CLOUDFLARE_REPLACEMENT" } as never);
    const notifications = store.getConfig().notifications;
    await store.setConfig({
        notifications: {
            ...notifications,
            fcm: { ...notifications.fcm, oauthClientSecret: "CALL_LOG_OAUTH_REPLACEMENT" }
        }
    });
    await store.setConfig({ messageBackupSmbPassword: "" } as never);
    await store.setConfig({ password: "CALL_LOG_PASSWORD_REPLACEMENT" });
    await settlePasswordMaintenance(store, "CALL_LOG_PASSWORD_REPLACEMENT");
    await store.setConfig({ password: "" });
    await settlePasswordMaintenance(store);
    assert.deepEqual(keychain.take(), [], "credential and password saves make no Keychain call");

    const restarted = await VaultedConfigStore.create(inner, keychain, silent, oldServiceReader);
    assert.deepEqual(keychain.take(), ["available", `get:${dataKey}`]);
    assert.equal(restarted.getConfig().cloudflareDdnsApiToken, "CALL_LOG_CLOUDFLARE_REPLACEMENT");
    assert.equal(restarted.getConfig().notifications.fcm.oauthClientSecret, "CALL_LOG_OAUTH_REPLACEMENT");
    assert.deepEqual(restarted.getConfig().notifications.fcm.serviceAccount, SA);
    assert.equal(restarted.getConfig().messageBackupSmbPassword, "");
    assert.equal(restarted.sharedPasswordConfigured(), false);
});

test("a lost Gator data key is copied back from the old service only after it opens every envelope", async () => {
    const dataKeyAccount = "__bbd_secrets_data_key__";
    const token = "OLD_SERVICE_COPY_CANARY";
    const inner = new InMemoryConfigStore({ cloudflareDdnsApiToken: token });
    const keychain = new InMemorySecretStore();
    await VaultedConfigStore.create(inner, keychain, silent, { get: async (): Promise<string | null> => null });
    const originalKey = await keychain.get(dataKeyAccount);
    assert.ok(originalKey, "sanity: the first start created Gator's data key");
    const envelopes = inner.getSecretsBlob();
    assert.ok(envelopes.cloudflareDdnsApiToken, "sanity: the token is now an envelope");

    // A read-only stand-in for the old bluebubbles-server service that records every read.
    const oldService = (dataKey: string) => {
        const reads: string[] = [];
        const reader = {
            get: async (account: string): Promise<string | null> => {
                reads.push(account);
                return account === dataKeyAccount ? dataKey : null;
            }
        };
        return { reads, reader };
    };

    // (a) Gator's key is gone and the old service holds a key that cannot open the envelope.
    await keychain.delete(dataKeyAccount);
    const unprovenKey = oldService(generateDataKey());
    const unprovenLog = recordingLogger();
    const unproven = await VaultedConfigStore.create(inner, keychain, unprovenLog.logger, unprovenKey.reader);
    assert.equal(unproven.secureStorageAvailable, false);
    assert.equal(unproven.getConfig().cloudflareDdnsApiToken, "");
    assert.equal(await keychain.get(dataKeyAccount), null, "a key that opens no envelope is never copied");
    assert.deepEqual(inner.getSecretsBlob(), envelopes, "the envelope is byte-identical");
    assert.deepEqual(unprovenKey.reads, [dataKeyAccount], "only the data key is read from the old service");
    assert.match(assertVaultLoggerSafe(unprovenLog.calls, [token]), /config vault data-key acquisition failed/);

    // (b) Gator's key is gone and the old service holds the key that opens every envelope.
    const provenKey = oldService(originalKey);
    const copyLog = recordingLogger();
    const copied = await VaultedConfigStore.create(inner, keychain, copyLog.logger, provenKey.reader);
    assert.equal(copied.secureStorageAvailable, true);
    assert.equal(copied.getConfig().cloudflareDdnsApiToken, token);
    assert.equal(await keychain.get(dataKeyAccount), originalKey, "the proven key is copied into Gator's service");
    assert.deepEqual(inner.getSecretsBlob(), envelopes);
    assert.deepEqual(provenKey.reads, [dataKeyAccount]);
    assert.match(
        assertVaultLoggerSafe(copyLog.calls, [token, originalKey]),
        /config vault data key copied into Gator Keychain namespace/
    );

    // (c) Gator's service holds a different valid key: the proven key replaces it.
    await keychain.set(dataKeyAccount, generateDataKey());
    const replacementKey = oldService(originalKey);
    const replaceLog = recordingLogger();
    const replaced = await VaultedConfigStore.create(inner, keychain, replaceLog.logger, replacementKey.reader);
    assert.equal(replaced.secureStorageAvailable, true);
    assert.equal(replaced.getConfig().cloudflareDdnsApiToken, token);
    assert.equal(await keychain.get(dataKeyAccount), originalKey, "the wrong Gator key is replaced");
    assert.deepEqual(inner.getSecretsBlob(), envelopes);
    assert.deepEqual(replacementKey.reads, [dataKeyAccount]);
    assert.match(
        assertVaultLoggerSafe(replaceLog.calls, [token, originalKey]),
        /config vault data key copied into Gator Keychain namespace/
    );

    // (d) Both keys are wrong: Gator's item stays exactly as it was.
    const wrongGatorKey = generateDataKey();
    await keychain.set(dataKeyAccount, wrongGatorKey);
    const wrongOldKey = oldService(generateDataKey());
    const bothWrongLog = recordingLogger();
    const bothWrong = await VaultedConfigStore.create(inner, keychain, bothWrongLog.logger, wrongOldKey.reader);
    assert.equal(bothWrong.secureStorageAvailable, false);
    assert.equal(bothWrong.getConfig().cloudflareDdnsApiToken, "");
    assert.equal(await keychain.get(dataKeyAccount), wrongGatorKey, "Gator's item is not overwritten");
    assert.deepEqual(inner.getSecretsBlob(), envelopes);
    assert.deepEqual(wrongOldKey.reads, [dataKeyAccount]);
    assert.match(assertVaultLoggerSafe(bothWrongLog.calls, [token]), /config vault data-key acquisition failed/);
});

test("a password save still succeeds when warming the verifier cache fails, with one warning", async t => {
    const { logger, calls } = recordingLogger();
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(), logger);
    t.mock.method(SharedPasswordAuthority.prototype, "prime", async () => {
        throw hostileError("EIO");
    });
    calls.length = 0;

    await store.setConfig({ password: "PRIMING_FAILURE_PASSWORD_CANARY" });
    await settlePasswordMaintenance(store);

    assert.deepEqual(
        calls.filter(call => call.level === "warn").map(call => call.message),
        ["shared password verifier cache priming deferred; code=EIO"]
    );
    await assertSharedPasswordProtected(store, inner, "PRIMING_FAILURE_PASSWORD_CANARY");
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

    await t.test("a migration encryption failure retains plaintext and attempts no Keychain cleanup", async () => {
        const cleanupFailure = hostileError("EPERM", "migration-cleanup-family-canary");
        class ThrowingCleanupStore extends InMemorySecretStore {
            deleteAttempts = 0;

            override async delete(account: string): Promise<void> {
                this.deleteAttempts += 1;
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
        const secrets = new ThrowingCleanupStore();
        const store = await VaultedConfigStore.create(inner, secrets, logger);

        assert.equal(
            (store.getConfig().notifications.fcm.serviceAccount as typeof serviceAccount).private_key,
            PRIVATE_LOG_CANARIES[0],
            "failed migration must preserve its plaintext source"
        );
        // The credential never had a Keychain item of its own, so there is nothing to clean up.
        assert.equal(secrets.deleteAttempts, 0, "no Keychain delete is attempted");
        const lines = assertVaultLoggerSafe(calls, ["migration-cleanup-family-canary"]);
        assert.match(lines, /config vault migration encryption failed; kind=fcm_service_account; details=omitted/);
        assert.doesNotMatch(lines, /cleanup failed/);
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
