import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GATOR_KEYCHAIN_DATA_KEY_ACCOUNT } from "@bluebubbles/admin-contract";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";
import { DeviceCredentialStore } from "../src/data/config-db/DeviceCredentialStore";
import { VaultedConfigStore, SecretStorageUnavailableError } from "../src/data/config-db/VaultedConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { generateDataKey } from "../src/data/config-db/secretEnvelope";
import { DrizzleScheduledMessageStore } from "../src/scheduled/DrizzleScheduledMessageStore";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { IdempotencyCache, IdempotencyOutcomeUnknownError } from "../src/messaging/IdempotencyCache";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("isolated-state-restore", { level: "fatal" });
const providerEpoch = `gpe1_${"A".repeat(43)}`;
const otherEpoch = `gpe1_${"B".repeat(42)}A`;
const files = ["config.db", "rcs-cache.db", "send-idempotency.db"] as const;

/** Only closed, disposable stores are copied; this is deliberately not a live backup command. */
function copyStoppedSnapshot(source: string, target: string): void {
    fs.mkdirSync(target, { mode: 0o700 });
    for (const file of files) {
        const sourceFile = path.join(source, file);
        const wal = `${sourceFile}-wal`;
        assert.ok(!fs.existsSync(wal) || fs.statSync(wal).size === 0, "checkpointed state has no pending WAL bytes");
        fs.copyFileSync(sourceFile, path.join(target, file));
        fs.chmodSync(path.join(target, file), 0o600);
    }
}

test("stopped application-state restore preserves credential revocation, provider ownership, uncertain sends and inert schedules", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-state-recovery-"));
    const source = path.join(directory, "source");
    fs.mkdirSync(source, { mode: 0o700 });
    const app = new TestApplicationDatabase(path.join(source, "config.db"));
    const sourceKeys = new InMemorySecretStore();
    const rcs = new RcsCacheStore(path.join(source, "rcs-cache.db"));
    const receipts = new IdempotencyCache<string>({
        persistence: new SqliteIdempotencyStore(path.join(source, "send-idempotency.db"))
    });
    const secretValue = "synthetic restore-only credential";
    let restoredDatabase: TestApplicationDatabase | undefined;
    let restoredRcs: RcsCacheStore | undefined;
    let restoredReceipts: IdempotencyCache<string> | undefined;
    try {
        const inner = new DrizzleConfigStore(app.connection);
        const config = await VaultedConfigStore.create(inner, sourceKeys, logger);
        await config.setConfig({ cloudflareDdnsApiToken: secretValue });
        const dataKey = await sourceKeys.get(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT);
        assert.ok(dataKey);
        const encrypted = inner.getSecretsBlob();
        assert.equal(inner.getConfig().cloudflareDdnsApiToken, "");
        assert.equal(JSON.stringify(encrypted).includes(secretValue), false);
        const devices = new DeviceCredentialStore(app.connection, () => 1_000);
        const installation = devices.serverInstallationId();
        const issued = devices.issue("Disposable restore phone", ["messages:read"]);
        devices.revoke(issued.credential.id);
        const schedules = new DrizzleScheduledMessageStore(app.connection, { now: () => 1_000 });
        const due = await schedules.create({
            chatGuid: "iMessage;-;synthetic",
            text: "never dispatch in a restore drill",
            method: "apple-script",
            scheduledFor: 2_000,
            schedule: { type: "once" }
        });
        rcs.clearForProviderEpoch("synthetic-phone", providerEpoch);
        rcs.upsertMessage({
            messageID: "123456",
            conversationID: "conversation",
            sender: "synthetic",
            senderIsMe: false,
            text: "disposable cache data",
            timestampMs: 1_000,
            type: "RCS",
            status: "received",
            statusRaw: "",
            isOld: false,
            attachments: []
        });
        await assert.rejects(
            receipts.run("uncertain-attempt", "same-request", async lease => {
                lease.retainRejection();
                throw new Error("synthetic lost acknowledgement");
            }),
            IdempotencyOutcomeUnknownError
        );
        app.owner.verify();
        receipts.close();
        rcs.close();
        app.close();
        const snapshot = path.join(directory, "snapshot");
        copyStoppedSnapshot(source, snapshot);
        const restored = path.join(directory, "restored");
        copyStoppedSnapshot(snapshot, restored);

        const restoredKeys = new InMemorySecretStore();
        await restoredKeys.set(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT, dataKey);
        restoredDatabase = new TestApplicationDatabase(path.join(restored, "config.db"));
        restoredDatabase.owner.verify();
        const restoredInner = new DrizzleConfigStore(restoredDatabase.connection);
        const restoredConfig = await VaultedConfigStore.create(restoredInner, restoredKeys, logger);
        assert.equal(restoredConfig.getConfig().cloudflareDdnsApiToken, secretValue);
        assert.deepEqual(restoredInner.getSecretsBlob(), encrypted);
        const restoredDevices = new DeviceCredentialStore(restoredDatabase.connection, () => 10_000);
        assert.equal(restoredDevices.serverInstallationId(), installation);
        assert.equal(restoredDevices.authenticate(issued.token), null, "restoring must not revive a revoked bearer");
        assert.equal(restoredDevices.list()[0]?.revokedAt, 1_000);
        restoredRcs = new RcsCacheStore(path.join(restored, "rcs-cache.db"));
        assert.equal(restoredRcs.providerEpochDisposition("synthetic-phone", providerEpoch), "current");
        assert.equal(restoredRcs.providerEpochDisposition("synthetic-phone", otherEpoch), "reset-required");
        assert.equal(restoredRcs.getMessage("123456")?.text, "disposable cache data");
        let repeatedSend = false;
        restoredReceipts = new IdempotencyCache<string>({
            persistence: new SqliteIdempotencyStore(path.join(restored, "send-idempotency.db"))
        });
        await assert.rejects(
            restoredReceipts.run("uncertain-attempt", "same-request", async () => {
                repeatedSend = true;
                return "unsafe replay";
            }),
            IdempotencyOutcomeUnknownError
        );
        assert.equal(repeatedSend, false);
        // Opening persistence owners never starts Scheduler, backend, sidecar, networking, or Messages.
        // A now-overdue row remains pending until a separately authorized runtime is started.
        const restoredSchedules = new DrizzleScheduledMessageStore(restoredDatabase.connection, { now: () => 10_000 });
        assert.deepEqual(await restoredSchedules.list(), [due]);
        assert.equal((await restoredSchedules.get(due.id))?.status, "pending");

        for (const mode of ["missing", "wrong"] as const) {
            const failedRestore = path.join(directory, mode);
            copyStoppedSnapshot(snapshot, failedRestore);
            const failedDatabase = new TestApplicationDatabase(path.join(failedRestore, "config.db"));
            try {
                const keys = new InMemorySecretStore();
                if (mode === "wrong") await keys.set(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT, generateDataKey());
                const keyBefore = await keys.get(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT);
                const failedInner = new DrizzleConfigStore(failedDatabase.connection);
                const deferredConfig = await VaultedConfigStore.create(failedInner, keys, logger);
                assert.equal(deferredConfig.getConfig().cloudflareDdnsApiToken, "");
                await assert.rejects(
                    deferredConfig.setConfig({ cloudflareDdnsApiToken: "replacement" }),
                    SecretStorageUnavailableError
                );
                assert.deepEqual(failedInner.getSecretsBlob(), encrypted, "unreadable ciphertext stays recoverable");
                assert.equal(
                    await keys.get(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT),
                    keyBefore,
                    "failed restore must not mint or replace the key"
                );
                await keys.set(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT, dataKey);
                const recovered = await VaultedConfigStore.create(failedInner, keys, logger);
                assert.equal(recovered.getConfig().cloudflareDdnsApiToken, secretValue);
            } finally {
                failedDatabase.close();
            }
        }
    } finally {
        restoredReceipts?.close();
        restoredRcs?.close();
        restoredDatabase?.close();
        receipts.close();
        rcs.close();
        app.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
