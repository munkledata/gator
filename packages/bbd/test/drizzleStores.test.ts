import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { DrizzleWebhookStore } from "../src/webhooks/DrizzleWebhookStore";
import { DrizzleScheduledMessageStore } from "../src/scheduled/DrizzleScheduledMessageStore";
import { DrizzleBackupStore } from "../src/backups/DrizzleBackupStore";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";

// Each store owns its own better-sqlite3 connection + table (new Database(dbPath)),
// so every test gets a fresh temp dir with one DB file. withDb hands the callback the
// file path so a test can also open a second store (persistence) or a raw connection
// (to prove ordering) on the SAME file.
function withDb(fn: (dbPath: string) => Promise<void> | void): () => Promise<void> {
    return async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-drizzle-"));
        try {
            await fn(path.join(dir, "store.db"));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
}

// ---------------------------------------------------------------------------
// DrizzleWebhookStore
// ---------------------------------------------------------------------------

test(
    "webhook create round-trips through list with a generated id + createdAt",
    withDb(async dbPath => {
        const store = new DrizzleWebhookStore(dbPath);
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
    "webhook data survives reopening a new store on the same dbPath (the whole point of the Drizzle variant)",
    withDb(async dbPath => {
        const first = new DrizzleWebhookStore(dbPath);
        const created = await first.create({ url: "https://persist.example.com", events: ["typing-indicator"], secret: "sh" });

        const second = new DrizzleWebhookStore(dbPath);
        const listed = await second.list();
        assert.equal(listed.length, 1);
        assert.deepEqual(listed[0], created, "a brand-new store instance reads the persisted row");
    })
);

test(
    "webhook delete returns true for a known id and false for an unknown id",
    withDb(async dbPath => {
        const store = new DrizzleWebhookStore(dbPath);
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
    withDb(async dbPath => {
        const store = new DrizzleWebhookStore(dbPath);
        const events = ["new-message", "updated-message", "typing-indicator", "*"];
        const created = await store.create({ url: "https://ev.example.com", events });

        // Re-open to force a real JSON.parse of the persisted `events` TEXT column.
        const reopened = new DrizzleWebhookStore(dbPath);
        const [row] = await reopened.list();
        assert.deepEqual(row!.events, events, "every event name (and '*') survives serialize/parse in order");
    })
);

test(
    "webhook with an empty events[] is normalized to ['*'] and persists that way",
    withDb(async dbPath => {
        const store = new DrizzleWebhookStore(dbPath);
        const created = await store.create({ url: "https://empty.example.com", events: [] });
        assert.deepEqual(created.events, ["*"], "empty filter means 'all events'");

        const reopened = new DrizzleWebhookStore(dbPath);
        assert.deepEqual((await reopened.list())[0]!.events, ["*"]);
    })
);

test(
    "webhook secret is present when given and absent (not null) when omitted",
    withDb(async dbPath => {
        const store = new DrizzleWebhookStore(dbPath);
        const withSecret = await store.create({ url: "https://s.example.com", events: ["*"], secret: "topsecret" });
        const noSecret = await store.create({ url: "https://n.example.com", events: ["*"] });

        assert.equal(withSecret.secret, "topsecret");
        assert.equal("secret" in noSecret, false, "an omitted secret is not a key on the object (not secret: null)");

        // Persisted form: stored as NULL, read back as an absent key.
        const reopened = new DrizzleWebhookStore(dbPath);
        const rows = await reopened.list();
        const s = rows.find(r => r.url === "https://s.example.com")!;
        const n = rows.find(r => r.url === "https://n.example.com")!;
        assert.equal(s.secret, "topsecret", "secret round-trips");
        assert.equal("secret" in n, false, "null secret column round-trips as an absent key");
    })
);

test(
    "webhook update patches in place: id + createdAt preserved, secret kept unless changed",
    withDb(async dbPath => {
        const store = new DrizzleWebhookStore(dbPath);
        const created = await store.create({ url: "https://a.example.com", events: ["new-message"], secret: "sig-1" });

        // Patch url + events, leave secret untouched → id/createdAt/secret all preserved.
        const updated = await store.update(created.id, { url: "https://b.example.com", events: ["read"] });
        assert.equal(updated!.id, created.id, "id preserved (not a delete+recreate)");
        assert.equal(updated!.createdAt, created.createdAt, "createdAt preserved");
        assert.equal(updated!.url, "https://b.example.com");
        assert.deepEqual(updated!.events, ["read"]);
        assert.equal(updated!.secret, "sig-1", "an edit that omits secret keeps the existing one");

        // Durable across a reopen.
        assert.equal((await new DrizzleWebhookStore(dbPath).list())[0]!.secret, "sig-1");

        // Explicit "" clears the secret; a new value sets it.
        assert.equal("secret" in (await store.update(created.id, { secret: "" }))!, false, "empty secret clears it");
        assert.equal((await store.update(created.id, { secret: "sig-2" }))!.secret, "sig-2");

        // Unknown id → null (no throw, no accidental create).
        assert.equal(await store.update("no-such-id", { url: "https://x" }), null);
    })
);

test(
    "webhook list has no ORDER BY: rows come back in insertion (rowid) order, not created_at order",
    withDb(async dbPath => {
        const store = new DrizzleWebhookStore(dbPath);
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

        const reopened = new DrizzleWebhookStore(dbPath);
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
    "webhook with a corrupt events column (non-JSON or JSON non-array) falls back to ['*']",
    withDb(async dbPath => {
        // Create the table via the store, then raw-write rows whose events column can't
        // deserialize into a string[]. rowToWebhook must degrade each to ['*'] rather than throw.
        new DrizzleWebhookStore(dbPath);
        const raw = new Database(dbPath);
        const insert = raw.prepare("INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)");
        insert.run("bad-json-id", "https://badjson.example.com", "not-json", null, 1); // JSON.parse throws
        insert.run("non-array-id", "https://nonarray.example.com", JSON.stringify({ any: true }), null, 2); // parses, but not an array
        raw.close();

        const reopened = new DrizzleWebhookStore(dbPath);
        const rows = await reopened.list();
        const badJson = rows.find(r => r.id === "bad-json-id")!;
        const nonArray = rows.find(r => r.id === "non-array-id")!;
        assert.deepEqual(badJson.events, ["*"], "non-JSON events column degrades to ['*'] (catch branch)");
        assert.deepEqual(nonArray.events, ["*"], "JSON-but-not-an-array events column degrades to ['*'] (isArray guard)");
    })
);

// ---------------------------------------------------------------------------
// DrizzleScheduledMessageStore
// ---------------------------------------------------------------------------

test(
    "scheduled create round-trips through list/get with a generated id, createdAt, and pending status",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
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
    "scheduled messages survive reopening a new store on the same dbPath",
    withDb(async dbPath => {
        const first = new DrizzleScheduledMessageStore(dbPath);
        const created = await first.create({ chatGuid: "c", text: "persist me", scheduledFor: 42 });

        const second = new DrizzleScheduledMessageStore(dbPath);
        assert.deepEqual(await second.get(created.id), created, "a new instance reads the persisted row");
    })
);

test(
    "scheduled attachment: name is stored + wired, base64 bytes persist server-side but stay off the row (#557)",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const b64 = Buffer.from("png-bytes").toString("base64");
        const created = await store.create({
            chatGuid: "c",
            text: "",
            scheduledFor: 5,
            attachmentName: "photo.png",
            attachmentData: b64
        });
        assert.equal(created.attachmentName, "photo.png");
        assert.equal((created as unknown as Record<string, unknown>).attachmentData, undefined, "bytes never on the domain object");

        // Persist across a reopen: the name comes back on the row, the bytes only via getAttachmentData.
        const reopened = new DrizzleScheduledMessageStore(dbPath);
        assert.equal((await reopened.get(created.id))!.attachmentName, "photo.png");
        assert.equal(((await reopened.list())[0] as unknown as Record<string, unknown>).attachmentData, undefined);
        assert.equal(await reopened.getAttachmentData(created.id), b64, "bytes are retrievable for the send");

        // An update that doesn't touch the attachment leaves the stored bytes intact.
        await reopened.update(created.id, { text: "caption now" });
        assert.equal(await reopened.getAttachmentData(created.id), b64, "untouched attachment survives an unrelated edit");
    })
);

test(
    "scheduled delete returns true for a known id and false for an unknown id",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });

        assert.equal(await store.delete("missing"), false);
        assert.equal(await store.delete(m.id), true);
        assert.equal(await store.get(m.id), undefined, "the row is gone after delete");
    })
);

test(
    "markSent moves a message to 'sent' and the transition persists across instances",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
        await store.markSent(m.id);

        assert.equal((await store.get(m.id))!.status, "sent");
        const reopened = new DrizzleScheduledMessageStore(dbPath);
        assert.equal((await reopened.get(m.id))!.status, "sent", "sent status is durable");
    })
);

test(
    "markFailed sets status 'failed' AND stores the error string (round-trips)",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });
        await store.markFailed(m.id, "transport boom");

        const got = (await store.get(m.id))!;
        assert.equal(got.status, "failed");
        assert.equal(got.error, "transport boom", "the error string is persisted on the row");

        const reopened = new DrizzleScheduledMessageStore(dbPath);
        assert.equal((await reopened.get(m.id))!.error, "transport boom", "error column is durable");
    })
);

test(
    "claim is a one-shot pending->sending compare-and-set (audit F11)",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const m = await store.create({ chatGuid: "c", text: "x", scheduledFor: 0 });

        assert.equal(await store.claim(m.id), true, "first claim wins");
        assert.equal((await store.get(m.id))!.status, "sending");
        assert.equal(await store.claim(m.id), false, "second claim loses (row is no longer pending)");
        assert.equal(await store.claim("no-such-id"), false, "claiming a missing id is false, not a throw");
    })
);

test(
    "due returns only pending rows whose scheduledFor <= now, and claim removes a row from the due set",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const due = await store.create({ chatGuid: "c", text: "due", scheduledFor: 1_000 });
        const future = await store.create({ chatGuid: "c", text: "future", scheduledFor: 100_000 });
        await store.create({ chatGuid: "c", text: "exactly-now", scheduledFor: 5_000 });

        const dueTexts = (await store.due(5_000)).map(m => m.text).sort();
        assert.deepEqual(dueTexts, ["due", "exactly-now"], "scheduledFor <= now is inclusive; the future one is excluded");
        void future;

        // Once claimed (pending -> sending), a row drops out of due().
        await store.claim(due.id);
        assert.deepEqual(
            (await store.due(5_000)).map(m => m.text),
            ["exactly-now"],
            "a claimed (sending) row is no longer due"
        );
    })
);

test(
    "resetStuck moves crash-orphaned 'sending' rows back to 'pending' and returns the count",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const a = await store.create({ chatGuid: "c", text: "a", scheduledFor: 0 });
        const b = await store.create({ chatGuid: "c", text: "b", scheduledFor: 0 });
        await store.create({ chatGuid: "c", text: "c", scheduledFor: 0 }); // stays pending
        await store.claim(a.id);
        await store.claim(b.id);

        // Simulate the startup recovery on a NEW instance (as production would after a crash).
        const afterCrash = new DrizzleScheduledMessageStore(dbPath);
        assert.equal(await afterCrash.resetStuck(), 2, "both orphaned 'sending' rows are reset");
        assert.equal((await afterCrash.get(a.id))!.status, "pending");
        assert.equal((await afterCrash.get(b.id))!.status, "pending");
        // A second call finds nothing to reset.
        assert.equal(await afterCrash.resetStuck(), 0);
    })
);

test(
    "scheduled list has no ORDER BY: rows come back in insertion (rowid) order, not created_at order",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        await store.create({ chatGuid: "c", text: "first", scheduledFor: 0 });
        await store.create({ chatGuid: "c", text: "second", scheduledFor: 0 });

        // Insert a third row last but with the oldest created_at, straight into the file.
        const raw = new Database(dbPath);
        raw.prepare(
            "INSERT INTO scheduled_messages (id, chat_guid, text, scheduled_for, status, created_at, error) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run("old-id", "c", "oldest-created", 0, "pending", 1, null);
        raw.close();

        const reopened = new DrizzleScheduledMessageStore(dbPath);
        assert.deepEqual(
            (await reopened.list()).map(m => m.text),
            ["first", "second", "oldest-created"],
            "insertion order preserved; the older created_at does NOT sort to the front"
        );
    })
);

test(
    "scheduled recurrence + fidelity persist through the Drizzle store (JSON schedule column)",
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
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
        const reopened = new DrizzleScheduledMessageStore(dbPath);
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
    withDb(async dbPath => {
        const store = new DrizzleScheduledMessageStore(dbPath);
        const created = await store.create({ chatGuid: "c", text: "old", scheduledFor: 1000 });

        const updated = await store.update(created.id, { text: "new", schedule: { type: "recurring", interval: 1, intervalType: "daily" } });
        assert.equal(updated!.id, created.id, "id preserved");
        assert.equal(updated!.text, "new");
        assert.deepEqual(updated!.schedule, { type: "recurring", interval: 1, intervalType: "daily" });

        const rearmed = await store.reschedule(created.id, 5000, 4000);
        assert.equal(rearmed!.status, "pending");
        assert.equal(rearmed!.scheduledFor, 5000);
        assert.equal(rearmed!.sentAt, 4000);

        // Durable across a reopen.
        const got = await new DrizzleScheduledMessageStore(dbPath).get(created.id);
        assert.equal(got!.scheduledFor, 5000);
        assert.equal(got!.sentAt, 4000);
        assert.equal(await store.update("no-such-id", { text: "x" }), null);
    })
);

test(
    "scheduled store migrates an OLD-schema DB (base columns only) by adding the new columns",
    withDb(async dbPath => {
        // Simulate a DB created before recurrence/fidelity existed: only the original columns.
        const raw = new Database(dbPath);
        raw.exec(
            `CREATE TABLE scheduled_messages (
                 id TEXT PRIMARY KEY, chat_guid TEXT NOT NULL, text TEXT NOT NULL,
                 scheduled_for INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, error TEXT
             );`
        );
        raw.prepare("INSERT INTO scheduled_messages VALUES (?,?,?,?,?,?,?)").run("old-1", "c", "legacy", 1000, "pending", 1, null);
        raw.close();

        // Opening the Drizzle store must ALTER in the new columns without dropping the legacy row,
        // and then support recurrence on it.
        const store = new DrizzleScheduledMessageStore(dbPath);
        const legacy = await store.get("old-1");
        assert.equal(legacy!.text, "legacy", "legacy row survived the migration");
        assert.equal(legacy!.schedule, undefined);
        const updated = await store.update("old-1", { schedule: { type: "recurring", interval: 1, intervalType: "monthly" } });
        assert.deepEqual(updated!.schedule, { type: "recurring", interval: 1, intervalType: "monthly" });
    })
);

test(
    "scheduled row with a corrupt or wrong-typed schedule column degrades to schedule === undefined",
    withDb(async dbPath => {
        // Create the table (incl. the ALTERed schedule column) via the store, then raw-write rows
        // whose schedule column is either non-JSON or a JSON object with a bogus `type`. rowToMessage
        // must drop the value (schedule stays undefined) instead of throwing or surfacing garbage.
        new DrizzleScheduledMessageStore(dbPath);
        const raw = new Database(dbPath);
        const insert = raw.prepare(
            "INSERT INTO scheduled_messages (id, chat_guid, text, scheduled_for, status, created_at, error, schedule) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        );
        insert.run("bad-json-id", "c", "x", 0, "pending", 1, null, "not-json"); // JSON.parse throws → catch
        insert.run("bogus-type-id", "c", "x", 0, "pending", 2, null, JSON.stringify({ type: "bogus" })); // parses, wrong type → dropped
        raw.close();

        const reopened = new DrizzleScheduledMessageStore(dbPath);
        assert.equal((await reopened.get("bad-json-id"))!.schedule, undefined, "non-JSON schedule column is dropped (catch branch)");
        assert.equal(
            "schedule" in (await reopened.get("bogus-type-id"))!,
            false,
            "a schedule with an unrecognized type is dropped (not 'once'|'recurring')"
        );
    })
);

// ---------------------------------------------------------------------------
// DrizzleBackupStore
// ---------------------------------------------------------------------------

test(
    "backup upsert reports created then updated; get/list by kind; persists across reopen",
    withDb(async dbPath => {
        const store = new DrizzleBackupStore(dbPath);

        const first = await store.upsert("theme", "Dark", JSON.stringify({ bg: "#000" }));
        assert.equal(first.created, true, "brand-new name -> created");
        const second = await store.upsert("theme", "Dark", JSON.stringify({ bg: "#111" }));
        assert.equal(second.created, false, "same name again -> updated (overwrite)");
        assert.equal(second.backup.createdAt, first.backup.createdAt, "createdAt is preserved across an overwrite");

        // Scoped by kind: a settings backup with the same name is independent.
        await store.upsert("settings", "Dark", "settings-blob");
        assert.equal((await store.list("theme")).length, 1);
        assert.equal((await store.list("settings")).length, 1);
        assert.equal((await store.get("theme", "Dark"))!.data, JSON.stringify({ bg: "#111" }));

        // Persists across a fresh store on the same file.
        const reopened = new DrizzleBackupStore(dbPath);
        assert.equal((await reopened.get("theme", "Dark"))!.data, JSON.stringify({ bg: "#111" }));

        assert.equal(await reopened.delete("theme", "Dark"), true);
        assert.equal(await reopened.delete("theme", "Dark"), false, "second delete is a no-op");
        assert.equal((await reopened.list("theme")).length, 0);
        assert.equal((await reopened.list("settings")).length, 1, "deleting a theme left settings untouched");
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
    try {
        const secret = `-----BEGIN PRIVATE KEY-----${"A".repeat(50_000)}`;
        const store = new DrizzleConfigStore(dbPath);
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
        const reopened = new DrizzleConfigStore(dbPath);
        assert.equal(reopened.getConfig().messageBackupSmbPassword, "");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
