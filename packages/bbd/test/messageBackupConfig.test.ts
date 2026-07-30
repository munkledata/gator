import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, parseConfig, parseConfigSafe } from "../src/config/configSchema";
import { sanitizeConfig } from "../src/config/sanitize";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { unwrap } from "../src/data/config-db/secretEnvelope";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

/** Decrypt what is actually persisted for a secret (see vaultedConfigStore.test.ts for the model). */
async function storedSecret(inner: InMemoryConfigStore, secrets: InMemorySecretStore, key: string): Promise<string | null> {
    const envelope = inner.getSecretsBlob()[key];
    if (envelope === undefined) return null;
    const dataKey = await secrets.get("__bbd_secrets_data_key__");
    return dataKey ? unwrap(envelope, dataKey) : null;
}

test("message backup config defaults: disabled, folder destination, daily, keep 7", () => {
    assert.equal(DEFAULT_CONFIG.messageBackupEnabled, false);
    assert.equal(DEFAULT_CONFIG.messageBackupDestinationType, "folder");
    assert.equal(DEFAULT_CONFIG.messageBackupFolderPath, "");
    assert.equal(DEFAULT_CONFIG.messageBackupSmbUrl, "");
    assert.equal(DEFAULT_CONFIG.messageBackupSmbUsername, "");
    assert.equal(DEFAULT_CONFIG.messageBackupSmbPassword, "");
    assert.equal(DEFAULT_CONFIG.messageBackupInterval, "daily");
    assert.equal(DEFAULT_CONFIG.messageBackupRetainSnapshots, 7);
});

test("message backup config overrides round-trip and invalid values are rejected", () => {
    const c = parseConfig({
        messageBackupEnabled: true,
        messageBackupDestinationType: "smb",
        messageBackupSmbUrl: "smb://nas/backups",
        messageBackupSmbUsername: "gator",
        messageBackupInterval: "hourly",
        messageBackupRetainSnapshots: 3
    });
    assert.equal(c.messageBackupEnabled, true);
    assert.equal(c.messageBackupDestinationType, "smb");
    assert.equal(c.messageBackupSmbUrl, "smb://nas/backups");
    assert.equal(c.messageBackupInterval, "hourly");
    assert.equal(c.messageBackupRetainSnapshots, 3);

    assert.equal(parseConfigSafe({ messageBackupDestinationType: "ftp" }).success, false);
    assert.equal(parseConfigSafe({ messageBackupInterval: "monthly" }).success, false);
    assert.equal(parseConfigSafe({ messageBackupRetainSnapshots: 0 }).success, false);
});

test("sanitizeConfig strips the SMB password but keeps the other backup settings", () => {
    const config = parseConfig({
        messageBackupEnabled: true,
        messageBackupDestinationType: "smb",
        messageBackupSmbUrl: "smb://nas/backups",
        messageBackupSmbUsername: "gator",
        messageBackupSmbPassword: "hunter2",
        // Simulate the snake_case passthrough surface a legacy writer could leave behind.
        message_backup_smb_password: "hunter2"
    });

    const safe = sanitizeConfig(config) as Record<string, unknown>;
    assert.equal(safe.messageBackupSmbPassword, undefined);
    assert.equal(safe.message_backup_smb_password, undefined);
    assert.equal(safe.messageBackupSmbUrl, "smb://nas/backups");
    assert.equal(safe.messageBackupSmbUsername, "gator");
    assert.equal(safe.messageBackupEnabled, true);
});

test("the SMB password is encrypted, redacted on disk, and hydrates on restart", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({ messageBackupSmbPassword: "hunter2" });
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    // Hydrated in memory, stored as ciphertext, gone from the config blob.
    assert.equal(store.getConfig().messageBackupSmbPassword, "hunter2");
    assert.equal(await storedSecret(inner, secrets, "messageBackupSmbPassword"), "hunter2");
    assert.notEqual((inner.getConfig() as Record<string, unknown>).messageBackupSmbPassword, "hunter2");
    assert.ok(!JSON.stringify(inner.getSecretsBlob()).includes("hunter2"), "ciphertext only");

    // Restart re-hydrates from the envelope.
    const restarted = await VaultedConfigStore.create(inner, secrets, silent);
    assert.equal(restarted.getConfig().messageBackupSmbPassword, "hunter2");
});

test("setting the SMB password via setConfig encrypts it and keeps it off disk", async () => {
    const secrets = new InMemorySecretStore();
    const inner = new InMemoryConfigStore({});
    const store = await VaultedConfigStore.create(inner, secrets, silent);

    await store.setConfig({ messageBackupSmbPassword: "n3w-pass" } as never);

    assert.equal(store.getConfig().messageBackupSmbPassword, "n3w-pass");
    assert.equal(await storedSecret(inner, secrets, "messageBackupSmbPassword"), "n3w-pass");
    assert.notEqual((inner.getConfig() as Record<string, unknown>).messageBackupSmbPassword, "n3w-pass");
});
