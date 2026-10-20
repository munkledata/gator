import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createECDH, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { FCM_PUSH_ENCRYPTION_TYPE_V3, FCM_PUSH_KEY_ROTATION_OVERLAP_MS } from "@bluebubbles/protocol";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { executeOperation } from "../src/api/execute";
import type { DeviceAuthPrincipal } from "../src/api/authPrincipal";
import { OperationRegistry } from "../src/api/registry";
import { DrizzleWebhookStore } from "../src/webhooks/DrizzleWebhookStore";
import { DrizzleScheduledMessageStore } from "../src/scheduled/DrizzleScheduledMessageStore";
import type { ScheduledMessageStore } from "../src/scheduled/ScheduledMessage";
import { DrizzleBackupStore } from "../src/backups/DrizzleBackupStore";
import { BACKUP_SLOT_LIMITS, BackupCapacityExceededError, BackupRevisionConflictError } from "../src/backups/Backup";
import { CONFIG_UNKNOWN_QUARANTINE_KEY, DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";
import { DeviceCredentialStore } from "../src/data/config-db/DeviceCredentialStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { SecretStorageUnavailableError, VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { unwrap, wrap } from "../src/data/config-db/secretEnvelope";
import { createConsoleLogger } from "../src/core/logger";
import { DEFAULT_CONFIG, migrateConfigPayload } from "../src/config/configSchema";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const silentLogger = createConsoleLogger("drizzle-store-test", { level: "fatal" });

async function assertProtectedPassword(store: VaultedConfigStore, inner: DrizzleConfigStore, password: string): Promise<void> {
    assert.equal(store.sharedPasswordConfigured(), true);
    assert.match(store.getConfig().password ?? "", /^__gator_shared_password_configured_v1__:/u);
    assert.notEqual(store.getConfig().password, password, "live config does not expose password plaintext");
    assert.equal(inner.getConfig().password, "", "durable config keeps the shared password redacted");
    assert.equal(inner.getSecretsBlob().password, undefined, "no recoverable password envelope remains");
    assert.notEqual(inner.getSharedPasswordVerifier(), null, "the one-way verifier is durable");
    assert.equal(await store.verifySharedPassword(password), "ok");
    assert.equal(await store.verifySharedPassword(`${password}-incorrect`), "unauthorized");
}

const webhookVaultKey = randomBytes(32).toString("base64");
const webhookVault = {
    seal: (plaintext: string): string => wrap(plaintext, webhookVaultKey),
    open: (envelope: string): string => unwrap(envelope, webhookVaultKey)
};

function scheduledUuid(sequence: number): string {
    return `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

function backupRevision(sequence: number): string {
    return sequence.toString(16).padStart(32, "0");
}

function assertBackupRevisionConflict(error: unknown): boolean {
    assert.ok(error instanceof BackupRevisionConflictError);
    assert.equal(error.status, 409);
    assert.equal(error.type, "backup_revision_conflict");
    assert.equal(error.message, "the backup slot changed; refresh before trying again");
    return true;
}

function assertBackupCapacityExceeded(error: unknown): boolean {
    assert.ok(error instanceof BackupCapacityExceededError);
    assert.equal(error.status, 413);
    assert.equal(error.type, "backup_capacity_exceeded");
    assert.equal(error.message, "backup capacity exceeded; delete a slot or use a shorter name or smaller backup");
    return true;
}

/** Exercise the only supported private-byte read path, then re-arm the test row for later edits. */
async function claimAttachmentDataForTest(
    store: Pick<ScheduledMessageStore, "claim" | "resetStuck">,
    id: string
): Promise<string | undefined> {
    const claim = await store.claim(id, Number.MAX_SAFE_INTEGER);
    if (claim) assert.equal(await store.resetStuck(), 1, "the test claim is returned to pending");
    return claim?.attachmentData;
}

// Every test gets one explicit ApplicationDatabase owner. Its stores share that connection, while
// dbPath remains available for legacy-schema seeding and deliberate raw-file assertions.
function withDb(fn: (dbPath: string, database: TestApplicationDatabase) => Promise<void> | void): () => Promise<void> {
    return async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-drizzle-"));
        const database = new TestApplicationDatabase(path.join(dir, "store.db"));
        try {
            await fn(database.dbPath, database);
        } finally {
            database.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
}

// ---------------------------------------------------------------------------
// DrizzleWebhookStore
// ---------------------------------------------------------------------------

test(
    "webhook create round-trips through list with a generated id + createdAt",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection);
        const before = Date.now();
        const created = await store.create({ url: "https://hook.example.com", events: ["new-message"] });
        const after = Date.now();

        assert.match(created.id, /[0-9a-f-]{36}/, "id is a generated uuid");
        assert.equal(created.url, "https://hook.example.com");
        assert.deepEqual(created.events, ["new-message"]);
        assert.ok(created.createdAt >= before && created.createdAt <= after, "createdAt is set to now");

        const [row] = await store.list();
        assert.deepEqual(row, created, "list returns exactly what create returned");
    })
);

test(
    "webhook data is visible through a new store instance on the shared database owner",
    withDb(async (dbPath, database) => {
        const first = new DrizzleWebhookStore(database.connection, webhookVault);
        const created = await first.create({
            url: "https://persist.example.com",
            events: ["typing-indicator"],
            secret: "sh"
        });

        const second = new DrizzleWebhookStore(database.connection, webhookVault);
        const listed = await second.list();
        assert.equal(listed.length, 1);
        assert.deepEqual(listed[0], created, "a brand-new store instance reads the persisted row");
    })
);

test(
    "webhook delete returns true for a known id and false for an unknown id",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection, webhookVault);
        const wh = await store.create({ url: "https://del.example.com", events: ["*"] });

        assert.equal(await store.delete("no-such-id"), false, "unknown id deletes nothing");
        assert.equal((await store.list()).length, 1, "unknown-id delete left the row untouched");

        assert.equal(await store.delete(wh.id), true, "known id reports a removal");
        assert.equal((await store.list()).length, 0);
        assert.equal(await store.delete(wh.id), false, "deleting the same id again reports false");
    })
);

test(
    "webhook events array (including '*') round-trips exactly through the serialized column",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection);
        const events = ["new-message", "updated-message", "typing-indicator", "*"];
        await store.create({ url: "https://ev.example.com", events });

        // A new store instance forces a fresh JSON.parse of the persisted `events` TEXT column.
        const reopened = new DrizzleWebhookStore(database.connection, webhookVault);
        const [row] = await reopened.list();
        assert.deepEqual(row!.events, events, "every event name (and '*') survives serialize/parse in order");
    })
);

test(
    "webhook with an empty events[] is normalized to ['*'] and persists that way",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection, webhookVault);
        const created = await store.create({ url: "https://empty.example.com", events: [] });
        assert.deepEqual(created.events, ["*"], "empty filter means 'all events'");

        const reopened = new DrizzleWebhookStore(database.connection);
        assert.deepEqual((await reopened.list())[0]!.events, ["*"]);
    })
);

test(
    "webhook secret is present when given and absent (not null) when omitted",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection, webhookVault);
        const withSecret = await store.create({ url: "https://s.example.com", events: ["*"], secret: "topsecret" });
        const noSecret = await store.create({ url: "https://n.example.com", events: ["*"] });

        assert.equal(withSecret.secret, "topsecret");
        assert.equal("secret" in noSecret, false, "an omitted secret is not a key on the object (not secret: null)");

        // Persisted form: stored as NULL, read back as an absent key.
        const reopened = new DrizzleWebhookStore(database.connection, webhookVault);
        const rows = await reopened.list();
        const s = rows.find(r => r.url === "https://s.example.com")!;
        const n = rows.find(r => r.url === "https://n.example.com")!;
        assert.equal(s.secret, "topsecret", "secret round-trips");
        assert.equal("secret" in n, false, "null secret column round-trips as an absent key");
    })
);

test(
    "webhook update patches in place: id + createdAt preserved, secret kept unless changed",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection, webhookVault);
        const created = await store.create({ url: "https://a.example.com", events: ["new-message"], secret: "sig-1" });

        // Patch url + events, leave secret untouched → id/createdAt/secret all preserved.
        const updated = await store.update(created.id, { url: "https://b.example.com", events: ["read"] });
        assert.equal(updated!.id, created.id, "id preserved (not a delete+recreate)");
        assert.equal(updated!.createdAt, created.createdAt, "createdAt preserved");
        assert.equal(updated!.url, "https://b.example.com");
        assert.deepEqual(updated!.events, ["read"]);
        assert.equal(updated!.secret, "sig-1", "an edit that omits secret keeps the existing one");

        // Durable across a new store instance on the shared owner.
        assert.equal((await new DrizzleWebhookStore(database.connection, webhookVault).list())[0]!.secret, "sig-1");

        // Explicit "" clears the secret; a new value sets it.
        assert.equal("secret" in (await store.update(created.id, { secret: "" }))!, false, "empty secret clears it");
        assert.equal((await store.update(created.id, { secret: "sig-2" }))!.secret, "sig-2");

        // Unknown id → null (no throw, no accidental create).
        assert.equal(await store.update("no-such-id", { url: "https://x" }), null);
    })
);

test(
    "webhook list has no ORDER BY: rows come back in insertion (rowid) order, not created_at order",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection);
        const a = await store.create({ url: "https://a.example.com", events: ["*"] });
        const b = await store.create({ url: "https://b.example.com", events: ["*"] });

        // Insert a third row LAST but with a created_at far in the past, straight into the
        // same file. Since list() does a bare SELECT (no ORDER BY), SQLite returns rows in
        // rowid order — so this "old" row must appear last, not first.
        const raw = new Database(dbPath);
        raw.prepare("INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)").run(
            "old-row-id",
            "https://old.example.com",
            JSON.stringify(["*"]),
            null,
            1 // created_at = 1ms after epoch, far older than a/b
        );
        raw.close();

        const reopened = new DrizzleWebhookStore(database.connection);
        const urls = (await reopened.list()).map(w => w.url);
        assert.deepEqual(
            urls,
            ["https://a.example.com", "https://b.example.com", "https://old.example.com"],
            "insertion order preserved; the older created_at does NOT sort to the front"
        );
        void a;
        void b;
    })
);

test(
    "webhook persistence isolates malformed envelopes without delivery authority",
    withDb(async (dbPath, database) => {
        const store = new DrizzleWebhookStore(database.connection);
        const raw = new Database(dbPath);
        const insert = raw.prepare("INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)");
        const exactLimitEvents = '["*"]' + " ".repeat(65_536 - '["*"]'.length);
        assert.equal(exactLimitEvents.length, 65_536);
        const persisted = [
            ["bad-json", "not-json"],
            ["bad-object", JSON.stringify({ event: "*" })],
            ["bad-number", JSON.stringify([7])],
            ["bad-mixed", JSON.stringify(["new-message", 7])],
            ["bad-empty-name", JSON.stringify([""])],
            ["bad-long-name", JSON.stringify(["x".repeat(129)])],
            ["bad-too-many", JSON.stringify(Array.from({ length: 65 }, (_, index) => `event-${index}`))],
            ["valid-ordinary", JSON.stringify(["new-message", "typing-indicator"])],
            ["valid-wildcard", JSON.stringify(["*"])],
            ["valid-empty", JSON.stringify([])]
        ] as const;
        for (const [id, events] of persisted) {
            insert.run(id, `https://${id}.example.com`, events, null, 1);
        }
        insert.run("../escape", "https://id.example.com", '["*"]', null, 1);
        insert.run("relative-url", "/not-absolute", '["*"]', null, 1);
        insert.run("blob-secret", "https://secret.example.com", '["*"]', Buffer.from("secret"), 1);
        insert.run("long-secret", "https://secret.example.com", '["*"]', "s".repeat(4_097), 1);
        insert.run("negative-time", "https://time.example.com", '["*"]', null, -1);
        insert.run("text-time", "https://time.example.com", '["*"]', null, "not-a-time");
        insert.run("valid-legacy-envelope", "http://127.0.0.1:8080/hook", "not-json", "", 0);
        insert.run("exact-event-limit", "https://exact.example.com", exactLimitEvents, null, 1);
        insert.run("over-event-limit", "https://over.example.com", exactLimitEvents + " ", null, 1);
        raw.close();

        const listed = new Map((await store.list()).map(webhook => [webhook.id, webhook]));
        for (const id of [
            "bad-json",
            "bad-object",
            "bad-number",
            "bad-mixed",
            "bad-empty-name",
            "bad-long-name",
            "bad-too-many"
        ]) {
            assert.deepEqual(listed.get(id)?.events, [], `${id} must grant no delivery authority`);
            assert.equal(listed.get(id)?.events.includes("*"), false, `${id} cannot become wildcard delivery`);
        }
        assert.deepEqual(listed.get("valid-ordinary")?.events, ["new-message", "typing-indicator"]);
        assert.deepEqual(listed.get("valid-wildcard")?.events, ["*"]);
        assert.deepEqual(listed.get("valid-empty")?.events, []);
        assert.deepEqual(listed.get("exact-event-limit")?.events, ["*"], "the exact limit remains compatible");
        assert.deepEqual(
            listed.get("over-event-limit")?.events,
            [],
            "limit-plus-one remains visible but gains no delivery authority"
        );
        assert.deepEqual(
            listed.get("valid-legacy-envelope"),
            {
                id: "valid-legacy-envelope",
                url: "http://127.0.0.1:8080/hook",
                events: [],
                createdAt: 0,
                lastUsedAt: null
            },
            "a valid legacy envelope stays visible and editable when only its event JSON is malformed"
        );
        for (const id of ["../escape", "relative-url", "blob-secret", "long-secret", "negative-time", "text-time"]) {
            assert.equal(listed.has(id), false, `${id} must gain no list or delivery authority`);
        }

        await assert.rejects(
            store.update("../escape", { url: "https://changed.example.com" }),
            error => error instanceof TypeError && error.message === "Webhook update input is invalid",
            "an invalid persisted identifier is rejected before it can address storage"
        );

        listed.get("valid-ordinary")!.events.push("local-mutation");
        assert.deepEqual(
            (await store.list()).find(webhook => webhook.id === "valid-ordinary")?.events,
            ["new-message", "typing-indicator"],
            "listed event arrays are detached from persistence"
        );

        const beforeRepair = new Database(dbPath);
        assert.equal(
            beforeRepair.prepare("SELECT events FROM webhooks WHERE id = ?").pluck().get("bad-json"),
            "not-json",
            "listing keeps the malformed row visible without silently mutating storage"
        );
        assert.equal(
            beforeRepair.prepare("SELECT url FROM webhooks WHERE id = ?").pluck().get("../escape"),
            "https://id.example.com",
            "a rejected update leaves the hidden row untouched"
        );
        assert.equal(
            beforeRepair.prepare("SELECT COUNT(*) FROM webhooks").pluck().get(),
            persisted.length + 9,
            "classification does not delete or quarantine malformed rows"
        );
        assert.equal(
            beforeRepair.prepare("SELECT length(events) FROM webhooks WHERE id = ?").pluck().get("over-event-limit"),
            65_537,
            "bounded reads do not rewrite oversized persistence"
        );
        beforeRepair.close();

        const repaired = await store.update("bad-json", { url: "https://repaired.example.com" });
        assert.deepEqual(repaired?.events, [], "an unrelated edit persists the safe no-delivery filter");
        const explicitWildcard = await store.update("bad-object", { events: [] });
        assert.deepEqual(explicitWildcard?.events, ["*"], "an explicit owner update keeps empty-input semantics");

        const afterRepair = new Database(dbPath);
        assert.equal(afterRepair.prepare("SELECT events FROM webhooks WHERE id = ?").pluck().get("bad-json"), "[]");
        assert.equal(
            afterRepair.prepare("SELECT events FROM webhooks WHERE id = ?").pluck().get("bad-object"),
            '["*"]'
        );
        afterRepair.close();
    })
);

// ---------------------------------------------------------------------------
// DrizzleScheduledMessageStore
// ---------------------------------------------------------------------------

test(
    "scheduled create round-trips through list/get with a generated id, createdAt, and pending status",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const before = Date.now();
        const created = await store.create({ chatGuid: "iMessage;-;+1555", text: "hi later", scheduledFor: 9_999 });
        const after = Date.now();

        assert.match(created.id, /[0-9a-f-]{36}/, "id is a generated uuid");
        assert.equal(created.chatGuid, "iMessage;-;+1555");
        assert.equal(created.text, "hi later");
        assert.equal(created.scheduledFor, 9_999);
        assert.equal(created.status, "pending", "new messages start pending");
        assert.ok(created.createdAt >= before && created.createdAt <= after, "createdAt is set to now");
        assert.equal("error" in created, false, "no error key on a fresh row");

        assert.deepEqual((await store.list())[0], created, "list returns what create returned");
        assert.deepEqual(await store.get(created.id), created, "get by id returns the same row");
        assert.equal(await store.get("nope"), undefined, "get of an unknown id is undefined");
    })
);

test(
    "scheduled messages are visible through a new store instance on the shared database owner",
    withDb(async (dbPath, database) => {
        const first = new DrizzleScheduledMessageStore(database.connection);
        const created = await first.create({ chatGuid: "c", text: "persist me", scheduledFor: 42 });

        const second = new DrizzleScheduledMessageStore(database.connection);
        assert.deepEqual(await second.get(created.id), created, "a new instance reads the persisted row");
    })
);

test(
    "scheduled attachment: name is stored + wired, base64 bytes persist server-side but stay off the row (#557)",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const b64 = Buffer.from("png-bytes").toString("base64");
        const created = await store.create({
            chatGuid: "c",
            text: "",
            scheduledFor: 5,
            method: "narrow-attachment",
            attachmentName: "photo.png",
            attachmentData: b64
        });
        assert.equal(created.attachmentName, "photo.png");
        assert.equal(
            (created as unknown as Record<string, unknown>).attachmentData,
            undefined,
            "bytes never on the domain object"
        );

        // Persist across a new store instance: the row exposes the name, and only a successful claim returns bytes.
        const reopened = new DrizzleScheduledMessageStore(database.connection);
        assert.equal((await reopened.get(created.id))!.attachmentName, "photo.png");
        assert.equal(((await reopened.list())[0] as unknown as Record<string, unknown>).attachmentData, undefined);
        assert.equal(await claimAttachmentDataForTest(reopened, created.id), b64, "the send claim captures the bytes");

        await assert.rejects(
            reopened.update(created.id, { attachmentData: null }),
            /must both be omitted, both be strings, or both be null/
        );
        assert.equal((await reopened.get(created.id))!.attachmentName, "photo.png");
        assert.equal(
            await claimAttachmentDataForTest(reopened, created.id),
            b64,
            "a malformed pair changes neither column"
        );

        // An update that doesn't touch the attachment leaves the stored bytes intact.
        await reopened.update(created.id, { text: "caption now" });
        assert.equal(
            await claimAttachmentDataForTest(reopened, created.id),
            b64,
            "untouched attachment survives an unrelated edit"
        );

        const replacement = Buffer.from("replacement-bytes").toString("base64");
        const replaced = await reopened.update(created.id, {
            attachmentName: "replacement.png",
            attachmentData: replacement
        });
        assert.equal(replaced!.attachmentName, "replacement.png");
        assert.equal(await claimAttachmentDataForTest(reopened, created.id), replacement);

        const removed = await reopened.update(created.id, {
            attachmentName: null,
            attachmentData: null
        });
        assert.equal(removed!.attachmentName, undefined, "the public row omits removed attachment metadata");
        assert.equal(
            await claimAttachmentDataForTest(reopened, created.id),
            undefined,
            "the private blob is deleted too"
        );
        const afterRemoval = new DrizzleScheduledMessageStore(database.connection);
        assert.equal((await afterRemoval.get(created.id))!.attachmentName, undefined);
        assert.equal(
            await claimAttachmentDataForTest(afterRemoval, created.id),
            undefined,
            "removal survives a new store instance"
        );
        const legacy = await store.create({
            chatGuid: "c",
            text: "old attachment",
            scheduledFor: 5,
            attachmentName: "old.png",
            attachmentData: b64
        });
        assert.equal(
            await claimAttachmentDataForTest(store, legacy.id),
            undefined,
            "a row without the explicit narrow method cannot expose legacy attachment bytes"
        );
    })
);

test(
    "scheduled delete returns true for a known id and false for an unknown id",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });

        assert.equal(await store.delete("missing"), false);
        assert.equal(await store.delete(m.id), true);
        assert.equal(await store.get(m.id), undefined, "the row is gone after delete");
    })
);

test(
    "markSent persists the supplied completion time without resampling the creation clock",
    withDb(async (dbPath, database) => {
        let now = 1_000;
        let clockReads = 0;
        const store = new DrizzleScheduledMessageStore(database.connection, {
            now: () => {
                clockReads += 1;
                return now;
            }
        });
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
        assert.equal(m.createdAt, 1_000);
        assert.equal(clockReads, 1, "creation samples the injected clock once");

        now = 2_000;
        await store.claim(m.id, 0);
        await store.markSent(m.id, 0, 2_000);

        const sent = (await store.get(m.id))!;
        assert.equal(sent.status, "sent");
        assert.equal(sent.createdAt, 1_000, "terminal persistence preserves the creation audit time");
        assert.equal(sent.sentAt, 2_000);
        assert.equal(clockReads, 1, "one-time terminal persistence reuses the Scheduler-supplied completion time");

        const reopened = new DrizzleScheduledMessageStore(database.connection, {
            now: () => {
                throw new Error("read-only reopen must not consult the scheduled-message clock");
            }
        });
        assert.deepEqual(await reopened.get(m.id), sent, "sent status and both audit times are durable");
    })
);

test(
    "markFailed sets status 'failed' AND stores the error string (round-trips)",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
        await store.claim(m.id, 0);
        await store.markFailed(m.id, 0, "transport boom");

        const got = (await store.get(m.id))!;
        assert.equal(got.status, "failed");
        assert.equal(got.error, "transport boom", "the error string is persisted on the row");
        assert.equal("sentAt" in got, false, "a failed first occurrence does not invent a success timestamp");

        const reopened = new DrizzleScheduledMessageStore(database.connection);
        assert.equal((await reopened.get(m.id))!.error, "transport boom", "error column is durable");
    })
);

test(
    "scheduled terminal transitions compare-and-set the exact claimed occurrence",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const sent = await store.create({ chatGuid: "c", text: "sent", scheduledFor: 1000 });
        const recurring = await store.create({ chatGuid: "c", text: "repeat", scheduledFor: 1000 });
        const failed = await store.create({ chatGuid: "c", text: "failed", scheduledFor: 1000 });
        await store.claim(sent.id, 1000);
        await store.claim(recurring.id, 1000);
        await store.claim(failed.id, 1000);

        assert.equal(await store.markSent(sent.id, 999, 2000), null);
        assert.equal(await store.reschedule(recurring.id, 999, 5000, 2000), null);
        assert.equal(await store.markFailed(failed.id, 999, "wrong occurrence"), null);
        assert.deepEqual(
            await Promise.all(
                [sent.id, recurring.id, failed.id].map(id => store.get(id).then(message => message!.status))
            ),
            ["sending", "sending", "sending"],
            "the WHERE predicate rejects a mismatched occurrence"
        );

        const sentResult = (await store.markSent(sent.id, 1000, 2000))!;
        const rearmedResult = (await store.reschedule(recurring.id, 1000, 5000, 2000))!;
        const failedResult = (await store.markFailed(failed.id, 1000, "delivery failed"))!;
        assert.deepEqual([sentResult.status, rearmedResult.status, failedResult.status], ["sent", "pending", "failed"]);
        assert.equal(rearmedResult.error, undefined);

        assert.equal(await store.markSent(sent.id, 1000, 3000), null, "a terminal row cannot be finalized twice");
        assert.equal(await store.markFailed(recurring.id, 1000, "stale failure"), null);
        assert.equal(await store.reschedule(failed.id, 1000, 9000, 3000), null);
        assert.equal((await store.get(sent.id))!.sentAt, 2000, "a stale write cannot replace the first sentAt");
        assert.equal((await store.get(recurring.id))!.scheduledFor, 5000);
        assert.equal((await store.get(failed.id))!.error, "delivery failed");

        const laterClaim = (await store.claim(recurring.id, 5000))!;
        assert.equal(await store.markSent(recurring.id, 1000, 3000), null);
        assert.equal(await store.reschedule(recurring.id, 1000, 9000, 3000), null);
        assert.equal(await store.markFailed(recurring.id, 1000, "stale previous-occurrence failure"), null);
        assert.deepEqual(
            await store.get(recurring.id),
            laterClaim.message,
            "old-occurrence terminal writes cannot alter an actively sending later occurrence"
        );
        const recurringFailure = (await store.markFailed(recurring.id, 5000, "later delivery failed"))!;
        assert.equal(recurringFailure.sentAt, 2000, "a recurring failure preserves the previous success audit time");
        void dbPath;
    })
);

test(
    "releaseClaim returns only the exact claimed occurrence to pending",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const waiting = await store.create({ chatGuid: "c", text: "wait for uploads", scheduledFor: 1000 });
        const finished = await store.create({ chatGuid: "c", text: "already sent", scheduledFor: 1000 });
        assert.equal(await store.releaseClaim(waiting.id, 1000), false, "a pending row is not a claim");
        await store.claim(waiting.id, 1000);
        await store.claim(finished.id, 1000);
        await store.markSent(finished.id, 1000, 2000);

        assert.equal(await store.releaseClaim(waiting.id, 999), false, "another occurrence is not this claim");
        assert.equal((await store.get(waiting.id))!.status, "sending");
        assert.equal(await store.releaseClaim(waiting.id, 1000), true);
        const released = (await store.get(waiting.id))!;
        assert.equal(released.status, "pending");
        assert.equal(released.scheduledFor, 1000);
        assert.equal("error" in released, false, "a released claim carries no error");

        assert.equal(await store.releaseClaim(waiting.id, 1000), false, "a second release finds no claim");
        assert.equal(await store.releaseClaim(finished.id, 1000), false, "a finished occurrence is never reopened");
        assert.equal((await store.get(finished.id))!.status, "sent");
        assert.equal(await store.releaseClaim(scheduledUuid(999), 1000), false, "a missing row is not a claim");
        assert.ok(await store.claim(waiting.id, 1000), "the released occurrence can be claimed again");
        void dbPath;
    })
);

test(
    "claim is a one-shot pending->sending compare-and-set (audit F11)",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });

        const claimed = await store.claim(m.id, 1000);
        assert.equal(claimed?.message.id, m.id, "first claim wins and returns the row");
        assert.equal(claimed?.message.status, "sending");
        assert.equal((await store.get(m.id))!.status, "sending");
        assert.equal(await store.claim(m.id, 1000), null, "second claim loses (row is no longer pending)");
        assert.equal(await store.claim("no-such-id", 1000), null, "claiming a missing id returns null");
    })
);

test(
    "claim returns the current due row and skips a due snapshot edited into the future",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const current = await store.create({ chatGuid: "c", text: "old", scheduledFor: 1000 });
        const moved = await store.create({ chatGuid: "c", text: "move", scheduledFor: 1000 });
        assert.equal((await store.due(1000)).length, 2, "both ids begin in the due snapshot");

        await store.update(current.id, { text: "edited before claim" });
        await store.update(moved.id, { scheduledFor: 2000 });

        const claimed = await store.claim(current.id, 1000);
        assert.equal(claimed?.message.text, "edited before claim", "claim reads the row after the edit");
        assert.equal(claimed?.message.status, "sending");
        assert.equal(await store.claim(moved.id, 1000), null, "the due cutoff is checked again atomically");
        assert.equal((await store.get(moved.id))!.status, "pending");
    })
);

test(
    "an edit racing a claim cannot restore the stale pending status",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const message = await store.create({ chatGuid: "c", text: "before edit", scheduledFor: 1000 });

        // Start the edit first without awaiting it. The old read/await/whole-row-write implementation
        // yielded after reading `pending`; claim() then set `sending`; the edit resumed and silently
        // wrote `pending` back. A column-only transactional edit linearizes before this claim.
        const edit = store.update(message.id, { text: "after edit" });
        const claim = store.claim(message.id, 1000);
        const [edited, claimed] = await Promise.all([edit, claim]);

        assert.equal(edited?.text, "after edit");
        assert.equal(claimed?.message.text, "after edit", "claim observes the completed edit");
        assert.equal((await store.get(message.id))!.status, "sending", "the edit cannot undo the claim");
        assert.equal(await store.claim(message.id, 1000), null, "the occurrence remains exclusively claimed");
    })
);

test(
    "Drizzle mutations reject an in-flight row without partially deleting the collection",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const sending = await store.create({ chatGuid: "c", text: "in flight", scheduledFor: 1000 });
        const pending = await store.create({ chatGuid: "c", text: "keep me", scheduledFor: 5000 });
        await store.claim(sending.id, 1000);
        const isConflict =
            (type: string) =>
            (error: unknown): boolean => {
                assert.equal((error as { status?: number }).status, 409);
                assert.equal((error as { type?: string }).type, type);
                return true;
            };

        await assert.rejects(
            store.update(sending.id, { text: "too late" }),
            isConflict("scheduled_message_not_editable")
        );
        await assert.rejects(store.delete(sending.id), isConflict("scheduled_message_in_flight"));
        await assert.rejects(store.deleteAll(), isConflict("scheduled_message_in_flight"));
        assert.deepEqual(
            (await store.list()).map(message => message.id),
            [sending.id, pending.id],
            "deleteAll leaves every row intact on conflict"
        );

        await store.markSent(sending.id, 1000, 2000);
        await store.claim(pending.id, 5000);
        await store.markFailed(pending.id, 5000, "delivery failed");
        await assert.rejects(
            store.update(sending.id, { scheduledFor: 9000 }),
            isConflict("scheduled_message_not_editable")
        );
        await assert.rejects(
            store.update(pending.id, { scheduledFor: 9000 }),
            isConflict("scheduled_message_not_editable")
        );
    })
);

test(
    "two store instances sharing the owner cannot both claim the same due row",
    withDb(async (dbPath, database) => {
        const first = new DrizzleScheduledMessageStore(database.connection);
        const message = await first.create({ chatGuid: "c", text: "once", scheduledFor: 1000 });
        const second = new DrizzleScheduledMessageStore(database.connection);

        const claims = await Promise.all([first.claim(message.id, 1000), second.claim(message.id, 1000)]);
        assert.equal(claims.filter(Boolean).length, 1);
        assert.equal(claims.find(Boolean)?.message.status, "sending");
    })
);

test(
    "due returns only pending rows whose scheduledFor <= now, and claim removes a row from the due set",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const due = await store.create({ chatGuid: "c", text: "due", scheduledFor: 1_000 });
        const future = await store.create({ chatGuid: "c", text: "future", scheduledFor: 100_000 });
        await store.create({ chatGuid: "c", text: "exactly-now", scheduledFor: 5_000 });

        const dueTexts = (await store.due(5_000)).map(m => m.text).sort();
        assert.deepEqual(
            dueTexts,
            ["due", "exactly-now"],
            "scheduledFor <= now is inclusive; the future one is excluded"
        );
        void future;

        // Once claimed (pending -> sending), a row drops out of due().
        await store.claim(due.id, 5_000);
        assert.deepEqual(
            (await store.due(5_000)).map(m => m.text),
            ["exactly-now"],
            "a claimed (sending) row is no longer due"
        );
    })
);

test(
    "resetStuck moves crash-orphaned 'sending' rows back to 'pending' and returns the count",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection, { now: () => 777 });
        const a = await store.create({
            chatGuid: "c",
            text: "a",
            scheduledFor: 0,
            schedule: { type: "recurring", interval: 1, intervalType: "daily" }
        });
        const b = await store.create({ chatGuid: "c", text: "b", scheduledFor: 0 });
        await store.create({ chatGuid: "c", text: "c", scheduledFor: 0 }); // stays pending
        await store.claim(a.id, 0);
        await store.reschedule(a.id, 0, 0, 500);
        await store.claim(a.id, 1000);
        await store.claim(b.id, 1000);

        // Simulate the startup recovery call through a new store instance.
        let recoveryClockReads = 0;
        const afterCrash = new DrizzleScheduledMessageStore(database.connection, {
            now: () => {
                recoveryClockReads += 1;
                return 999;
            }
        });
        assert.equal(await afterCrash.resetStuck(), 2, "both orphaned 'sending' rows are reset");
        const recoveredA = (await afterCrash.get(a.id))!;
        const recoveredB = (await afterCrash.get(b.id))!;
        assert.equal(recoveredA.status, "pending");
        assert.equal(recoveredA.createdAt, 777);
        assert.equal(recoveredA.sentAt, 500, "recovery preserves a prior recurring success timestamp");
        assert.equal(recoveredB.status, "pending");
        assert.equal(recoveredB.createdAt, 777);
        assert.equal("sentAt" in recoveredB, false, "a first-occurrence orphan remains unsent");
        assert.equal(recoveryClockReads, 0, "startup recovery does not consult or rewrite the audit clock");
        // A second call finds nothing to reset.
        assert.equal(await afterCrash.resetStuck(), 0);
        assert.equal(recoveryClockReads, 0);
    })
);

test(
    "scheduled list has no ORDER BY: rows come back in insertion (rowid) order, not created_at order",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        await store.create({ chatGuid: "c", text: "first", scheduledFor: 0 });
        await store.create({ chatGuid: "c", text: "second", scheduledFor: 0 });

        // Insert a third row last but with the oldest created_at, straight into the file.
        const raw = new Database(dbPath);
        raw.prepare(
            "INSERT INTO scheduled_messages (id, chat_guid, text, scheduled_for, status, created_at, error) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run(scheduledUuid(1), "c", "oldest-created", 0, "pending", 1, null);
        raw.close();

        const reopened = new DrizzleScheduledMessageStore(database.connection);
        assert.deepEqual(
            (await reopened.list()).map(m => m.text),
            ["first", "second", "oldest-created"],
            "insertion order preserved; the older created_at does NOT sort to the front"
        );
    })
);

test(
    "scheduled recurrence + fidelity persist through the Drizzle store (JSON schedule column)",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const created = await store.create({
            chatGuid: "c",
            text: "weekly",
            scheduledFor: 1000,
            schedule: { type: "recurring", interval: 2, intervalType: "weekly" },
            subject: "Subj",
            effectId: "fx",
            selectedMessageGuid: "reply",
            partIndex: 3
        });

        // Reopen to force a real read of the persisted columns (schedule via JSON.parse).
        const reopened = new DrizzleScheduledMessageStore(database.connection);
        const got = await reopened.get(created.id);
        assert.deepEqual(got!.schedule, { type: "recurring", interval: 2, intervalType: "weekly" });
        assert.equal(got!.subject, "Subj");
        assert.equal(got!.effectId, "fx");
        assert.equal(got!.selectedMessageGuid, "reply");
        assert.equal(got!.partIndex, 3);
    })
);

test(
    "scheduled update + reschedule patch in place and persist",
    withDb(async (dbPath, database) => {
        let clockReads = 0;
        const store = new DrizzleScheduledMessageStore(database.connection, {
            now: () => {
                clockReads += 1;
                return 3_000;
            }
        });
        const created = await store.create({ chatGuid: "c", text: "old", scheduledFor: 1000 });
        assert.equal(created.createdAt, 3_000);
        assert.equal(clockReads, 1);

        const updated = await store.update(created.id, {
            text: "new",
            schedule: { type: "recurring", interval: 1, intervalType: "daily" }
        });
        assert.equal(updated!.id, created.id, "id preserved");
        assert.equal(updated!.createdAt, created.createdAt, "createdAt is preserved");
        assert.equal(updated!.text, "new");
        assert.deepEqual(updated!.schedule, { type: "recurring", interval: 1, intervalType: "daily" });
        assert.equal(clockReads, 1, "an edit does not refresh the creation audit time");

        await store.claim(created.id, 1000);
        const rearmed = await store.reschedule(created.id, 1000, 5000, 4000);
        assert.equal(rearmed!.status, "pending");
        assert.equal(rearmed!.scheduledFor, 5000);
        assert.equal(rearmed!.createdAt, created.createdAt, "recurrence preserves the creation audit time");
        assert.equal(rearmed!.sentAt, 4000);
        assert.equal(clockReads, 1, "recurrence persists the Scheduler-supplied sentAt without reading store time");

        // Durable across a new store instance.
        const got = await new DrizzleScheduledMessageStore(database.connection).get(created.id);
        assert.equal(got!.scheduledFor, 5000);
        assert.equal(got!.createdAt, created.createdAt);
        assert.equal(got!.sentAt, 4000);
        assert.equal(await store.update("no-such-id", { text: "x" }), null);
    })
);

test(
    "scheduled final-state assertion rolls back every edited field and private attachment bytes",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const created = await store.create({
            chatGuid: "before-chat",
            text: "before text",
            scheduledFor: 1000,
            schedule: { type: "once" },
            subject: "before subject",
            method: "narrow-attachment",
            effectId: "before effect",
            selectedMessageGuid: "before reply",
            partIndex: 1,
            attachmentName: "before.png",
            attachmentData: "YmVmb3Jl"
        });
        const patch = {
            chatGuid: "after-chat",
            text: "after text",
            scheduledFor: 2000,
            schedule: { type: "recurring" as const, interval: 2, intervalType: "daily" as const },
            subject: "after subject",
            method: "narrow-attachment" as const,
            effectId: "after effect",
            selectedMessageGuid: "after reply",
            partIndex: 2,
            attachmentName: "after.png",
            attachmentData: "YWZ0ZXI="
        };
        const assertionError = new Error("final-state assertion rejected the update");

        await assert.rejects(
            store.update(created.id, patch, () => {
                throw assertionError;
            }),
            error => error === assertionError
        );

        assert.deepEqual(
            await store.get(created.id),
            created,
            "the rejected transaction restores every edited row field"
        );
        assert.equal(
            await claimAttachmentDataForTest(store, created.id),
            "YmVmb3Jl",
            "the rejected transaction restores the original private bytes"
        );

        const updated = await store.update(created.id, patch, final => {
            assert.equal(final.text, "after text");
            assert.equal(final.attachmentName, "after.png");
        });
        assert.deepEqual(updated, {
            ...created,
            chatGuid: "after-chat",
            text: "after text",
            scheduledFor: 2000,
            schedule: { type: "recurring", interval: 2, intervalType: "daily" },
            subject: "after subject",
            method: "narrow-attachment",
            effectId: "after effect",
            selectedMessageGuid: "after reply",
            partIndex: 2,
            attachmentName: "after.png"
        });
        assert.equal(
            await claimAttachmentDataForTest(store, created.id),
            "YWZ0ZXI=",
            "a later valid update commits its private bytes"
        );
        void dbPath;
    })
);

test(
    "reschedule cannot overwrite a content edit started after recurrence re-arming",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const created = await store.create({ chatGuid: "c", text: "before edit", scheduledFor: 1000 });
        await store.claim(created.id, 1000);

        // The previous get/await/whole-row-write implementation yielded after reading the old text;
        // this edit then completed, and reschedule wrote that old text back over it.
        const rearming = store.reschedule(created.id, 1000, 5000, 4000);
        const editing = store.update(created.id, { text: "after edit" });
        await Promise.all([rearming, editing]);

        const current = (await store.get(created.id))!;
        assert.equal(current.text, "after edit");
        assert.equal(current.scheduledFor, 5000);
        assert.equal(current.sentAt, 4000);
        assert.equal(current.status, "pending");
    })
);

test(
    "scheduled database ownership migrates an OLD schema while preserving audit timestamps",
    withDb(async (dbPath, database) => {
        // Simulate a DB created before recurrence/fidelity existed: only the original columns.
        const raw = new Database(dbPath);
        raw.exec(
            `CREATE TABLE scheduled_messages (
                 id TEXT PRIMARY KEY, chat_guid TEXT NOT NULL, text TEXT NOT NULL,
                 scheduled_for INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, error TEXT
             );`
        );
        const legacyId = scheduledUuid(2);
        raw.prepare("INSERT INTO scheduled_messages VALUES (?,?,?,?,?,?,?)").run(
            legacyId,
            "c",
            "legacy",
            1000,
            "pending",
            1,
            null
        );
        raw.close();

        // Resolving the ApplicationDatabase connection for the Drizzle store must ALTER in the new
        // columns without dropping the legacy row, and then support recurrence on it.
        const store = new DrizzleScheduledMessageStore(database.connection);
        const legacy = await store.get(legacyId);
        assert.equal(legacy!.text, "legacy", "legacy row survived the migration");
        assert.equal(legacy!.createdAt, 1, "migration preserves the legacy creation audit time");
        assert.equal("sentAt" in legacy!, false, "migration leaves the new nullable success time absent");
        assert.equal(legacy!.schedule, undefined);
        const updated = await store.update(legacyId, {
            schedule: { type: "recurring", interval: 1, intervalType: "monthly" }
        });
        assert.deepEqual(updated!.schedule, { type: "recurring", interval: 1, intervalType: "monthly" });
    })
);

test(
    "scheduled persistence admits only the frozen public schedule shape",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const raw = new Database(dbPath);
        const insert = raw.prepare(
            "INSERT INTO scheduled_messages (id, chat_guid, text, scheduled_for, status, created_at, error, schedule) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        );
        const schedules = new Map<string, string>([
            ["valid-once", JSON.stringify({ type: "once", interval: 2, intervalType: "daily" })],
            ["valid-recurring", JSON.stringify({ type: "recurring", interval: 3, intervalType: "weekly" })],
            ["legacy-recurring", JSON.stringify({ type: "recurring" })],
            ["bad-json", "not-json"],
            ["null", "null"],
            ["array", "[]"],
            ["scalar", '"once"'],
            ["bogus-type", JSON.stringify({ type: "bogus" })],
            ["zero-interval", JSON.stringify({ type: "recurring", interval: 0, intervalType: "daily" })],
            ["fractional-interval", JSON.stringify({ type: "recurring", interval: 1.5, intervalType: "daily" })],
            ["wrong-interval-type", JSON.stringify({ type: "recurring", interval: 1, intervalType: "minutes" })],
            ["additive", JSON.stringify({ type: "once", privateState: true })]
        ]);
        try {
            let createdAt = 1;
            let sequence = 100;
            for (const [label, schedule] of schedules) {
                insert.run(scheduledUuid(sequence++), "c", label, 0, "pending", createdAt++, null, schedule);
            }
        } finally {
            raw.close();
        }

        const listed = new Map((await store.list()).map(message => [message.text, message]));
        assert.deepEqual(listed.get("valid-once")!.schedule, { type: "once", interval: 2, intervalType: "daily" });
        assert.deepEqual(listed.get("valid-recurring")!.schedule, {
            type: "recurring",
            interval: 3,
            intervalType: "weekly"
        });
        assert.deepEqual(listed.get("legacy-recurring")!.schedule, { type: "recurring" });
        for (const id of [
            "bad-json",
            "null",
            "array",
            "scalar",
            "bogus-type",
            "zero-interval",
            "fractional-interval",
            "wrong-interval-type",
            "additive"
        ]) {
            assert.equal(listed.get(id)!.schedule, undefined, `${id} has no recurrence authority`);
        }

        const edited = await store.update(listed.get("additive")!.id, { text: "still editable" });
        assert.equal(edited!.text, "still editable", "a row with a rejected schedule remains editable");
        assert.equal(edited!.schedule, undefined);

        listed.get("valid-recurring")!.schedule!.interval = 99;
        assert.equal(
            (await store.get(listed.get("valid-recurring")!.id))!.schedule!.interval,
            3,
            "read results are detached from storage"
        );
    })
);

test(
    "scheduled persistence bounds schedule JSON before recurrence admission",
    withDb(async (dbPath, database) => {
        const store = new DrizzleScheduledMessageStore(database.connection);
        const limit = 4_096;
        const validJson = JSON.stringify({ type: "recurring", interval: 2, intervalType: "daily" });
        const atLimit = validJson.padEnd(limit, " ");
        const overLimit = `${atLimit} `;
        assert.equal(atLimit.length, limit);
        assert.equal(overLimit.length, limit + 1);

        const raw = new Database(dbPath);
        try {
            const insert = raw.prepare(
                "INSERT INTO scheduled_messages (id, chat_guid, text, scheduled_for, status, created_at, error, schedule) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            );
            insert.run(scheduledUuid(200), "c", "at limit", 0, "pending", 1, null, atLimit);
            insert.run(scheduledUuid(201), "c", "over limit", 0, "pending", 2, null, overLimit);
        } finally {
            raw.close();
        }

        assert.deepEqual((await store.get(scheduledUuid(200)))!.schedule, {
            type: "recurring",
            interval: 2,
            intervalType: "daily"
        });
        assert.equal(
            (await store.get(scheduledUuid(201)))!.schedule,
            undefined,
            "an oversized persisted value has no recurrence authority"
        );
        const edited = await store.update(scheduledUuid(201), { text: "still editable" });
        assert.equal(edited!.text, "still editable");
        assert.equal(edited!.schedule, undefined);
    })
);

test(
    "an unreadable scheduled row is skipped and left unchanged while readable rows keep working",
    withDb(async (dbPath, database) => {
        const reportedCounts: number[] = [];
        const store = new DrizzleScheduledMessageStore(database.connection, {
            onUnreadableRows: count => reportedCounts.push(count)
        });
        const valid = await store.create({ chatGuid: "c", text: "valid", scheduledFor: 0 });
        const unreadable = await store.create({ chatGuid: "c", text: "saved by an older version", scheduledFor: 0 });
        // Older versions accepted any method string; this build no longer knows this one.
        database.connection.sqlite
            .prepare("UPDATE scheduled_messages SET method = ? WHERE id = ?")
            .run("legacy-method", unreadable.id);

        assert.deepEqual(
            (await store.due(1_000)).map(message => message.id),
            [valid.id]
        );
        assert.deepEqual(reportedCounts, [1], "due() reports how many due rows it skipped");
        assert.deepEqual(
            (await store.list()).map(message => message.id),
            [valid.id]
        );
        assert.equal(await store.get(unreadable.id), undefined, "an unreadable row reads like a missing one");
        assert.deepEqual(
            database.connection.sqlite
                .prepare("SELECT status, method FROM scheduled_messages WHERE id = ?")
                .get(unreadable.id),
            { status: "pending", method: "legacy-method" },
            "nothing is written to a row Gator cannot read"
        );
    })
);

// ---------------------------------------------------------------------------
// DrizzleBackupStore
// ---------------------------------------------------------------------------

test(
    "backup upsert reports created then updated; get/list persists across a new store instance",
    withDb(async (dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);

        const first = await store.upsert("theme", "Dark", JSON.stringify({ bg: "#000" }));
        assert.equal(first.created, true, "brand-new name -> created");
        const second = await store.upsert("theme", "Dark", JSON.stringify({ bg: "#111" }));
        assert.equal(second.created, false, "same name again -> updated (overwrite)");
        assert.equal(second.backup.createdAt, first.backup.createdAt, "createdAt is preserved across an overwrite");
        assert.match(first.backup.revision, /^[0-9a-f]{32}$/);
        assert.match(second.backup.revision, /^[0-9a-f]{32}$/);
        assert.notEqual(second.backup.revision, first.backup.revision, "every committed save gets a new revision");

        // Scoped by kind: a settings backup with the same name is independent.
        await store.upsert("settings", "Dark", "settings-blob");
        assert.equal((await store.list("theme")).length, 1);
        assert.equal((await store.list("settings")).length, 1);
        assert.equal((await store.get("theme", "Dark"))!.data, JSON.stringify({ bg: "#111" }));

        // Persists across a fresh store on the same file.
        const reopened = new DrizzleBackupStore(database.connection);
        assert.equal((await reopened.get("theme", "Dark"))!.data, JSON.stringify({ bg: "#111" }));

        assert.equal(await reopened.delete("theme", "Dark"), true);
        assert.equal(await reopened.delete("theme", "Dark"), false, "second delete is a no-op");
        assert.equal((await reopened.list("theme")).length, 0);
        assert.equal((await reopened.list("settings")).length, 1, "deleting a theme left settings untouched");
    })
);

test(
    "backup revision fences admit one writer and reject stale update/delete without mutation",
    withDb(async (dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        const created = await store.upsert("theme", "Fenced", "initial", { expectedRevision: null });

        await assert.rejects(
            store.upsert("theme", "Fenced", "duplicate-create", { expectedRevision: null }),
            assertBackupRevisionConflict
        );
        assert.deepEqual(await store.get("theme", "Fenced"), created.backup);

        const competing = await Promise.allSettled([
            store.upsert("theme", "Fenced", "first-writer", {
                expectedRevision: created.backup.revision
            }),
            store.upsert("theme", "Fenced", "second-writer", {
                expectedRevision: created.backup.revision
            })
        ]);
        const accepted = competing.filter(result => result.status === "fulfilled");
        const rejected = competing.filter(result => result.status === "rejected");
        assert.equal(accepted.length, 1, "only one writer can consume a revision");
        assert.equal(rejected.length, 1, "the stale writer receives a conflict");
        const winner = accepted[0];
        if (winner?.status !== "fulfilled") assert.fail("the revision race had no winner");
        const conflict = rejected[0];
        if (conflict?.status !== "rejected") assert.fail("the revision race had no conflict");
        assertBackupRevisionConflict(conflict.reason);
        assert.notEqual(winner.value.backup.revision, created.backup.revision);
        assert.deepEqual(await store.get("theme", "Fenced"), winner.value.backup);

        await assert.rejects(
            store.delete("theme", "Fenced", { expectedRevision: created.backup.revision }),
            assertBackupRevisionConflict
        );
        assert.deepEqual(await store.get("theme", "Fenced"), winner.value.backup);
        assert.equal(await store.delete("theme", "Fenced", { expectedRevision: winner.value.backup.revision }), true);

        const recreated = await store.upsert("theme", "Fenced", "recreated", { expectedRevision: null });
        assert.notEqual(recreated.backup.revision, winner.value.backup.revision, "physical recreation avoids ABA");
        await assert.rejects(
            store.delete("theme", "Fenced", { expectedRevision: winner.value.backup.revision }),
            assertBackupRevisionConflict
        );
        assert.deepEqual(await store.get("theme", "Fenced"), recreated.backup);

        await assert.rejects(
            store.upsert("theme", "Missing", "must-not-create", {
                expectedRevision: backupRevision(999)
            }),
            assertBackupRevisionConflict
        );
        assert.equal(await store.get("theme", "Missing"), null);
    })
);

test(
    "backup capacity uses UTF-8 byte limits and rejects legacy aggregate growth without mutation",
    withDb(async (_dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        const exactName = "界".repeat(BACKUP_SLOT_LIMITS.newNameCharacters);
        const named = await store.upsert("settings", exactName, "named", { expectedRevision: null });
        assert.equal(named.backup.name.length, BACKUP_SLOT_LIMITS.newNameCharacters);
        assert.equal(await store.delete("settings", exactName, { expectedRevision: named.backup.revision }), true);
        await assert.rejects(
            store.upsert("settings", `${exactName}界`, "too-long", { expectedRevision: null }),
            assertBackupCapacityExceeded
        );

        const exactData = "é".repeat(BACKUP_SLOT_LIMITS.dataBytes / Buffer.byteLength("é"));
        assert.equal(Buffer.byteLength(exactData), BACKUP_SLOT_LIMITS.dataBytes);
        const exact = await store.upsert("settings", "Exact bytes", exactData, { expectedRevision: null });
        const plusOne = `${exactData}x`;
        assert.equal(Buffer.byteLength(plusOne), BACKUP_SLOT_LIMITS.dataBytes + 1);
        await assert.rejects(
            store.upsert("settings", exact.backup.name, plusOne, {
                expectedRevision: exact.backup.revision
            }),
            assertBackupCapacityExceeded
        );
        assert.deepEqual(await store.get("settings", exact.backup.name), exact.backup);
        assert.equal(
            await store.delete("settings", exact.backup.name, { expectedRevision: exact.backup.revision }),
            true
        );
        assert.equal(
            (await store.upsert("settings", "After byte delete", "small", { expectedRevision: null })).created,
            true,
            "deleting the exact-limit row restores byte capacity"
        );

        const fullSlot = "x".repeat(BACKUP_SLOT_LIMITS.dataBytes);
        for (let index = 0; index < BACKUP_SLOT_LIMITS.slotsPerKind; index += 1) {
            await store.upsert("theme", `Aggregate ${index}`, fullSlot, { expectedRevision: null });
        }
        const exactAggregate = database.connection.sqlite
            .prepare(
                "SELECT COUNT(*) AS count, SUM(length(CAST(data AS BLOB))) AS bytes " +
                    "FROM backups WHERE kind = 'theme'"
            )
            .get() as { count: number; bytes: number };
        assert.deepEqual(exactAggregate, {
            count: BACKUP_SLOT_LIMITS.slotsPerKind,
            bytes: BACKUP_SLOT_LIMITS.aggregateDataBytesPerKind
        });
        assert.equal((await store.list("theme")).length, BACKUP_SLOT_LIMITS.slotsPerKind);

        database.connection.sqlite
            .prepare("UPDATE backups SET data = data || 'x' WHERE kind = 'theme' AND name = 'Aggregate 0'")
            .run();
        const overAggregate = database.connection.sqlite
            .prepare("SELECT SUM(length(CAST(data AS BLOB))) AS bytes FROM backups WHERE kind = 'theme'")
            .get() as { bytes: number };
        assert.equal(overAggregate.bytes, BACKUP_SLOT_LIMITS.aggregateDataBytesPerKind + 1);
        await assert.rejects(store.list("theme"), assertBackupCapacityExceeded);
        const durableAggregate = database.connection.sqlite
            .prepare("SELECT SUM(length(CAST(data AS BLOB))) AS bytes FROM backups WHERE kind = 'theme'")
            .get() as { bytes: number };
        assert.equal(
            durableAggregate.bytes,
            BACKUP_SLOT_LIMITS.aggregateDataBytesPerKind + 1,
            "rejection rewrites nothing"
        );
    })
);

test(
    "backup overwrite can shrink one grandfathered oversized row only when the result is fully bounded",
    withDb(async (_dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        const oversized = "x".repeat(BACKUP_SLOT_LIMITS.dataBytes + 1);
        const insert = database.connection.sqlite.prepare(
            "INSERT INTO backups (kind, name, data, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)"
        );
        insert.run("settings", "Repair target", oversized, 1, 2, backupRevision(1));
        insert.run("settings", "Oversized sibling", oversized, 1, 2, backupRevision(2));

        await assert.rejects(store.list("settings"), assertBackupCapacityExceeded);
        await assert.rejects(
            store.upsert("settings", "Repair target", "small", { expectedRevision: backupRevision(99) }),
            assertBackupRevisionConflict
        );
        await assert.rejects(
            store.upsert("settings", "Repair target", "small", { expectedRevision: backupRevision(1) }),
            assertBackupCapacityExceeded
        );
        const unchanged = database.connection.sqlite
            .prepare("SELECT length(CAST(data AS BLOB)) AS bytes, revision FROM backups WHERE name = ?")
            .get("Repair target") as { bytes: number; revision: string };
        assert.deepEqual(unchanged, {
            bytes: BACKUP_SLOT_LIMITS.dataBytes + 1,
            revision: backupRevision(1)
        });

        assert.equal(
            await store.delete("settings", "Oversized sibling", { expectedRevision: backupRevision(2) }),
            true
        );
        const repaired = await store.upsert("settings", "Repair target", "small", {
            expectedRevision: backupRevision(1)
        });
        assert.equal(repaired.created, false);
        assert.equal(repaired.backup.data, "small");
        assert.notEqual(repaired.backup.revision, backupRevision(1));
        assert.deepEqual(await store.list("settings"), [repaired.backup]);
    })
);

test(
    "backup overwrite cannot hide a grandfathered count overage",
    withDb(async (_dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        const insert = database.connection.sqlite.prepare(
            "INSERT INTO backups (kind, name, data, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)"
        );
        for (let index = 0; index <= BACKUP_SLOT_LIMITS.slotsPerKind; index += 1) {
            insert.run("theme", `Legacy count ${index}`, "small", 1, 2, backupRevision(index + 1));
        }

        await assert.rejects(store.list("theme"), assertBackupCapacityExceeded);
        await assert.rejects(
            store.upsert("theme", "Legacy count 0", "replacement", { expectedRevision: backupRevision(1) }),
            assertBackupCapacityExceeded
        );
        assert.equal(
            await store.delete("theme", `Legacy count ${BACKUP_SLOT_LIMITS.slotsPerKind}`, {
                expectedRevision: backupRevision(BACKUP_SLOT_LIMITS.slotsPerKind + 1)
            }),
            true
        );
        const replaced = await store.upsert("theme", "Legacy count 0", "replacement", {
            expectedRevision: backupRevision(1)
        });
        assert.equal(replaced.created, false);
        assert.equal((await store.list("theme")).length, BACKUP_SLOT_LIMITS.slotsPerKind);
    })
);

test(
    "backup name limit applies to new slots while bounded legacy names remain manageable",
    withDb(async (_dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        const legacyName = "L".repeat(BACKUP_SLOT_LIMITS.newNameCharacters + 1);
        database.connection.sqlite
            .prepare(
                "INSERT INTO backups (kind, name, data, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)"
            )
            .run("settings", legacyName, "old", 1, 2, backupRevision(1));

        assert.equal((await store.list("settings"))[0]?.name, legacyName);
        const overwritten = await store.upsert("settings", legacyName, "new", {
            expectedRevision: backupRevision(1)
        });
        assert.equal(overwritten.created, false);
        assert.equal(overwritten.backup.name, legacyName);
        assert.equal(
            await store.delete("settings", legacyName, { expectedRevision: overwritten.backup.revision }),
            true
        );
        await assert.rejects(
            store.upsert("settings", legacyName, "new slot", { expectedRevision: null }),
            assertBackupCapacityExceeded
        );
    })
);

test(
    "backup count capacity serializes competing creates and delete restores one slot",
    withDb(async (_dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        for (let index = 0; index < BACKUP_SLOT_LIMITS.slotsPerKind - 1; index += 1) {
            await store.upsert("theme", `Seed ${index}`, "opaque", { expectedRevision: null });
        }

        const competing = await Promise.allSettled([
            store.upsert("theme", "Racer A", "opaque", { expectedRevision: null }),
            store.upsert("theme", "Racer B", "opaque", { expectedRevision: null })
        ]);
        const accepted = competing.filter(result => result.status === "fulfilled");
        const rejected = competing.filter(result => result.status === "rejected");
        assert.equal(accepted.length, 1, "only one distinct final-slot create commits");
        assert.equal(rejected.length, 1, "the competing create observes the committed count");
        const rejection = rejected[0];
        if (rejection?.status !== "rejected") assert.fail("the count race had no capacity rejection");
        assertBackupCapacityExceeded(rejection.reason);

        const full = await store.list("theme");
        assert.equal(full.length, BACKUP_SLOT_LIMITS.slotsPerKind);
        await assert.rejects(
            store.upsert("theme", "Missing stale target", "opaque", {
                expectedRevision: backupRevision(999)
            }),
            assertBackupRevisionConflict
        );
        await assert.rejects(
            store.upsert("theme", "Blocked create", "opaque", { expectedRevision: null }),
            assertBackupCapacityExceeded
        );

        const overwriteTarget = full[0];
        assert.ok(overwriteTarget);
        const overwritten = await store.upsert("theme", overwriteTarget.name, "replacement", {
            expectedRevision: overwriteTarget.revision
        });
        assert.equal(overwritten.created, false, "an in-place overwrite remains available at the count cap");
        assert.equal(
            (await store.upsert("settings", "Independent", "opaque", { expectedRevision: null })).created,
            true,
            "theme capacity does not consume settings capacity"
        );
        assert.equal(
            await store.delete("theme", overwritten.backup.name, {
                expectedRevision: overwritten.backup.revision
            }),
            true
        );
        assert.equal(
            (await store.upsert("theme", "Recovered", "opaque", { expectedRevision: null })).created,
            true,
            "deleting one full-kind slot permits exactly one replacement"
        );
        assert.equal((await store.list("theme")).length, BACKUP_SLOT_LIMITS.slotsPerKind);
    })
);

test(
    "backup list rejects legacy rows whose JSON escaping crosses the response ceiling",
    withDb(async (_dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        const legacyData = "\\".repeat(700 * 1024);
        assert.ok(Buffer.byteLength(legacyData) < BACKUP_SLOT_LIMITS.dataBytes);
        assert.ok(
            Buffer.byteLength(legacyData) * BACKUP_SLOT_LIMITS.slotsPerKind <
                BACKUP_SLOT_LIMITS.aggregateDataBytesPerKind
        );
        assert.ok(
            Buffer.byteLength(JSON.stringify(legacyData)) * BACKUP_SLOT_LIMITS.slotsPerKind >
                BACKUP_SLOT_LIMITS.listResponseBytes
        );

        const insert = database.connection.sqlite.prepare(
            "INSERT INTO backups (kind, name, data, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)"
        );
        for (let index = 0; index < BACKUP_SLOT_LIMITS.slotsPerKind; index += 1) {
            insert.run("settings", `Legacy ${index}`, legacyData, 1, 2, backupRevision(index + 1));
        }

        await assert.rejects(store.list("settings"), assertBackupCapacityExceeded);
        const durable = database.connection.sqlite
            .prepare("SELECT COUNT(*) AS count FROM backups WHERE kind = 'settings'")
            .get() as { count: number };
        assert.equal(durable.count, BACKUP_SLOT_LIMITS.slotsPerKind, "bounded list failure preserves legacy rows");
    })
);

test("concurrent legacy backup upserts remain atomic and timestamps advance in one millisecond", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-race-"));
    const database = new TestApplicationDatabase(path.join(dir, "store.db"));
    try {
        const store = new DrizzleBackupStore(database.connection);
        const now = 1_800_000_000_000;
        t.mock.method(Date, "now", () => now);

        const [first, second] = await Promise.all([
            store.upsert("theme", "Concurrent", "first-value"),
            store.upsert("theme", "Concurrent", "second-value")
        ]);

        assert.equal([first, second].filter(result => result.created).length, 1, "exactly one save creates the row");
        assert.equal(first.created, true, "the first committed save creates the row");
        assert.equal(second.created, false, "the second committed save updates the row");
        assert.equal(first.backup.updatedAt, now);
        assert.equal(second.backup.updatedAt, now + 1, "the live slot timestamp advances past the prior commit");
        assert.notEqual(second.backup.revision, first.backup.revision);
        assert.equal(
            second.backup.createdAt,
            first.backup.createdAt,
            "both responses report the durable creation time"
        );

        const durable = await store.get("theme", "Concurrent");
        assert.deepEqual(durable, second.backup, "the final row matches the last committed response exactly");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "backup persistence isolates malformed rows from valid public backup metadata",
    withDb(async (dbPath, database) => {
        const store = new DrizzleBackupStore(database.connection);
        const raw = new Database(dbPath);
        try {
            const insert = raw.prepare(
                "INSERT INTO backups (kind, name, data, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)"
            );
            insert.run("theme", "Zulu", "opaque-not-json", 5, 6, backupRevision(1));
            insert.run("theme", "Alpha", JSON.stringify({ color: "blue" }), 1, 2, backupRevision(2));
            insert.run("theme", "", "empty-name", 1, 2, backupRevision(3));
            insert.run("theme", Buffer.from("blob-name"), "blob-name", 1, 2, backupRevision(4));
            insert.run("theme", "blob-data", Buffer.from("private-binary-data"), 1, 2, backupRevision(5));
            insert.run("theme", "negative-created", "x", -1, 2, backupRevision(6));
            insert.run("theme", "fractional-updated", "x", 1, 2.5, backupRevision(7));
            insert.run("theme", "text-created", "x", "not-a-timestamp", 2, backupRevision(8));
            raw.pragma("ignore_check_constraints = ON");
            insert.run("theme", "invalid-revision", "x", 1, 2, "A".repeat(32));
        } finally {
            raw.close();
        }

        assert.deepEqual(await store.list("theme"), [
            {
                kind: "theme",
                name: "Alpha",
                data: JSON.stringify({ color: "blue" }),
                revision: backupRevision(2),
                createdAt: 1,
                updatedAt: 2
            },
            {
                kind: "theme",
                name: "Zulu",
                data: "opaque-not-json",
                revision: backupRevision(1),
                createdAt: 5,
                updatedAt: 6
            }
        ]);
        assert.equal(await store.get("theme", "negative-created"), null, "a malformed direct match stays hidden");
        assert.equal(await store.get("theme", "invalid-revision"), null, "an invalid durable revision stays hidden");
        assert.equal((await store.get("theme", "Alpha"))!.name, "Alpha", "a valid sibling remains readable");

        await assert.rejects(
            store.upsert("theme", "negative-created", "attempted-repair"),
            /backup persistence returned an invalid row/
        );
        const unchanged = database.connection.sqlite
            .prepare(
                "SELECT data, created_at AS createdAt, updated_at AS updatedAt FROM backups WHERE kind = 'theme' AND name = 'negative-created'"
            )
            .get();
        assert.deepEqual(
            unchanged,
            { data: "x", createdAt: -1, updatedAt: 2 },
            "a corrupt existing row rolls the attempted upsert back atomically"
        );

        const persisted = database.connection.sqlite
            .prepare("SELECT COUNT(*) AS count FROM backups WHERE kind = 'theme'")
            .get() as { count: number };
        assert.equal(persisted.count, 9, "read classification does not rewrite or delete malformed rows");
    })
);

// compact() exists to physically purge a just-redacted credential from the DB file (audit F18).
// It had no test, and it was doing the OPPOSITE: in WAL mode a VACUUM rebuilds into the WAL, so
// "checkpoint then VACUUM" pushed the old secret-bearing pages INTO the main file and left the
// clean rebuild in a fresh WAL. Prod's config.db was 970 KB holding 15 live pages and a plaintext
// FCM private key because of this.
test("compact() physically removes a redacted secret from the database FILE", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-compact-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const secret = `-----BEGIN PRIVATE KEY-----${"A".repeat(50_000)}`;
        const store = new DrizzleConfigStore(database.connection);
        // Write a credential, then redact it — exactly what the secret migration does.
        await store.setConfig({ messageBackupSmbPassword: secret } as never);
        await store.setConfig({ messageBackupSmbPassword: "" } as never);

        const onDisk = (): boolean =>
            [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].some(f => {
                try {
                    return fs.readFileSync(f).includes("BEGIN PRIVATE KEY");
                } catch {
                    return false;
                }
            });
        assert.equal(onDisk(), true, "sanity: the redacted bytes are still somewhere on disk");

        await store.compact();

        assert.equal(onDisk(), false, "compact() must leave no trace of the secret in db/wal/shm");
        // And the surviving config must still be readable — purging must not corrupt anything.
        const reopened = new DrizzleConfigStore(database.connection);
        assert.equal(reopened.getConfig().messageBackupSmbPassword, "");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "config and encrypted-secret rows commit atomically",
    withDb(async (dbPath, database) => {
        const store = new DrizzleConfigStore(database.connection);
        await store.setConfigAndSecrets({ acmeEmail: "before@example.test" }, { password: "old-envelope" });
        const configBefore = structuredClone(store.getConfig());
        const secretsBefore = store.getSecretsBlob();

        // Count both row updates and abort whichever one is attempted SECOND. This remains a real
        // rollback test even if the implementation later changes the two writes' order.
        database.connection.sqlite.exec(`
            CREATE TEMP TABLE vault_write_attempts (attempts INTEGER NOT NULL);
            INSERT INTO vault_write_attempts VALUES (0);
            CREATE TEMP TRIGGER fail_second_vault_row_update
            BEFORE UPDATE OF value ON config
            BEGIN
                UPDATE vault_write_attempts SET attempts = attempts + 1;
                SELECT CASE
                    WHEN (SELECT attempts FROM vault_write_attempts) = 2
                    THEN RAISE(ABORT, 'simulated second vault-row failure')
                END;
            END
        `);

        await assert.rejects(
            store.setConfigAndSecrets({ acmeEmail: "after@example.test" }, { password: "new-envelope" }),
            /simulated second vault-row failure/
        );

        assert.deepEqual(store.getConfig(), configBefore, "failed commit does not publish an in-memory draft");
        const reopened = new DrizzleConfigStore(database.connection);
        assert.deepEqual(reopened.getConfig(), configBefore, "the first row write was rolled back");
        assert.deepEqual(reopened.getSecretsBlob(), secretsBefore, "the previous ciphertext row survived");
        void dbPath;
    })
);

test(
    "encrypted-secret metadata accepts only a complete string map and fails closed before Keychain or writes",
    withDb(async (dbPath, database) => {
        const sqlite = database.connection.sqlite;
        const readRawSecrets = (): string | undefined =>
            (sqlite.prepare("SELECT value FROM config WHERE key = 'secrets'").get() as { value: string } | undefined)
                ?.value;

        const initiallyEmpty = new DrizzleConfigStore(database.connection);
        assert.deepEqual(initiallyEmpty.getSecretsBlob(), {}, "a missing secrets row remains a valid empty vault");

        const valid = {
            password: "v1.VALID_IV.VALID_CIPHERTEXT.VALID_TAG",
            futureStringEnvelope: "opaque-forward-compatible-value",
            __bbd_plaintext_purge_pending_v1__: "1"
        };
        sqlite.prepare("INSERT INTO config (key, value) VALUES ('secrets', ?)").run(JSON.stringify(valid));
        assert.deepEqual(
            new DrizzleConfigStore(database.connection).getSecretsBlob(),
            valid,
            "valid unknown string keys and the durable purge marker are preserved"
        );

        sqlite.exec(`
            CREATE TEMP TABLE corrupt_vault_write_attempts (attempts INTEGER NOT NULL);
            INSERT INTO corrupt_vault_write_attempts VALUES (0);
            CREATE TEMP TRIGGER count_corrupt_vault_insert
            BEFORE INSERT ON config
            BEGIN
                UPDATE corrupt_vault_write_attempts SET attempts = attempts + 1;
            END;
            CREATE TEMP TRIGGER count_corrupt_vault_update
            BEFORE UPDATE ON config
            BEGIN
                UPDATE corrupt_vault_write_attempts SET attempts = attempts + 1;
            END;
            CREATE TEMP TRIGGER count_corrupt_vault_delete
            BEFORE DELETE ON config
            BEGIN
                UPDATE corrupt_vault_write_attempts SET attempts = attempts + 1;
            END;
        `);

        const ciphertextCanary = "v1.CORRUPT_VAULT_CIPHERTEXT_CANARY_f3a1";
        const pathCanary = "/Users/private-owner/CORRUPT_VAULT_PATH_CANARY_904e/config.db";
        const keyCanary = "CORRUPT_VAULT_KEY_CANARY_7b22";
        const malformedRows = [
            `{\"password\":\"${ciphertextCanary}\",\"${keyCanary}\":\"${pathCanary}`,
            JSON.stringify([ciphertextCanary, pathCanary, keyCanary]),
            "null",
            JSON.stringify(pathCanary),
            JSON.stringify({ password: ciphertextCanary, [keyCanary]: { path: pathCanary } })
        ];

        for (const raw of malformedRows) {
            sqlite.prepare("UPDATE config SET value = ? WHERE key = 'secrets'").run(raw);
            sqlite.prepare("UPDATE corrupt_vault_write_attempts SET attempts = 0").run();

            class ProbeTrackingSecretStore extends InMemorySecretStore {
                availableCalls = 0;

                override async available(): Promise<boolean> {
                    this.availableCalls += 1;
                    return super.available();
                }
            }

            const secrets = new ProbeTrackingSecretStore();
            const logLines: string[] = [];
            const logger = createConsoleLogger("corrupt-vault-test", {
                level: "trace",
                sink: (_level, line) => logLines.push(line)
            });
            let retainedError = "";
            await assert.rejects(
                VaultedConfigStore.create(new DrizzleConfigStore(database.connection), secrets, logger),
                (error: unknown): boolean => {
                    assert.ok(error instanceof SecretStorageUnavailableError);
                    assert.equal(error.status, 503);
                    assert.equal(error.type, "secret_storage_unavailable");
                    assert.equal(error.retryable, true);
                    assert.equal(
                        error.message,
                        "Encrypted credential metadata could not be read safely. Retry after checking storage access, restore a trusted configuration backup, or reset configuration before restarting."
                    );
                    const cause = error.cause as (Error & { code?: string }) | undefined;
                    assert.ok(cause instanceof Error);
                    assert.equal(cause.name, "EncryptedSecretsMetadataError");
                    assert.equal(cause.message, "Encrypted credential metadata is invalid.");
                    assert.equal(cause.code, "EINVAL");
                    retainedError = `${error.name}: ${error.message}\n${cause.name}: ${cause.message}; code=${cause.code}`;
                    return true;
                }
            );

            assert.equal(secrets.availableCalls, 0, "invalid metadata aborts before any Keychain probe");
            assert.equal(readRawSecrets(), raw, "the rejected encrypted row remains byte-for-byte unchanged");
            const writes = sqlite.prepare("SELECT attempts FROM corrupt_vault_write_attempts").get() as {
                attempts: number;
            };
            assert.equal(writes.attempts, 0, "invalid metadata aborts before any config-table write");
            assert.equal(logLines.length, 1);
            assert.match(
                logLines[0]!,
                /config vault encrypted metadata read failed; result=startup-aborted; recovery=retry-or-restore-or-reset; code=EINVAL/
            );
            const retained = `${retainedError}\n${logLines.join("\n")}`;
            for (const canary of [ciphertextCanary, pathCanary, keyCanary]) {
                assert.equal(retained.includes(canary), false, `private metadata canary escaped: ${canary}`);
            }
        }

        void dbPath;
    })
);

test(
    "a fresh Drizzle database gets the Keychain namespace marker with its first defaults",
    withDb(async (dbPath, database) => {
        const sqlite = database.connection.sqlite;
        const readRow = (key: string): unknown =>
            (sqlite.prepare("SELECT value FROM config WHERE key = ?").get(key) as { value: unknown } | undefined)
                ?.value;
        assert.equal(readRow("config"), undefined, "sanity: a fresh database has no config row yet");
        assert.equal(readRow("__gator_keychain_namespace_evaluated_v1__"), undefined, "sanity: nor the marker");

        new DrizzleConfigStore(database.connection);

        assert.equal(typeof readRow("config"), "string", "the first open writes the defaults");
        assert.equal(
            readRow("__gator_keychain_namespace_evaluated_v1__"),
            "1",
            "after a rollback, older releases skip their one-time Keychain import on this database"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault refuses an old password envelope with the 2.0.17 advice and writes nothing",
    withDb(async (dbPath, database) => {
        const sqlite = database.connection.sqlite;
        new DrizzleConfigStore(database.connection);
        const dataKey = randomBytes(32).toString("base64");
        const envelope = wrap("OLD_ENVELOPE_PASSWORD_CANARY", dataKey);
        sqlite.prepare("INSERT INTO config (key, value) VALUES ('secrets', ?)").run(JSON.stringify({ password: envelope }));

        class RecordingKeychain extends InMemorySecretStore {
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
        }
        const keychain = new RecordingKeychain();
        await keychain.set("__bbd_secrets_data_key__", dataKey);
        keychain.calls.length = 0;
        const oldServiceReads: string[] = [];
        const oldService = {
            get: async (account: string): Promise<string | null> => {
                oldServiceReads.push(account);
                return null;
            }
        };
        const readRows = (): unknown[] => sqlite.prepare("SELECT key, value FROM config ORDER BY key").all();
        const totalChanges = (): number =>
            (sqlite.prepare("SELECT total_changes() AS value").get() as { value: number }).value;
        const rowsBefore = readRows();
        const changesBefore = totalChanges();
        const logLines: string[] = [];
        const logger = createConsoleLogger("old-password-envelope-test", {
            level: "trace",
            sink: (_level, line) => logLines.push(line)
        });

        await assert.rejects(
            VaultedConfigStore.create(new DrizzleConfigStore(database.connection), keychain, logger, oldService),
            (error: unknown): boolean => {
                assert.ok(error instanceof SecretStorageUnavailableError);
                assert.equal(error.status, 503);
                assert.match(error.message, /Gator 2\.0\.17/);
                return true;
            }
        );

        assert.equal(totalChanges(), changesBefore, "opening the copy writes no row");
        assert.deepEqual(readRows(), rowsBefore, "every config.db row is unchanged");
        assert.deepEqual(keychain.calls, [], "the refusal comes before any Keychain probe or read");
        assert.deepEqual(oldServiceReads, [], "the old Keychain service is not read");
        assert.equal(logLines.length, 1);
        assert.match(
            logLines[0]!,
            /config vault found a shared password saved in an old encrypted form; result=startup-aborted; recovery=open-once-with-gator-2\.0\.17/
        );
        const logged = logLines.join("\n");
        assert.equal(logged.includes("OLD_ENVELOPE_PASSWORD_CANARY"), false);
        assert.equal(logged.includes(envelope), false);
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault leaves an existing database without the namespace marker unmarked",
    withDb(async (dbPath, database) => {
        const sqlite = database.connection.sqlite;
        // An existing row that #load must rewrite, so the open does write the config row.
        sqlite.prepare("INSERT INTO config (key, value) VALUES ('config', ?)").run(JSON.stringify({ socketPort: 4321 }));

        const inner = new DrizzleConfigStore(database.connection);
        const vaulted = await VaultedConfigStore.create(inner, new InMemorySecretStore(), silentLogger);
        await vaulted.setConfig({ password: "MARKER_TEST_PASSWORD_CANARY" });

        assert.equal(inner.getConfig().socketPort, 4321, "sanity: the existing config row was loaded");
        assert.notEqual(inner.getSharedPasswordVerifier(), null, "sanity: the password save committed");
        assert.equal(
            sqlite.prepare("SELECT 1 FROM config WHERE key = ?").get("__gator_keychain_namespace_evaluated_v1__"),
            undefined,
            "an older release can still run its one-time Keychain import on this copy"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault migrates and reloads a one-way password verifier",
    withDb(async (dbPath, database) => {
        const password = "PASSWORD_DRIZZLE_VAULT_CANARY_green_falcon";
        const secrets = new InMemorySecretStore();
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({ password });

        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        await assertProtectedPassword(vaulted, inner, password);
        assert.equal(inner.getConfig().password, "", "the durable config row is redacted");
        assert.equal(inner.getSecretsBlob().password, undefined, "password is stored only as a one-way verifier");

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        await assertProtectedPassword(restarted, inner, password);
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault never circulates quarantined unknown state",
    withDb(async (dbPath, database) => {
        const unknownKey = "UNKNOWN_VAULT_RECOVERY_KEY_CANARY";
        const unknownValue = "UNKNOWN_VAULT_RECOVERY_VALUE_CANARY";
        new DrizzleConfigStore(database.connection);
        database.connection.sqlite.prepare("UPDATE config SET value = ? WHERE key = 'config'").run(
            JSON.stringify({
                ...DEFAULT_CONFIG,
                setupState: "complete",
                password: "KNOWN_VAULT_PASSWORD_CANARY",
                [unknownKey]: { private: unknownValue }
            })
        );

        const secrets = new InMemorySecretStore();
        const inner = new DrizzleConfigStore(database.connection);
        const quarantineRaw = (
            database.connection.sqlite
                .prepare("SELECT value FROM config WHERE key = ?")
                .get(CONFIG_UNKNOWN_QUARANTINE_KEY) as { value: string }
        ).value;
        assert.deepEqual(JSON.parse(quarantineRaw), {
            formatVersion: 1,
            fields: { [unknownKey]: { private: unknownValue } }
        });

        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(Object.hasOwn(vaulted.getConfig(), unknownKey), false);
        assert.equal(Object.hasOwn(inner.getConfig(), unknownKey), false);
        assert.equal(
            (
                database.connection.sqlite
                    .prepare("SELECT value FROM config WHERE key = ?")
                    .get(CONFIG_UNKNOWN_QUARANTINE_KEY) as { value: string }
            ).value,
            quarantineRaw,
            "startup credential migration leaves recovery bytes untouched"
        );

        await vaulted.setConfig({ password: "ROTATED_VAULT_PASSWORD_CANARY", socketPort: 4321 });
        const secretsRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'secrets'").get() as {
                value: string;
            }
        ).value;
        assert.equal(secretsRaw.includes(unknownKey), false);
        assert.equal(secretsRaw.includes(unknownValue), false);
        assert.equal(
            (
                database.connection.sqlite
                    .prepare("SELECT value FROM config WHERE key = ?")
                    .get(CONFIG_UNKNOWN_QUARANTINE_KEY) as { value: string }
            ).value,
            quarantineRaw,
            "Vault-backed writes leave recovery bytes untouched"
        );

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(Object.hasOwn(restarted.getConfig(), unknownKey), false);
        await assertProtectedPassword(restarted, inner, "ROTATED_VAULT_PASSWORD_CANARY");
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault keeps persisted proxy cleanup durable across restart",
    withDb(async (dbPath, database) => {
        const canary = "VAULTED_PROXY_ROW_CANARY";
        new DrizzleConfigStore(database.connection);
        database.connection.sqlite.prepare("UPDATE config SET value = ? WHERE key = 'config'").run(
            JSON.stringify({
                ...DEFAULT_CONFIG,
                setupState: "complete",
                proxyService: { marker: canary },
                proxy_service: "lan-url"
            })
        );

        const secrets = new InMemorySecretStore();
        const inner = new DrizzleConfigStore(database.connection);
        const repairedRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        assert.equal(repairedRaw.includes(canary), false, "the malformed value is absent from the live row");
        assert.equal(repairedRaw.includes("lan-url"), false, "the shadowed LAN alias is retired fail-closed");

        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(Object.hasOwn(vaulted.getConfig(), "proxyService"), false);
        assert.equal(Object.hasOwn(vaulted.getConfig(), "proxy_service"), false);
        await vaulted.setConfig({ proxyService: "Zrok", proxy_service: undefined });

        const durableAfterWrite = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().proxyService, "Zrok");
        assert.equal(Object.hasOwn(restarted.getConfig(), "proxy_service"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableAfterWrite,
            "restart leaves the repaired and subsequently updated row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a start-via-terminal alias tombstone",
    withDb(async (dbPath, database) => {
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({
            startViaTerminal: false,
            start_via_terminal: false
        });

        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        const updated = await vaulted.setConfig({
            startViaTerminal: true,
            start_via_terminal: undefined
        });

        assert.equal(updated.startViaTerminal, true);
        assert.equal(Object.hasOwn(updated, "start_via_terminal"), false);
        assert.equal(inner.getConfig().startViaTerminal, true);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "start_via_terminal"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.startViaTerminal, true);
        assert.equal(Object.hasOwn(durable, "start_via_terminal"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().startViaTerminal, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "start_via_terminal"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards both custom-certificate tombstones",
    withDb(async (dbPath, database) => {
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({
            useCustomCertificate: true,
            use_custom_certificate: false
        });

        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        const updated = await vaulted.setConfig({
            useCustomCertificate: undefined,
            use_custom_certificate: undefined
        });

        for (const key of ["useCustomCertificate", "use_custom_certificate"] as const) {
            assert.equal(Object.hasOwn(updated, key), false, `${key}: removed from the vaulted view`);
            assert.equal(Object.hasOwn(inner.getConfig(), key), false, `${key}: removed from the inner cache`);
        }

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(Object.hasOwn(durable, "useCustomCertificate"), false);
        assert.equal(Object.hasOwn(durable, "use_custom_certificate"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(Object.hasOwn(restarted.getConfig(), "useCustomCertificate"), false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "use_custom_certificate"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves both tombstones byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a FaceTime-calling alias tombstone",
    withDb(async (dbPath, database) => {
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({
            facetimeCalling: false,
            facetime_calling: false
        });

        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        const updated = await vaulted.setConfig({
            facetimeCalling: true,
            facetime_calling: undefined
        });

        assert.equal(updated.facetimeCalling, true);
        assert.equal(Object.hasOwn(updated, "facetime_calling"), false);
        assert.equal(inner.getConfig().facetimeCalling, true);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "facetime_calling"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.facetimeCalling, true);
        assert.equal(Object.hasOwn(durable, "facetime_calling"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().facetimeCalling, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "facetime_calling"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards the Messages Private API alias tombstone",
    withDb(async (dbPath, database) => {
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({
            enable_private_api: true
        });

        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(vaulted.getConfig().enablePrivateApi, false, "the canonical runtime flag stays off");
        assert.equal(vaulted.getConfig().enable_private_api, true, "the healthy alias remains exact");
        assert.equal(inner.getConfig().enablePrivateApi, false, "the inner canonical flag stays off");
        assert.equal(inner.getConfig().enable_private_api, true, "the inner alias remains exact");

        const updated = await vaulted.setConfig({
            enablePrivateApi: true,
            enable_private_api: undefined
        });

        assert.equal(updated.enablePrivateApi, true);
        assert.equal(Object.hasOwn(updated, "enable_private_api"), false);
        assert.equal(inner.getConfig().enablePrivateApi, true);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "enable_private_api"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.enablePrivateApi, true);
        assert.equal(Object.hasOwn(durable, "enable_private_api"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().enablePrivateApi, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "enable_private_api"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a genuine TLS-enable alias tombstone",
    withDb(async (dbPath, database) => {
        const seedingStore = new DrizzleConfigStore(database.connection);
        const seeded = (await seedingStore.setConfig({ tls_enabled: true })) as unknown as Record<string, unknown>;
        const aliasOnlySeed = { ...seeded };
        delete aliasOnlySeed.tlsEnabled;
        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'config'")
            .run(JSON.stringify(aliasOnlySeed));
        const aliasOnlyRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const aliasOnly = JSON.parse(aliasOnlyRaw) as Record<string, unknown>;
        assert.equal(Object.hasOwn(aliasOnly, "tlsEnabled"), false, "the raw seed is genuinely alias-only");
        assert.equal(aliasOnly.tls_enabled, true);

        const inner = new DrizzleConfigStore(database.connection);
        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(vaulted.getConfig().tlsEnabled, false, "the canonical listener gate stays off");
        assert.equal(vaulted.getConfig().tls_enabled, true, "the genuine alias-only value remains exact");
        assert.equal(inner.getConfig().tlsEnabled, false, "the inner canonical listener gate stays off");
        assert.equal(inner.getConfig().tls_enabled, true, "the inner alias remains exact");

        const updated = await vaulted.setConfig({
            tlsEnabled: true,
            tls_enabled: undefined
        });

        assert.equal(updated.tlsEnabled, true);
        assert.equal(Object.hasOwn(updated, "tls_enabled"), false);
        assert.equal(inner.getConfig().tlsEnabled, true);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "tls_enabled"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.tlsEnabled, true);
        assert.equal(Object.hasOwn(durable, "tls_enabled"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().tlsEnabled, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_enabled"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a genuine TLS-port alias tombstone",
    withDb(async (dbPath, database) => {
        const seedingStore = new DrizzleConfigStore(database.connection);
        const seeded = (await seedingStore.setConfig({ tls_port: 8443 })) as unknown as Record<string, unknown>;
        const aliasOnlySeed = { ...seeded };
        delete aliasOnlySeed.tlsPort;
        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'config'")
            .run(JSON.stringify(aliasOnlySeed));
        const aliasOnlyRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const aliasOnly = JSON.parse(aliasOnlyRaw) as Record<string, unknown>;
        assert.equal(Object.hasOwn(aliasOnly, "tlsPort"), false, "the raw seed is genuinely alias-only");
        assert.equal(aliasOnly.tls_port, 8443);

        const inner = new DrizzleConfigStore(database.connection);
        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(vaulted.getConfig().tlsPort, 1235, "the canonical listener port keeps its default");
        assert.equal(vaulted.getConfig().tls_port, 8443, "the genuine alias-only value remains exact");
        assert.equal(inner.getConfig().tlsPort, 1235, "the inner canonical listener port keeps its default");
        assert.equal(inner.getConfig().tls_port, 8443, "the inner alias remains exact");

        const updated = await vaulted.setConfig({
            tlsPort: 9443,
            tls_port: undefined
        });

        assert.equal(updated.tlsPort, 9443);
        assert.equal(Object.hasOwn(updated, "tls_port"), false);
        assert.equal(inner.getConfig().tlsPort, 9443);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "tls_port"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.tlsPort, 9443);
        assert.equal(Object.hasOwn(durable, "tls_port"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().tlsPort, 9443);
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_port"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a genuine TLS-mode alias tombstone",
    withDb(async (dbPath, database) => {
        const seedingStore = new DrizzleConfigStore(database.connection);
        const seeded = (await seedingStore.setConfig({ tls_mode: "letsencrypt" })) as unknown as Record<
            string,
            unknown
        >;
        const aliasOnlySeed = { ...seeded };
        delete aliasOnlySeed.tlsMode;
        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'config'")
            .run(JSON.stringify(aliasOnlySeed));
        const aliasOnlyRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const aliasOnly = JSON.parse(aliasOnlyRaw) as Record<string, unknown>;
        assert.equal(Object.hasOwn(aliasOnly, "tlsMode"), false, "the raw seed is genuinely alias-only");
        assert.equal(aliasOnly.tls_mode, "letsencrypt");

        const inner = new DrizzleConfigStore(database.connection);
        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(vaulted.getConfig().tlsMode, "self-signed", "the canonical certificate mode keeps its default");
        assert.equal(vaulted.getConfig().tls_mode, "letsencrypt", "the genuine alias-only value remains exact");
        assert.equal(inner.getConfig().tlsMode, "self-signed", "the inner canonical mode keeps its default");
        assert.equal(inner.getConfig().tls_mode, "letsencrypt", "the inner alias remains exact");

        const updated = await vaulted.setConfig({
            tlsMode: "custom",
            tls_mode: undefined
        });

        assert.equal(updated.tlsMode, "custom");
        assert.equal(Object.hasOwn(updated, "tls_mode"), false);
        assert.equal(inner.getConfig().tlsMode, "custom");
        assert.equal(
            Object.hasOwn(inner.getConfig(), "tls_mode"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.tlsMode, "custom");
        assert.equal(Object.hasOwn(durable, "tls_mode"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().tlsMode, "custom");
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_mode"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards genuine TLS certificate-path alias tombstones",
    withDb(async (dbPath, database) => {
        const seedingStore = new DrizzleConfigStore(database.connection);
        const seeded = (await seedingStore.setConfig({
            tls_cert_path: "  ../legacy/Certificate File.pem  ",
            tls_key_path: "../legacy/Private Key.pem\n"
        })) as unknown as Record<string, unknown>;
        const aliasOnlySeed = { ...seeded };
        delete aliasOnlySeed.tlsCertPath;
        delete aliasOnlySeed.tlsKeyPath;
        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'config'")
            .run(JSON.stringify(aliasOnlySeed));
        const aliasOnlyRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const aliasOnly = JSON.parse(aliasOnlyRaw) as Record<string, unknown>;
        assert.equal(Object.hasOwn(aliasOnly, "tlsCertPath"), false, "the raw cert seed is genuinely alias-only");
        assert.equal(Object.hasOwn(aliasOnly, "tlsKeyPath"), false, "the raw key seed is genuinely alias-only");
        assert.equal(aliasOnly.tls_cert_path, "  ../legacy/Certificate File.pem  ");
        assert.equal(aliasOnly.tls_key_path, "../legacy/Private Key.pem\n");

        const inner = new DrizzleConfigStore(database.connection);
        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        for (const config of [vaulted.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
            assert.equal(config.tlsCertPath, "", "the canonical certificate path keeps its default");
            assert.equal(config.tlsKeyPath, "", "the canonical key path keeps its default");
            assert.equal(config.tls_cert_path, "  ../legacy/Certificate File.pem  ", "the cert alias remains exact");
            assert.equal(config.tls_key_path, "../legacy/Private Key.pem\n", "the key alias remains exact");
        }

        const nextCertPath = "  ./current/Certificate File.pem  ";
        const nextKeyPath = "./current/Private Key.pem\n";
        const updated = await vaulted.setConfig({
            tlsCertPath: nextCertPath,
            tls_cert_path: undefined,
            tlsKeyPath: nextKeyPath,
            tls_key_path: undefined
        });

        assert.equal(updated.tlsCertPath, nextCertPath);
        assert.equal(updated.tlsKeyPath, nextKeyPath);
        assert.equal(Object.hasOwn(updated, "tls_cert_path"), false);
        assert.equal(Object.hasOwn(updated, "tls_key_path"), false);
        assert.equal(inner.getConfig().tlsCertPath, nextCertPath);
        assert.equal(inner.getConfig().tlsKeyPath, nextKeyPath);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "tls_cert_path"),
            false,
            "the inner cached row must not resurrect the retired cert alias"
        );
        assert.equal(
            Object.hasOwn(inner.getConfig(), "tls_key_path"),
            false,
            "the inner cached row must not resurrect the retired key alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.tlsCertPath, nextCertPath);
        assert.equal(durable.tlsKeyPath, nextKeyPath);
        assert.equal(Object.hasOwn(durable, "tls_cert_path"), false);
        assert.equal(Object.hasOwn(durable, "tls_key_path"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().tlsCertPath, nextCertPath);
        assert.equal(restarted.getConfig().tlsKeyPath, nextKeyPath);
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_cert_path"), false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "tls_key_path"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test("the real Drizzle-backed vault durably retires ARCH-04 product-independent aliases", async t => {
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
        await t.test(
            fixture.name,
            withDb(async (dbPath, database) => {
                const seedingStore = new DrizzleConfigStore(database.connection);
                const seeded = (await seedingStore.setConfig({
                    [fixture.aliasKey]: fixture.aliasValue
                } as never)) as unknown as Record<string, unknown>;
                const aliasOnlySeed = { ...seeded };
                delete aliasOnlySeed[fixture.canonicalKey];
                database.connection.sqlite
                    .prepare("UPDATE config SET value = ? WHERE key = 'config'")
                    .run(JSON.stringify(aliasOnlySeed));

                const aliasOnlyRaw = (
                    database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                        value: string;
                    }
                ).value;
                const aliasOnly = JSON.parse(aliasOnlyRaw) as Record<string, unknown>;
                assert.equal(
                    Object.hasOwn(aliasOnly, fixture.canonicalKey),
                    false,
                    "the durable seed is genuinely alias-only"
                );
                assert.deepEqual(aliasOnly[fixture.aliasKey], fixture.aliasValue, "healthy alias seed stays exact");

                const inner = new DrizzleConfigStore(database.connection);
                const secrets = new InMemorySecretStore();
                const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
                for (const config of [vaulted.getConfig(), inner.getConfig()] as Array<Record<string, unknown>>) {
                    assert.deepEqual(
                        config[fixture.canonicalKey],
                        fixture.defaultValue,
                        "alias-only load keeps the canonical default"
                    );
                    assert.deepEqual(config[fixture.aliasKey], fixture.aliasValue, "healthy alias stays exact");
                }

                const password = `DRIZZLE_${fixture.aliasKey.toUpperCase()}_TOMBSTONE_PASSWORD_CANARY`;
                const updated = (await vaulted.setConfig({
                    password,
                    [fixture.canonicalKey]: fixture.canonicalValue,
                    [fixture.aliasKey]: undefined
                } as never)) as unknown as Record<string, unknown>;
                assert.deepEqual(updated[fixture.canonicalKey], fixture.canonicalValue);
                assert.equal(Object.hasOwn(updated, fixture.aliasKey), false);
                await assertProtectedPassword(vaulted, inner, password);
                assert.equal(inner.getConfig().password, "", "password is redacted in the same inner commit");
                assert.deepEqual(
                    (inner.getConfig() as unknown as Record<string, unknown>)[fixture.canonicalKey],
                    fixture.canonicalValue
                );
                assert.equal(
                    Object.hasOwn(inner.getConfig(), fixture.aliasKey),
                    false,
                    "inner cache retires the alias"
                );

                assert.equal(inner.getSecretsBlob().password, undefined, "password is stored only as a one-way verifier");
                assert.equal(JSON.stringify(inner.getSecretsBlob()).includes(password), false);

                const durableRaw = (
                    database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                        value: string;
                    }
                ).value;
                const durable = JSON.parse(durableRaw) as Record<string, unknown>;
                assert.deepEqual(durable[fixture.canonicalKey], fixture.canonicalValue);
                assert.equal(Object.hasOwn(durable, fixture.aliasKey), false, "durable row retires the alias");
                assert.equal(durable.password, "", "durable config row keeps the password redacted");
                assert.equal(durableRaw.includes(password), false, "durable config contains no password plaintext");

                const restarted = await VaultedConfigStore.create(
                    new DrizzleConfigStore(database.connection),
                    secrets,
                    silentLogger
                );
                assert.deepEqual(
                    (restarted.getConfig() as unknown as Record<string, unknown>)[fixture.canonicalKey],
                    fixture.canonicalValue
                );
                assert.equal(Object.hasOwn(restarted.getConfig(), fixture.aliasKey), false);
                await assertProtectedPassword(restarted, inner, password);
                assert.equal(
                    (
                        database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                            value: string;
                        }
                    ).value,
                    durableRaw,
                    "restart leaves the tombstoned row byte-stable"
                );
                void dbPath;
            })
        );
    }
});

test("the real Drizzle config load repairs malformed ARCH-04 product-independent aliases locally", async t => {
    const fixtures = [
        { name: "TLS domain", canonicalKey: "tlsDomain", aliasKey: "tls_domain", defaultValue: "" },
        { name: "RCS enabled", canonicalKey: "rcsEnabled", aliasKey: "rcs_enabled", defaultValue: false },
        {
            name: "RCS ping minutes",
            canonicalKey: "rcsPingMinutes",
            aliasKey: "rcs_ping_minutes",
            defaultValue: 20
        }
    ] as const;

    for (const fixture of fixtures) {
        await t.test(
            fixture.name,
            withDb(async (dbPath, database) => {
                const initial = new DrizzleConfigStore(database.connection);
                const malformedCanary = `DRIZZLE_MALFORMED_${fixture.aliasKey.toUpperCase()}_CANARY`;
                const malformedSeed = {
                    ...(initial.getConfig() as unknown as Record<string, unknown>),
                    [fixture.aliasKey]: { marker: malformedCanary }
                };
                delete malformedSeed[fixture.canonicalKey];
                database.connection.sqlite
                    .prepare("UPDATE config SET value = ? WHERE key = 'config'")
                    .run(JSON.stringify(malformedSeed));

                const loaded = new DrizzleConfigStore(database.connection);
                assert.deepEqual(
                    (loaded.getConfig() as unknown as Record<string, unknown>)[fixture.canonicalKey],
                    fixture.defaultValue,
                    "repair restores only the canonical default"
                );
                assert.equal(
                    Object.hasOwn(loaded.getConfig(), fixture.aliasKey),
                    false,
                    "only the malformed alias is discarded"
                );

                const repairedRaw = (
                    database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                        value: string;
                    }
                ).value;
                assert.equal(repairedRaw.includes(malformedCanary), false, "malformed value leaves durable storage");
                assert.equal(
                    Object.hasOwn(JSON.parse(repairedRaw) as Record<string, unknown>, fixture.aliasKey),
                    false,
                    "repaired durable row omits the malformed alias"
                );

                const restarted = new DrizzleConfigStore(database.connection);
                assert.deepEqual(
                    (restarted.getConfig() as unknown as Record<string, unknown>)[fixture.canonicalKey],
                    fixture.defaultValue
                );
                assert.equal(Object.hasOwn(restarted.getConfig(), fixture.aliasKey), false);
                assert.equal(
                    (
                        database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                            value: string;
                        }
                    ).value,
                    repairedRaw,
                    "restart leaves the repaired row byte-stable"
                );
                void dbPath;
            })
        );
    }
});

test(
    "the real Drizzle config load durably caps canonical RCS ping overflow and drops its alias",
    withDb(async (dbPath, database) => {
        const initial = new DrizzleConfigStore(database.connection);
        const seeded = {
            ...(initial.getConfig() as unknown as Record<string, unknown>),
            rcsPingMinutes: 240,
            rcs_ping_minutes: 240,
            unrelated_passthrough: { remains: "exact" }
        };
        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'config'")
            .run(JSON.stringify(seeded));

        const loaded = new DrizzleConfigStore(database.connection);
        const repaired = loaded.getConfig() as unknown as Record<string, unknown>;
        assert.equal(repaired.rcsPingMinutes, 239, "persisted canonical overflow caps at the supported maximum");
        assert.equal(Object.hasOwn(repaired, "rcs_ping_minutes"), false, "out-of-range alias is deleted locally");
        assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, "unknown state is not active");

        const repairedRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(repairedRaw) as Record<string, unknown>;
        assert.equal(durable.rcsPingMinutes, 239, "the capped canonical cadence is durable");
        assert.equal(Object.hasOwn(durable, "rcs_ping_minutes"), false, "the invalid alias leaves durable storage");
        assert.equal(Object.hasOwn(durable, "unrelated_passthrough"), false);
        const quarantineRaw = (
            database.connection.sqlite
                .prepare("SELECT value FROM config WHERE key = ?")
                .get(CONFIG_UNKNOWN_QUARANTINE_KEY) as { value: string }
        ).value;
        assert.deepEqual(JSON.parse(quarantineRaw), {
            formatVersion: 1,
            fields: { unrelated_passthrough: { remains: "exact" } }
        });

        const restarted = new DrizzleConfigStore(database.connection);
        assert.equal(restarted.getConfig().rcsPingMinutes, 239);
        assert.equal(Object.hasOwn(restarted.getConfig(), "rcs_ping_minutes"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            repairedRaw,
            "restart leaves the repaired row byte-stable"
        );
        assert.equal(
            (
                database.connection.sqlite
                    .prepare("SELECT value FROM config WHERE key = ?")
                    .get(CONFIG_UNKNOWN_QUARANTINE_KEY) as { value: string }
            ).value,
            quarantineRaw,
            "restart leaves recovery metadata byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a genuine tunnel-provider alias tombstone",
    withDb(async (dbPath, database) => {
        const seedingStore = new DrizzleConfigStore(database.connection);
        const seeded = (await seedingStore.setConfig({ tunnel_provider: "zrok" })) as unknown as Record<
            string,
            unknown
        >;
        const aliasOnlySeed = { ...seeded };
        delete aliasOnlySeed.tunnelProvider;
        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'config'")
            .run(JSON.stringify(aliasOnlySeed));
        const aliasOnlyRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const aliasOnly = JSON.parse(aliasOnlyRaw) as Record<string, unknown>;
        assert.equal(Object.hasOwn(aliasOnly, "tunnelProvider"), false, "the raw seed is genuinely alias-only");
        assert.equal(aliasOnly.tunnel_provider, "zrok");

        const inner = new DrizzleConfigStore(database.connection);
        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(vaulted.getConfig().tunnelProvider, "none", "the canonical runtime provider stays off");
        assert.equal(vaulted.getConfig().tunnel_provider, "zrok", "the genuine alias-only value remains exact");
        assert.equal(inner.getConfig().tunnelProvider, "none", "the inner canonical provider stays off");
        assert.equal(inner.getConfig().tunnel_provider, "zrok", "the inner alias remains exact");

        const updated = await vaulted.setConfig({
            tunnelProvider: "lan",
            tunnel_provider: undefined
        });

        assert.equal(updated.tunnelProvider, "lan");
        assert.equal(Object.hasOwn(updated, "tunnel_provider"), false);
        assert.equal(inner.getConfig().tunnelProvider, "lan");
        assert.equal(
            Object.hasOwn(inner.getConfig(), "tunnel_provider"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.tunnelProvider, "lan");
        assert.equal(Object.hasOwn(durable, "tunnel_provider"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().tunnelProvider, "lan");
        assert.equal(Object.hasOwn(restarted.getConfig(), "tunnel_provider"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards the FaceTime Private API alias tombstone",
    withDb(async (dbPath, database) => {
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({
            enable_ft_private_api: true
        });

        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(vaulted.getConfig().enableFtPrivateApi, false, "the canonical runtime flag stays off");
        assert.equal(vaulted.getConfig().enable_ft_private_api, true, "the healthy alias remains exact");
        assert.equal(inner.getConfig().enableFtPrivateApi, false, "the inner canonical flag stays off");
        assert.equal(inner.getConfig().enable_ft_private_api, true, "the inner alias remains exact");

        const updated = await vaulted.setConfig({
            enableFtPrivateApi: true,
            enable_ft_private_api: undefined
        });

        assert.equal(updated.enableFtPrivateApi, true);
        assert.equal(Object.hasOwn(updated, "enable_ft_private_api"), false);
        assert.equal(inner.getConfig().enableFtPrivateApi, true);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "enable_ft_private_api"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.enableFtPrivateApi, true);
        assert.equal(Object.hasOwn(durable, "enable_ft_private_api"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().enableFtPrivateApi, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "enable_ft_private_api"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a Hide Dock alias tombstone",
    withDb(async (dbPath, database) => {
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({
            hideDockIcon: false,
            hide_dock_icon: false
        });

        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        const updated = await vaulted.setConfig({
            hideDockIcon: true,
            hide_dock_icon: undefined
        });

        assert.equal(updated.hideDockIcon, true);
        assert.equal(Object.hasOwn(updated, "hide_dock_icon"), false);
        assert.equal(inner.getConfig().hideDockIcon, true);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "hide_dock_icon"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.hideDockIcon, true);
        assert.equal(Object.hasOwn(durable, "hide_dock_icon"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().hideDockIcon, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "hide_dock_icon"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault durably forwards a start-minimized alias tombstone",
    withDb(async (dbPath, database) => {
        const inner = new DrizzleConfigStore(database.connection);
        await inner.setConfig({
            startMinimized: false,
            start_minimized: false
        });

        const secrets = new InMemorySecretStore();
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        const updated = await vaulted.setConfig({
            startMinimized: true,
            start_minimized: undefined
        });

        assert.equal(updated.startMinimized, true);
        assert.equal(Object.hasOwn(updated, "start_minimized"), false);
        assert.equal(inner.getConfig().startMinimized, true);
        assert.equal(
            Object.hasOwn(inner.getConfig(), "start_minimized"),
            false,
            "the inner cached row must not resurrect the retired alias"
        );

        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durable.startMinimized, true);
        assert.equal(Object.hasOwn(durable, "start_minimized"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(restarted.getConfig().startMinimized, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "start_minimized"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "the real Drizzle-backed vault atomically forwards compatibility tombstones with a secret rotation",
    withDb(async (dbPath, database) => {
        new DrizzleConfigStore(database.connection);
        const historicalServerAddress = "  ftp://user:password@legacy.example.test/archive\u0000\n  ";
        const seeded = migrateConfigPayload(
            {
                ...DEFAULT_CONFIG,
                setupState: "complete",
                socket_port: 6543,
                server_address: historicalServerAddress,
                proxy_service: "lan-url",
                start_via_terminal: false,
                useCustomCertificate: true,
                use_custom_certificate: false,
                hide_dock_icon: false,
                start_minimized: false,
                facetime_calling: false,
                enable_private_api: true,
                enable_ft_private_api: true,
                tunnel_provider: "cloudflare",
                auto_caffeinate: true,
                auto_start: true,
                auto_start_method: "launch-agent",
                encrypt_coms: true,
                message_backup_enabled: true,
                message_backup_destination_type: "smb",
                message_backup_folder_path: "/legacy/folder/path",
                message_backup_smb_url: "  //legacy-nas/Backup Folder/  ",
                message_backup_smb_username: "legacy-user",
                message_backup_interval: "hourly",
                message_backup_retain_snapshots: 2,
                acme_email: "legacy@example.com",
                acme_staging: true,
                cloudflare_ddns_enabled: true,
                cloudflare_ddns_record: "  Legacy.Record.EXAMPLE.  ",
                cloudflare_ddns_zone: "  Legacy.Zone.EXAMPLE.  ",
                cloudflare_ddns_proxied: true,
                cloudflare_ddns_interval_seconds: 60,
                rcs_discovery_minutes: 1,
                rcs_reconcile_enabled: true,
                open_findmy_on_startup: true,
                persist_logs: true,
                error_log_ingestion_enabled: true
            },
            "persisted"
        );
        // Keep these historical rows genuinely alias-only. Loading may restore their canonical
        // defaults, but it must not promote any healthy compatibility value into runtime state.
        const aliasOnlySeed = seeded as unknown as Record<string, unknown>;
        delete aliasOnlySeed.serverAddress;
        delete aliasOnlySeed.enablePrivateApi;
        delete aliasOnlySeed.enableFtPrivateApi;
        delete aliasOnlySeed.tunnelProvider;
        delete aliasOnlySeed.autoStart;
        delete aliasOnlySeed.autoStartMethod;
        delete aliasOnlySeed.encryptComs;
        delete aliasOnlySeed.messageBackupEnabled;
        delete aliasOnlySeed.messageBackupDestinationType;
        delete aliasOnlySeed.messageBackupFolderPath;
        delete aliasOnlySeed.messageBackupSmbUrl;
        delete aliasOnlySeed.messageBackupRetainSnapshots;
        delete aliasOnlySeed.cloudflareDdnsZone;
        delete aliasOnlySeed.rcsDiscoveryMinutes;
        delete aliasOnlySeed.rcsReconcileEnabled;
        database.connection.sqlite
            .prepare("UPDATE config SET value = ? WHERE key = 'config'")
            .run(JSON.stringify(seeded));

        const secrets = new InMemorySecretStore();
        const inner = new DrizzleConfigStore(database.connection);
        const vaulted = await VaultedConfigStore.create(inner, secrets, silentLogger);
        assert.equal(vaulted.getConfig().socketPort, 1234);
        assert.equal(vaulted.getConfig().socket_port, 6543);
        assert.equal(inner.getConfig().socketPort, 1234);
        assert.equal(inner.getConfig().socket_port, 6543);
        assert.equal(vaulted.getConfig().serverAddress, "");
        assert.equal(vaulted.getConfig().server_address, historicalServerAddress);
        assert.equal(inner.getConfig().serverAddress, "");
        assert.equal(inner.getConfig().server_address, historicalServerAddress);
        assert.equal(Object.hasOwn(vaulted.getConfig(), "proxyService"), false);
        assert.equal(vaulted.getConfig().proxy_service, "lan-url");
        assert.equal(vaulted.getConfig().start_via_terminal, false);
        assert.equal(vaulted.getConfig().useCustomCertificate, true);
        assert.equal(vaulted.getConfig().use_custom_certificate, false);
        assert.equal(vaulted.getConfig().hide_dock_icon, false);
        assert.equal(vaulted.getConfig().start_minimized, false);
        assert.equal(vaulted.getConfig().facetime_calling, false);
        assert.equal(vaulted.getConfig().enablePrivateApi, false);
        assert.equal(vaulted.getConfig().enable_private_api, true);
        assert.equal(inner.getConfig().enablePrivateApi, false);
        assert.equal(inner.getConfig().enable_private_api, true);
        assert.equal(vaulted.getConfig().enableFtPrivateApi, false);
        assert.equal(vaulted.getConfig().enable_ft_private_api, true);
        assert.equal(inner.getConfig().enableFtPrivateApi, false);
        assert.equal(inner.getConfig().enable_ft_private_api, true);
        assert.equal(vaulted.getConfig().tunnelProvider, "none");
        assert.equal(vaulted.getConfig().tunnel_provider, "cloudflare");
        assert.equal(inner.getConfig().tunnelProvider, "none");
        assert.equal(inner.getConfig().tunnel_provider, "cloudflare");
        assert.equal(vaulted.getConfig().autoCaffeinate, false);
        assert.equal(vaulted.getConfig().auto_caffeinate, true);
        assert.equal(vaulted.getConfig().autoStart, false);
        assert.equal(vaulted.getConfig().autoStartMethod, "unset");
        assert.equal(vaulted.getConfig().auto_start, true);
        assert.equal(vaulted.getConfig().auto_start_method, "launch-agent");
        assert.equal(inner.getConfig().autoStart, false);
        assert.equal(inner.getConfig().autoStartMethod, "unset");
        assert.equal(inner.getConfig().auto_start, true);
        assert.equal(inner.getConfig().auto_start_method, "launch-agent");
        assert.equal(vaulted.getConfig().encryptComs, false);
        assert.equal(vaulted.getConfig().encrypt_coms, true);
        assert.equal(inner.getConfig().encryptComs, false);
        assert.equal(inner.getConfig().encrypt_coms, true);
        assert.equal(vaulted.getConfig().messageBackupEnabled, false);
        assert.equal(vaulted.getConfig().message_backup_enabled, true);
        assert.equal(inner.getConfig().messageBackupEnabled, false);
        assert.equal(inner.getConfig().message_backup_enabled, true);
        assert.equal(vaulted.getConfig().messageBackupDestinationType, "folder");
        assert.equal(vaulted.getConfig().message_backup_destination_type, "smb");
        assert.equal(inner.getConfig().messageBackupDestinationType, "folder");
        assert.equal(inner.getConfig().message_backup_destination_type, "smb");
        assert.equal(vaulted.getConfig().messageBackupFolderPath, "");
        assert.equal(vaulted.getConfig().message_backup_folder_path, "/legacy/folder/path");
        assert.equal(inner.getConfig().messageBackupFolderPath, "");
        assert.equal(inner.getConfig().message_backup_folder_path, "/legacy/folder/path");
        assert.equal(vaulted.getConfig().messageBackupSmbUrl, "");
        assert.equal(vaulted.getConfig().message_backup_smb_url, "  //legacy-nas/Backup Folder/  ");
        assert.equal(inner.getConfig().messageBackupSmbUrl, "");
        assert.equal(inner.getConfig().message_backup_smb_url, "  //legacy-nas/Backup Folder/  ");
        assert.equal(vaulted.getConfig().messageBackupSmbUsername, "");
        assert.equal(vaulted.getConfig().message_backup_smb_username, "legacy-user");
        assert.equal(vaulted.getConfig().messageBackupInterval, "daily");
        assert.equal(vaulted.getConfig().message_backup_interval, "hourly");
        assert.equal(vaulted.getConfig().messageBackupRetainSnapshots, 7);
        assert.equal(vaulted.getConfig().message_backup_retain_snapshots, 2);
        assert.equal(inner.getConfig().messageBackupRetainSnapshots, 7);
        assert.equal(inner.getConfig().message_backup_retain_snapshots, 2);
        assert.equal(vaulted.getConfig().acmeEmail, "");
        assert.equal(vaulted.getConfig().acme_email, "legacy@example.com");
        assert.equal(vaulted.getConfig().acmeStaging, false);
        assert.equal(vaulted.getConfig().acme_staging, true);
        assert.equal(vaulted.getConfig().cloudflareDdnsEnabled, false);
        assert.equal(vaulted.getConfig().cloudflare_ddns_enabled, true);
        assert.equal(vaulted.getConfig().cloudflareDdnsRecord, "");
        assert.equal(vaulted.getConfig().cloudflare_ddns_record, "  Legacy.Record.EXAMPLE.  ");
        assert.equal(vaulted.getConfig().cloudflareDdnsZone, "");
        assert.equal(vaulted.getConfig().cloudflare_ddns_zone, "  Legacy.Zone.EXAMPLE.  ");
        assert.equal(inner.getConfig().cloudflareDdnsZone, "");
        assert.equal(inner.getConfig().cloudflare_ddns_zone, "  Legacy.Zone.EXAMPLE.  ");
        assert.equal(vaulted.getConfig().cloudflareDdnsProxied, false);
        assert.equal(vaulted.getConfig().cloudflare_ddns_proxied, true);
        assert.equal(vaulted.getConfig().cloudflareDdnsIntervalSeconds, 300);
        assert.equal(vaulted.getConfig().cloudflare_ddns_interval_seconds, 60);
        assert.equal(vaulted.getConfig().rcsDiscoveryMinutes, 5);
        assert.equal(vaulted.getConfig().rcs_discovery_minutes, 1);
        assert.equal(inner.getConfig().rcsDiscoveryMinutes, 5);
        assert.equal(inner.getConfig().rcs_discovery_minutes, 1);
        assert.equal(vaulted.getConfig().rcsReconcileEnabled, false);
        assert.equal(vaulted.getConfig().rcs_reconcile_enabled, true);
        assert.equal(inner.getConfig().rcsReconcileEnabled, false);
        assert.equal(inner.getConfig().rcs_reconcile_enabled, true);
        assert.equal(vaulted.getConfig().openFindmyOnStartup, false);
        assert.equal(vaulted.getConfig().open_findmy_on_startup, true);
        assert.equal(vaulted.getConfig().persistLogs, false);
        assert.equal(vaulted.getConfig().persist_logs, true);
        assert.equal(vaulted.getConfig().errorLogIngestionEnabled, false);
        assert.equal(vaulted.getConfig().error_log_ingestion_enabled, true);

        const password = "PROXY_TOMBSTONE_ROTATED_PASSWORD";
        const updated = await vaulted.setConfig({
            password,
            socket_port: undefined,
            server_address: undefined,
            proxy_service: undefined,
            startViaTerminal: true,
            start_via_terminal: undefined,
            useCustomCertificate: undefined,
            use_custom_certificate: undefined,
            hideDockIcon: true,
            hide_dock_icon: undefined,
            startMinimized: true,
            start_minimized: undefined,
            facetimeCalling: true,
            facetime_calling: undefined,
            enablePrivateApi: true,
            enable_private_api: undefined,
            enableFtPrivateApi: true,
            enable_ft_private_api: undefined,
            tunnelProvider: "zrok",
            tunnel_provider: undefined,
            auto_caffeinate: undefined,
            auto_start: undefined,
            autoStartMethod: "login-item",
            auto_start_method: undefined,
            encryptComs: true,
            encrypt_coms: undefined,
            message_backup_enabled: undefined,
            message_backup_destination_type: undefined,
            message_backup_folder_path: undefined,
            message_backup_smb_url: undefined,
            message_backup_smb_username: undefined,
            message_backup_interval: undefined,
            message_backup_retain_snapshots: undefined,
            acme_email: undefined,
            acme_staging: undefined,
            cloudflare_ddns_enabled: undefined,
            cloudflare_ddns_record: undefined,
            cloudflare_ddns_zone: undefined,
            cloudflare_ddns_proxied: undefined,
            cloudflare_ddns_interval_seconds: undefined,
            rcs_discovery_minutes: undefined,
            rcs_reconcile_enabled: undefined,
            open_findmy_on_startup: undefined,
            persist_logs: undefined,
            error_log_ingestion_enabled: undefined
        });
        assert.equal(updated.password, vaulted.getConfig().password, "response carries only the configured marker");
        await assertProtectedPassword(vaulted, inner, password);
        assert.equal(updated.socketPort, 1234);
        assert.equal(Object.hasOwn(updated, "socket_port"), false);
        assert.equal(updated.serverAddress, "");
        assert.equal(Object.hasOwn(updated, "server_address"), false);
        assert.equal(Object.hasOwn(updated, "proxyService"), false);
        assert.equal(Object.hasOwn(updated, "proxy_service"), false);
        assert.equal(updated.startViaTerminal, true);
        assert.equal(Object.hasOwn(updated, "start_via_terminal"), false);
        assert.equal(Object.hasOwn(updated, "useCustomCertificate"), false);
        assert.equal(Object.hasOwn(updated, "use_custom_certificate"), false);
        assert.equal(updated.hideDockIcon, true);
        assert.equal(Object.hasOwn(updated, "hide_dock_icon"), false);
        assert.equal(updated.startMinimized, true);
        assert.equal(Object.hasOwn(updated, "start_minimized"), false);
        assert.equal(updated.facetimeCalling, true);
        assert.equal(Object.hasOwn(updated, "facetime_calling"), false);
        assert.equal(updated.enablePrivateApi, true);
        assert.equal(Object.hasOwn(updated, "enable_private_api"), false);
        assert.equal(updated.enableFtPrivateApi, true);
        assert.equal(Object.hasOwn(updated, "enable_ft_private_api"), false);
        assert.equal(updated.tunnelProvider, "zrok");
        assert.equal(Object.hasOwn(updated, "tunnel_provider"), false);
        assert.equal(updated.autoCaffeinate, false);
        assert.equal(Object.hasOwn(updated, "auto_caffeinate"), false);
        assert.equal(updated.autoStart, false);
        assert.equal(updated.autoStartMethod, "login-item");
        assert.equal(Object.hasOwn(updated, "auto_start"), false);
        assert.equal(Object.hasOwn(updated, "auto_start_method"), false);
        assert.equal(updated.encryptComs, true);
        assert.equal(Object.hasOwn(updated, "encrypt_coms"), false);
        assert.equal(updated.messageBackupEnabled, false);
        assert.equal(Object.hasOwn(updated, "message_backup_enabled"), false);
        assert.equal(updated.messageBackupDestinationType, "folder");
        assert.equal(Object.hasOwn(updated, "message_backup_destination_type"), false);
        assert.equal(updated.messageBackupFolderPath, "");
        assert.equal(Object.hasOwn(updated, "message_backup_folder_path"), false);
        assert.equal(updated.messageBackupSmbUrl, "");
        assert.equal(Object.hasOwn(updated, "message_backup_smb_url"), false);
        assert.equal(updated.messageBackupSmbUsername, "");
        assert.equal(Object.hasOwn(updated, "message_backup_smb_username"), false);
        assert.equal(updated.messageBackupInterval, "daily");
        assert.equal(Object.hasOwn(updated, "message_backup_interval"), false);
        assert.equal(updated.messageBackupRetainSnapshots, 7);
        assert.equal(Object.hasOwn(updated, "message_backup_retain_snapshots"), false);
        assert.equal(updated.acmeEmail, "");
        assert.equal(Object.hasOwn(updated, "acme_email"), false);
        assert.equal(updated.acmeStaging, false);
        assert.equal(Object.hasOwn(updated, "acme_staging"), false);
        assert.equal(updated.cloudflareDdnsEnabled, false);
        assert.equal(Object.hasOwn(updated, "cloudflare_ddns_enabled"), false);
        assert.equal(updated.cloudflareDdnsRecord, "");
        assert.equal(Object.hasOwn(updated, "cloudflare_ddns_record"), false);
        assert.equal(updated.cloudflareDdnsZone, "");
        assert.equal(Object.hasOwn(updated, "cloudflare_ddns_zone"), false);
        assert.equal(updated.cloudflareDdnsProxied, false);
        assert.equal(Object.hasOwn(updated, "cloudflare_ddns_proxied"), false);
        assert.equal(updated.cloudflareDdnsIntervalSeconds, 300);
        assert.equal(Object.hasOwn(updated, "cloudflare_ddns_interval_seconds"), false);
        assert.equal(updated.rcsDiscoveryMinutes, 5);
        assert.equal(Object.hasOwn(updated, "rcs_discovery_minutes"), false);
        assert.equal(updated.rcsReconcileEnabled, false);
        assert.equal(Object.hasOwn(updated, "rcs_reconcile_enabled"), false);
        assert.equal(updated.openFindmyOnStartup, false);
        assert.equal(Object.hasOwn(updated, "open_findmy_on_startup"), false);
        assert.equal(updated.persistLogs, false);
        assert.equal(Object.hasOwn(updated, "persist_logs"), false);
        assert.equal(updated.errorLogIngestionEnabled, false);
        assert.equal(Object.hasOwn(updated, "error_log_ingestion_enabled"), false);
        assert.equal(inner.getConfig().password, "", "the password is redacted in the same inner commit");
        assert.equal(inner.getConfig().socketPort, 1234);
        assert.equal(Object.hasOwn(inner.getConfig(), "socket_port"), false);
        assert.equal(inner.getConfig().serverAddress, "");
        assert.equal(Object.hasOwn(inner.getConfig(), "server_address"), false);
        assert.equal(inner.getConfig().startViaTerminal, true);
        assert.equal(Object.hasOwn(inner.getConfig(), "start_via_terminal"), false);
        assert.equal(Object.hasOwn(inner.getConfig(), "useCustomCertificate"), false);
        assert.equal(Object.hasOwn(inner.getConfig(), "use_custom_certificate"), false);
        assert.equal(inner.getConfig().hideDockIcon, true);
        assert.equal(Object.hasOwn(inner.getConfig(), "hide_dock_icon"), false);
        assert.equal(inner.getConfig().startMinimized, true);
        assert.equal(Object.hasOwn(inner.getConfig(), "start_minimized"), false);
        assert.equal(inner.getConfig().facetimeCalling, true);
        assert.equal(Object.hasOwn(inner.getConfig(), "facetime_calling"), false);
        assert.equal(inner.getConfig().enablePrivateApi, true);
        assert.equal(Object.hasOwn(inner.getConfig(), "enable_private_api"), false);
        assert.equal(inner.getConfig().enableFtPrivateApi, true);
        assert.equal(Object.hasOwn(inner.getConfig(), "enable_ft_private_api"), false);
        assert.equal(inner.getConfig().tunnelProvider, "zrok");
        assert.equal(Object.hasOwn(inner.getConfig(), "tunnel_provider"), false);
        assert.equal(inner.getConfig().autoCaffeinate, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "auto_caffeinate"), false);
        assert.equal(inner.getConfig().autoStart, false);
        assert.equal(inner.getConfig().autoStartMethod, "login-item");
        assert.equal(Object.hasOwn(inner.getConfig(), "auto_start"), false);
        assert.equal(Object.hasOwn(inner.getConfig(), "auto_start_method"), false);
        assert.equal(inner.getConfig().encryptComs, true);
        assert.equal(Object.hasOwn(inner.getConfig(), "encrypt_coms"), false);
        assert.equal(inner.getConfig().messageBackupEnabled, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "message_backup_enabled"), false);
        assert.equal(inner.getConfig().messageBackupDestinationType, "folder");
        assert.equal(Object.hasOwn(inner.getConfig(), "message_backup_destination_type"), false);
        assert.equal(inner.getConfig().messageBackupFolderPath, "");
        assert.equal(Object.hasOwn(inner.getConfig(), "message_backup_folder_path"), false);
        assert.equal(inner.getConfig().messageBackupSmbUrl, "");
        assert.equal(Object.hasOwn(inner.getConfig(), "message_backup_smb_url"), false);
        assert.equal(inner.getConfig().messageBackupSmbUsername, "");
        assert.equal(Object.hasOwn(inner.getConfig(), "message_backup_smb_username"), false);
        assert.equal(inner.getConfig().messageBackupInterval, "daily");
        assert.equal(Object.hasOwn(inner.getConfig(), "message_backup_interval"), false);
        assert.equal(inner.getConfig().messageBackupRetainSnapshots, 7);
        assert.equal(Object.hasOwn(inner.getConfig(), "message_backup_retain_snapshots"), false);
        assert.equal(inner.getConfig().acmeEmail, "");
        assert.equal(Object.hasOwn(inner.getConfig(), "acme_email"), false);
        assert.equal(inner.getConfig().acmeStaging, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "acme_staging"), false);
        assert.equal(inner.getConfig().cloudflareDdnsEnabled, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "cloudflare_ddns_enabled"), false);
        assert.equal(inner.getConfig().cloudflareDdnsRecord, "");
        assert.equal(Object.hasOwn(inner.getConfig(), "cloudflare_ddns_record"), false);
        assert.equal(inner.getConfig().cloudflareDdnsZone, "");
        assert.equal(Object.hasOwn(inner.getConfig(), "cloudflare_ddns_zone"), false);
        assert.equal(inner.getConfig().cloudflareDdnsProxied, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "cloudflare_ddns_proxied"), false);
        assert.equal(inner.getConfig().cloudflareDdnsIntervalSeconds, 300);
        assert.equal(Object.hasOwn(inner.getConfig(), "cloudflare_ddns_interval_seconds"), false);
        assert.equal(inner.getConfig().rcsDiscoveryMinutes, 5);
        assert.equal(Object.hasOwn(inner.getConfig(), "rcs_discovery_minutes"), false);
        assert.equal(inner.getConfig().rcsReconcileEnabled, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "rcs_reconcile_enabled"), false);
        assert.equal(inner.getConfig().openFindmyOnStartup, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "open_findmy_on_startup"), false);
        assert.equal(inner.getConfig().persistLogs, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "persist_logs"), false);
        assert.equal(inner.getConfig().errorLogIngestionEnabled, false);
        assert.equal(Object.hasOwn(inner.getConfig(), "error_log_ingestion_enabled"), false);
        assert.equal(inner.getSecretsBlob().password, undefined, "password is stored only as a one-way verifier");
        assert.equal(
            JSON.stringify(inner.getSecretsBlob()).includes(password),
            false,
            "the encrypted envelope contains no plaintext password"
        );
        const durableRaw = (
            database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                value: string;
            }
        ).value;
        const durable = JSON.parse(durableRaw) as Record<string, unknown>;
        assert.equal(durableRaw.includes(password), false, "the rotated password does not enter the config row");
        assert.equal(durable.socketPort, 1234);
        assert.equal(Object.hasOwn(durable, "socket_port"), false);
        assert.equal(durable.serverAddress, "");
        assert.equal(Object.hasOwn(durable, "server_address"), false);
        assert.equal(Object.hasOwn(durable, "proxyService"), false);
        assert.equal(Object.hasOwn(durable, "proxy_service"), false, "the inner row retires the alias too");
        assert.equal(durable.startViaTerminal, true);
        assert.equal(Object.hasOwn(durable, "start_via_terminal"), false);
        assert.equal(Object.hasOwn(durable, "useCustomCertificate"), false);
        assert.equal(Object.hasOwn(durable, "use_custom_certificate"), false);
        assert.equal(durable.hideDockIcon, true);
        assert.equal(Object.hasOwn(durable, "hide_dock_icon"), false);
        assert.equal(durable.startMinimized, true);
        assert.equal(Object.hasOwn(durable, "start_minimized"), false);
        assert.equal(durable.facetimeCalling, true);
        assert.equal(Object.hasOwn(durable, "facetime_calling"), false);
        assert.equal(durable.enablePrivateApi, true);
        assert.equal(Object.hasOwn(durable, "enable_private_api"), false);
        assert.equal(durable.enableFtPrivateApi, true);
        assert.equal(Object.hasOwn(durable, "enable_ft_private_api"), false);
        assert.equal(durable.tunnelProvider, "zrok");
        assert.equal(Object.hasOwn(durable, "tunnel_provider"), false);
        assert.equal(durable.autoCaffeinate, false);
        assert.equal(Object.hasOwn(durable, "auto_caffeinate"), false);
        assert.equal(durable.autoStart, false);
        assert.equal(durable.autoStartMethod, "login-item");
        assert.equal(Object.hasOwn(durable, "auto_start"), false);
        assert.equal(Object.hasOwn(durable, "auto_start_method"), false);
        assert.equal(durable.encryptComs, true);
        assert.equal(Object.hasOwn(durable, "encrypt_coms"), false);
        assert.equal(durable.messageBackupEnabled, false);
        assert.equal(Object.hasOwn(durable, "message_backup_enabled"), false);
        assert.equal(durable.messageBackupDestinationType, "folder");
        assert.equal(Object.hasOwn(durable, "message_backup_destination_type"), false);
        assert.equal(durable.messageBackupFolderPath, "");
        assert.equal(Object.hasOwn(durable, "message_backup_folder_path"), false);
        assert.equal(durable.messageBackupSmbUrl, "");
        assert.equal(Object.hasOwn(durable, "message_backup_smb_url"), false);
        assert.equal(durable.messageBackupSmbUsername, "");
        assert.equal(Object.hasOwn(durable, "message_backup_smb_username"), false);
        assert.equal(durable.messageBackupInterval, "daily");
        assert.equal(Object.hasOwn(durable, "message_backup_interval"), false);
        assert.equal(durable.messageBackupRetainSnapshots, 7);
        assert.equal(Object.hasOwn(durable, "message_backup_retain_snapshots"), false);
        assert.equal(durable.acmeEmail, "");
        assert.equal(Object.hasOwn(durable, "acme_email"), false);
        assert.equal(durable.acmeStaging, false);
        assert.equal(Object.hasOwn(durable, "acme_staging"), false);
        assert.equal(durable.cloudflareDdnsEnabled, false);
        assert.equal(Object.hasOwn(durable, "cloudflare_ddns_enabled"), false);
        assert.equal(durable.cloudflareDdnsRecord, "");
        assert.equal(Object.hasOwn(durable, "cloudflare_ddns_record"), false);
        assert.equal(durable.cloudflareDdnsZone, "");
        assert.equal(Object.hasOwn(durable, "cloudflare_ddns_zone"), false);
        assert.equal(durable.cloudflareDdnsProxied, false);
        assert.equal(Object.hasOwn(durable, "cloudflare_ddns_proxied"), false);
        assert.equal(durable.cloudflareDdnsIntervalSeconds, 300);
        assert.equal(Object.hasOwn(durable, "cloudflare_ddns_interval_seconds"), false);
        assert.equal(durable.rcsDiscoveryMinutes, 5);
        assert.equal(Object.hasOwn(durable, "rcs_discovery_minutes"), false);
        assert.equal(durable.rcsReconcileEnabled, false);
        assert.equal(Object.hasOwn(durable, "rcs_reconcile_enabled"), false);
        assert.equal(durable.openFindmyOnStartup, false);
        assert.equal(Object.hasOwn(durable, "open_findmy_on_startup"), false);
        assert.equal(durable.persistLogs, false);
        assert.equal(Object.hasOwn(durable, "persist_logs"), false);
        assert.equal(durable.errorLogIngestionEnabled, false);
        assert.equal(Object.hasOwn(durable, "error_log_ingestion_enabled"), false);

        const restarted = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        await assertProtectedPassword(restarted, inner, password);
        assert.equal(restarted.getConfig().socketPort, 1234);
        assert.equal(Object.hasOwn(restarted.getConfig(), "socket_port"), false);
        assert.equal(restarted.getConfig().serverAddress, "");
        assert.equal(Object.hasOwn(restarted.getConfig(), "server_address"), false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "proxyService"), false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "proxy_service"), false);
        assert.equal(restarted.getConfig().startViaTerminal, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "start_via_terminal"), false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "useCustomCertificate"), false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "use_custom_certificate"), false);
        assert.equal(restarted.getConfig().hideDockIcon, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "hide_dock_icon"), false);
        assert.equal(restarted.getConfig().startMinimized, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "start_minimized"), false);
        assert.equal(restarted.getConfig().facetimeCalling, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "facetime_calling"), false);
        assert.equal(restarted.getConfig().enablePrivateApi, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "enable_private_api"), false);
        assert.equal(restarted.getConfig().enableFtPrivateApi, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "enable_ft_private_api"), false);
        assert.equal(restarted.getConfig().tunnelProvider, "zrok");
        assert.equal(Object.hasOwn(restarted.getConfig(), "tunnel_provider"), false);
        assert.equal(restarted.getConfig().autoCaffeinate, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "auto_caffeinate"), false);
        assert.equal(restarted.getConfig().autoStart, false);
        assert.equal(restarted.getConfig().autoStartMethod, "login-item");
        assert.equal(Object.hasOwn(restarted.getConfig(), "auto_start"), false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "auto_start_method"), false);
        assert.equal(restarted.getConfig().encryptComs, true);
        assert.equal(Object.hasOwn(restarted.getConfig(), "encrypt_coms"), false);
        assert.equal(restarted.getConfig().messageBackupEnabled, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "message_backup_enabled"), false);
        assert.equal(restarted.getConfig().messageBackupDestinationType, "folder");
        assert.equal(Object.hasOwn(restarted.getConfig(), "message_backup_destination_type"), false);
        assert.equal(restarted.getConfig().messageBackupFolderPath, "");
        assert.equal(Object.hasOwn(restarted.getConfig(), "message_backup_folder_path"), false);
        assert.equal(restarted.getConfig().messageBackupSmbUrl, "");
        assert.equal(Object.hasOwn(restarted.getConfig(), "message_backup_smb_url"), false);
        assert.equal(restarted.getConfig().messageBackupSmbUsername, "");
        assert.equal(Object.hasOwn(restarted.getConfig(), "message_backup_smb_username"), false);
        assert.equal(restarted.getConfig().messageBackupInterval, "daily");
        assert.equal(Object.hasOwn(restarted.getConfig(), "message_backup_interval"), false);
        assert.equal(restarted.getConfig().messageBackupRetainSnapshots, 7);
        assert.equal(Object.hasOwn(restarted.getConfig(), "message_backup_retain_snapshots"), false);
        assert.equal(restarted.getConfig().acmeEmail, "");
        assert.equal(Object.hasOwn(restarted.getConfig(), "acme_email"), false);
        assert.equal(restarted.getConfig().acmeStaging, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "acme_staging"), false);
        assert.equal(restarted.getConfig().cloudflareDdnsEnabled, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_enabled"), false);
        assert.equal(restarted.getConfig().cloudflareDdnsRecord, "");
        assert.equal(Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_record"), false);
        assert.equal(restarted.getConfig().cloudflareDdnsZone, "");
        assert.equal(Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_zone"), false);
        assert.equal(restarted.getConfig().cloudflareDdnsProxied, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_proxied"), false);
        assert.equal(restarted.getConfig().cloudflareDdnsIntervalSeconds, 300);
        assert.equal(Object.hasOwn(restarted.getConfig(), "cloudflare_ddns_interval_seconds"), false);
        assert.equal(restarted.getConfig().rcsDiscoveryMinutes, 5);
        assert.equal(Object.hasOwn(restarted.getConfig(), "rcs_discovery_minutes"), false);
        assert.equal(restarted.getConfig().rcsReconcileEnabled, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "rcs_reconcile_enabled"), false);
        assert.equal(restarted.getConfig().openFindmyOnStartup, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "open_findmy_on_startup"), false);
        assert.equal(restarted.getConfig().persistLogs, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "persist_logs"), false);
        assert.equal(restarted.getConfig().errorLogIngestionEnabled, false);
        assert.equal(Object.hasOwn(restarted.getConfig(), "error_log_ingestion_enabled"), false);
        assert.equal(
            (
                database.connection.sqlite.prepare("SELECT value FROM config WHERE key = 'config'").get() as {
                    value: string;
                }
            ).value,
            durableRaw,
            "restart leaves the tombstoned row byte-stable"
        );
        void dbPath;
    })
);

test(
    "a real Drizzle vault retries interrupted physical plaintext purging",
    withDb(async (dbPath, database) => {
        let compactionAttempts = 0;
        class FailFirstCompactionStore extends DrizzleConfigStore {
            override async compact(): Promise<void> {
                compactionAttempts += 1;
                if (compactionAttempts === 1) throw new Error("simulated process interruption");
                return super.compact();
            }
        }

        const secret = `PURGE_RETRY_SECRET_${"R".repeat(50_000)}`;
        const secrets = new InMemorySecretStore();
        const firstInner = new FailFirstCompactionStore(database.connection);
        await firstInner.setConfig({ messageBackupSmbPassword: secret });
        const first = await VaultedConfigStore.create(firstInner, secrets, silentLogger);
        assert.equal(first.getConfig().messageBackupSmbPassword, secret);
        assert.equal(firstInner.getConfig().messageBackupSmbPassword, "");
        assert.equal(compactionAttempts, 1);
        assert.ok(Object.keys(firstInner.getSecretsBlob()).some(key => key.includes("plaintext_purge_pending")));

        const secretExistsOnDisk = (): boolean =>
            [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].some(file => {
                try {
                    return fs.readFileSync(file).includes("PURGE_RETRY_SECRET_");
                } catch {
                    return false;
                }
            });
        assert.equal(secretExistsOnDisk(), true, "failed compaction leaves bytes for the durable retry");

        const restarted = await VaultedConfigStore.create(
            new FailFirstCompactionStore(database.connection),
            secrets,
            silentLogger
        );
        assert.equal(compactionAttempts, 2);
        assert.equal(restarted.getConfig().messageBackupSmbPassword, secret);
        assert.ok(!Object.keys(firstInner.getSecretsBlob()).some(key => key.includes("plaintext_purge_pending")));
        assert.equal(secretExistsOnDisk(), false, "startup retry removes plaintext from DB, WAL, and SHM");
    })
);

test(
    "the real Drizzle-backed vault strips a restored retired Zrok token from all three rows and purges it in one start",
    withDb(async (dbPath, database) => {
        const sqlite = database.connection.sqlite;
        const canaries = [
            "RESTORED_ZROK_CONFIG_CANONICAL_CANARY",
            "RESTORED_ZROK_CONFIG_ALIAS_CANARY",
            "RESTORED_ZROK_ENVELOPE_CANONICAL_CANARY",
            "RESTORED_ZROK_ENVELOPE_ALIAS_CANARY",
            "RESTORED_ZROK_QUARANTINE_CANARY"
        ] as const;
        const writeRow = (key: string, value: unknown): void => {
            sqlite
                .prepare(
                    "INSERT INTO config (key, value) VALUES (?, ?) " +
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                )
                .run(key, JSON.stringify(value));
        };
        const readRow = (key: string): unknown => {
            const row = sqlite.prepare("SELECT value FROM config WHERE key = ?").get(key) as
                | { value: string }
                | undefined;
            return row === undefined ? undefined : JSON.parse(row.value);
        };
        const totalChanges = (): number =>
            (sqlite.prepare("SELECT total_changes() AS value").get() as { value: number }).value;
        writeRow("config", {
            ...DEFAULT_CONFIG,
            setupState: "complete",
            zrokToken: canaries[0],
            zrok_token: canaries[1]
        });
        writeRow("secrets", { zrokToken: `v1.${canaries[2]}`, zrok_token: `v1.${canaries[3]}` });
        writeRow(CONFIG_UNKNOWN_QUARANTINE_KEY, {
            formatVersion: 1,
            fields: { keptFutureField: { kept: true }, zrokToken: canaries[4] }
        });

        class LockedRecordingKeychain extends InMemorySecretStore {
            readonly reads: string[] = [];

            constructor() {
                super(false);
            }

            override async get(account: string): Promise<string | null> {
                this.reads.push(account);
                return super.get(account);
            }
        }
        const keychain = new LockedRecordingKeychain();
        const logLines: string[] = [];
        const logger = createConsoleLogger("restored-retired-zrok-test", {
            level: "trace",
            sink: (_level, line) => logLines.push(line)
        });

        await VaultedConfigStore.create(new DrizzleConfigStore(database.connection), keychain, logger);

        const config = readRow("config") as Record<string, unknown>;
        assert.equal(Object.hasOwn(config, "zrokToken"), false);
        assert.equal(Object.hasOwn(config, "zrok_token"), false);
        assert.deepEqual(readRow("secrets"), {}, "both envelopes and the purge marker are gone");
        assert.deepEqual(readRow(CONFIG_UNKNOWN_QUARANTINE_KEY), {
            formatVersion: 1,
            fields: { keptFutureField: { kept: true } }
        });
        const onDisk = (canary: string): boolean =>
            [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].some(file => {
                try {
                    return fs.readFileSync(file).includes(canary);
                } catch {
                    return false;
                }
            });
        for (const canary of canaries) {
            assert.equal(onDisk(canary), false, `${canary} is purged from the database, WAL and SHM`);
        }
        assert.deepEqual(keychain.reads, [], "the locked Keychain is never read");
        assert.ok(logLines.some(line => line.includes("config vault plaintext purge completed")));

        const changesBefore = totalChanges();
        await VaultedConfigStore.create(new DrizzleConfigStore(database.connection), keychain, logger);
        assert.equal(totalChanges(), changesBefore, "a second start writes nothing");
    })
);

test(
    "PUSH-CRYPTO-01D keeps a lost rotation acknowledgement exact after a full store restart",
    withDb(async (dbPath, database) => {
        const secrets = new InMemorySecretStore();
        let clock = 1_000;
        const buildRegistry = (configStore: VaultedConfigStore, deviceCredentials: DeviceCredentialStore) =>
            new OperationRegistry().registerAll(
                buildCoreOperations({
                    configStore,
                    configService: {
                        snapshot: () => ({
                            authority: {
                                generation: deviceCredentials.serverInstallationId(),
                                revision: 0
                            },
                            config: structuredClone(configStore.getConfig())
                        })
                    },
                    deviceCredentials,
                    version: "9.9.9",
                    now: () => clock
                })
            );
        const invoke = (
            registry: OperationRegistry,
            deviceCredentials: DeviceCredentialStore,
            principal: DeviceAuthPrincipal,
            input: unknown
        ) => {
            const operation = registry.get("register-device");
            assert.ok(operation);
            return executeOperation(
                operation,
                { input, principal },
                { logger: silentLogger },
                { password: "unused-compatibility-password", deviceCredentials }
            );
        };

        const firstStore = await VaultedConfigStore.create(
            new DrizzleConfigStore(database.connection),
            secrets,
            silentLogger
        );
        const firstCredentials = new DeviceCredentialStore(database.connection, () => clock);
        const issued = firstCredentials.issue("Rotation phone", ["push:self"]);
        const principal: DeviceAuthPrincipal = {
            kind: "device",
            credentialId: issued.credential.id,
            deviceId: issued.credential.deviceId,
            scopes: issued.credential.scopes
        };
        const serverInstallationId = firstCredentials.serverInstallationId();
        const firstRegistry = buildRegistry(firstStore, firstCredentials);
        const initialKey = Buffer.alloc(32, 0x31).toString("base64url");
        const rotatedKey = Buffer.alloc(32, 0x32).toString("base64url");
        const rotationId = "40000000-0000-4000-8000-000000000004";
        const baseInput = {
            name: "Rotation phone",
            provider: "fcm",
            token: "restart-rotation-target"
        } as const;
        assert.deepEqual(
            await invoke(firstRegistry, firstCredentials, principal, {
                ...baseInput,
                pushEncryption: { type: FCM_PUSH_ENCRYPTION_TYPE_V3, key: initialKey }
            }),
            {
                status: 200,
                message: "Success",
                data: {
                    id: principal.deviceId,
                    pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
                    pushEncryptionIdentity: {
                        serverInstallationId,
                        principalId: principal.credentialId,
                        deviceId: principal.deviceId
                    },
                    pushEncryptionKeyVersion: 1
                }
            }
        );

        const rotationInput = {
            ...baseInput,
            pushEncryption: {
                type: FCM_PUSH_ENCRYPTION_TYPE_V3,
                key: rotatedKey,
                rotation: { id: rotationId, previousKeyVersion: 1 }
            }
        } as const;
        const originalExpiry = clock + FCM_PUSH_KEY_ROTATION_OVERLAP_MS;
        const rotationAcknowledgement = {
            status: 200,
            message: "Success",
            data: {
                id: principal.deviceId,
                pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
                pushEncryptionIdentity: {
                    serverInstallationId,
                    principalId: principal.credentialId,
                    deviceId: principal.deviceId
                },
                pushEncryptionKeyVersion: 2,
                pushEncryptionRotationId: rotationId,
                pushEncryptionPreviousKeyExpiresAt: originalExpiry
            }
        } as const;
        assert.deepEqual(
            await invoke(firstRegistry, firstCredentials, principal, rotationInput),
            rotationAcknowledgement
        );

        database.close();
        clock = originalExpiry + 7 * 24 * 60 * 60 * 1_000;
        assert.ok(clock > originalExpiry, "the lost acknowledgement retry is deliberately later than the overlap");
        const restartedDatabase = new TestApplicationDatabase(dbPath);
        try {
            const restartedStore = await VaultedConfigStore.create(
                new DrizzleConfigStore(restartedDatabase.connection),
                secrets,
                silentLogger
            );
            const restartedCredentials = new DeviceCredentialStore(restartedDatabase.connection, () => clock);
            assert.equal(restartedCredentials.serverInstallationId(), serverInstallationId);
            const restartedRegistry = buildRegistry(restartedStore, restartedCredentials);

            assert.deepEqual(
                await invoke(restartedRegistry, restartedCredentials, principal, rotationInput),
                rotationAcknowledgement,
                "the restarted server returns the original persisted pair instead of extending its overlap"
            );
            assert.deepEqual(await restartedStore.listDevices(), [
                {
                    id: principal.deviceId,
                    name: "Rotation phone",
                    provider: "fcm",
                    token: "restart-rotation-target",
                    createdAt: 1_000,
                    lastActiveAt: clock,
                    pushEncryptionKey: rotatedKey,
                    pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
                    pushEncryptionKeyVersion: 2,
                    pushEncryptionRotationId: rotationId,
                    pushEncryptionPreviousKeyExpiresAt: originalExpiry
                }
            ]);
        } finally {
            restartedDatabase.close();
        }
    })
);

test(
    "Drizzle device reads isolate malformed persisted rows without suppressing valid devices",
    withDb(async (dbPath, database) => {
        const store = new DrizzleConfigStore(database.connection);
        const webPushKey = createECDH("prime256v1");
        webPushKey.generateKeys();
        const p256dh = webPushKey.getPublicKey().toString("base64url");
        const auth = randomBytes(16).toString("base64url");
        const endpoint = "https://push.example.com/subscription/valid";

        await store.upsertDevice({
            id: "valid-fcm",
            name: "Valid FCM",
            provider: "fcm",
            token: "valid-token",
            createdAt: 100,
            pushEncryptionKeyVersion: 2,
            pushEncryptionRotationId: "90000000-0000-4000-8000-000000000009",
            pushEncryptionPreviousKeyExpiresAt: 86_701_000
        });
        await store.upsertDevice({
            id: "valid-webpush",
            name: "Valid Web Push",
            provider: "webpush",
            subscription: { endpoint, keys: { p256dh, auth } },
            createdAt: 200,
            lastActiveAt: 201
        });

        const rawRows = [
            [
                "additive-fcm",
                "Additive FCM",
                "fcm",
                JSON.stringify({ token: "raw-token", ignored: "canary" }),
                300,
                null
            ],
            [
                "additive-webpush",
                "Additive Web Push",
                "webpush",
                JSON.stringify({
                    subscription: { endpoint, keys: { p256dh, auth, ignored: "canary" }, ignored: "canary" },
                    ignored: "canary"
                }),
                400,
                null
            ],
            ["invalid-json", "Invalid JSON", "fcm", "not-json", 500, null],
            ["invalid-fcm-shape", "Invalid FCM shape", "fcm", JSON.stringify({ token: 123 }), 600, null],
            [
                "invalid-webpush-endpoint",
                "Invalid Web Push endpoint",
                "webpush",
                JSON.stringify({ subscription: { endpoint: "http://127.0.0.1/push", keys: { p256dh, auth } } }),
                700,
                null
            ],
            [
                "invalid-webpush-key",
                "Invalid Web Push key",
                "webpush",
                JSON.stringify({ subscription: { endpoint, keys: { p256dh: "not-a-key", auth } } }),
                800,
                null
            ],
            ["", "Empty ID", "fcm", JSON.stringify({ token: "valid-token" }), 900, null],
            ["i".repeat(257), "Oversized ID", "fcm", JSON.stringify({ token: "valid-token" }), 901, null],
            ["empty-name", "", "fcm", JSON.stringify({ token: "valid-token" }), 902, null],
            ["oversized-name", "n".repeat(257), "fcm", JSON.stringify({ token: "valid-token" }), 903, null],
            ["blob-name", Buffer.from("not-a-string"), "fcm", JSON.stringify({ token: "valid-token" }), 904, null],
            ["negative-created", "Negative timestamp", "fcm", JSON.stringify({ token: "valid-token" }), -1, null],
            [
                "unsafe-created",
                "Unsafe timestamp",
                "fcm",
                JSON.stringify({ token: "valid-token" }),
                Number.MAX_SAFE_INTEGER + 1,
                null
            ],
            ["fractional-active", "Fractional timestamp", "fcm", JSON.stringify({ token: "valid-token" }), 905, 1.5],
            [
                "oversized-registration",
                "Oversized registration",
                "fcm",
                JSON.stringify({ token: "valid-token", padding: "p".repeat(32 * 1_024) }),
                906,
                null
            ],
            ["legacy", "Legacy provider", "unifiedpush", "obsolete-not-json", 907, null]
        ] as const;

        const raw = new Database(dbPath);
        try {
            const insert = raw.prepare(
                "INSERT INTO devices (id, name, provider, registration, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)"
            );
            for (const row of rawRows) insert.run(...row);
        } finally {
            raw.close();
        }

        const listed = (await store.listDevices()).sort((left, right) => left.id.localeCompare(right.id));
        assert.deepEqual(listed, [
            {
                id: "additive-fcm",
                name: "Additive FCM",
                provider: "fcm",
                token: "raw-token",
                createdAt: 300,
                lastActiveAt: undefined
            },
            {
                id: "additive-webpush",
                name: "Additive Web Push",
                provider: "webpush",
                subscription: { endpoint, keys: { p256dh, auth } },
                createdAt: 400,
                lastActiveAt: undefined
            },
            {
                id: "empty-name",
                name: "",
                provider: "fcm",
                token: "valid-token",
                createdAt: 902,
                lastActiveAt: undefined
            },
            {
                id: "oversized-name",
                name: "n".repeat(257),
                provider: "fcm",
                token: "valid-token",
                createdAt: 903,
                lastActiveAt: undefined
            },
            {
                id: "valid-fcm",
                name: "Valid FCM",
                provider: "fcm",
                token: "valid-token",
                createdAt: 100,
                lastActiveAt: undefined,
                pushEncryptionKeyVersion: 2,
                pushEncryptionRotationId: "90000000-0000-4000-8000-000000000009",
                pushEncryptionPreviousKeyExpiresAt: 86_701_000
            },
            {
                id: "valid-webpush",
                name: "Valid Web Push",
                provider: "webpush",
                subscription: { endpoint, keys: { p256dh, auth } },
                createdAt: 200,
                lastActiveAt: 201
            }
        ]);

        assert.equal(await store.purgeDevices(), rawRows.length + 2, "malformed hidden rows remain purgeable");
    })
);

test(
    "purgeDevices removes supported and hidden legacy-provider rows",
    withDb(async (dbPath, database) => {
        const store = new DrizzleConfigStore(database.connection);
        await store.upsertDevice({
            id: "current",
            name: "Current phone",
            provider: "fcm",
            token: "token",
            createdAt: 100
        });

        const raw = new Database(dbPath);
        try {
            raw.prepare(
                "INSERT INTO devices (id, name, provider, registration, created_at) VALUES (?, ?, ?, ?, ?)"
            ).run("legacy", "Old phone", "unifiedpush", "obsolete-not-json", 50);
        } finally {
            raw.close();
        }

        assert.equal((await store.listDevices()).length, 1, "legacy providers stay hidden from normal reads");
        assert.equal(await store.purgeDevices(), 2, "purge reports every persisted row");

        const verify = new Database(dbPath, { readonly: true });
        try {
            const row = verify.prepare("SELECT COUNT(*) AS count FROM devices").get() as { count: number };
            assert.equal(row.count, 0);
        } finally {
            verify.close();
        }
    })
);
