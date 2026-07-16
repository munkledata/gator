import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { introspectTable } from "../src/data/imessage/schema";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { DeletedMessageReader, type DeletedMessageRow } from "../src/data/imessage/DeletedMessageReader";
import { IMessageListener, type CursorStore } from "../src/data/imessage/IMessageListener";
import { FileCursorStore } from "../src/data/imessage/FileCursorStore";
import { INITIAL_CURSOR, type Cursor } from "../src/data/imessage/cursor";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";
import type { DomainEvents } from "../src/events";

const silent = createConsoleLogger("test", { level: "fatal" });

class FakeCursorStore implements CursorStore {
    saved: Cursor = INITIAL_CURSOR;
    async load(): Promise<Cursor> {
        return this.saved;
    }
    async save(c: Cursor): Promise<void> {
        this.saved = c;
    }
}

function seed(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, date_edited INTEGER DEFAULT 0)"
    );
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g1", 1000);
    return db;
}

function listenerFor(db: Database.Database, store: CursorStore) {
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const bus = new EventBus<DomainEvents>();
    const news: unknown[] = [];
    const updates: unknown[] = [];
    bus.on("new-message", m => news.push(m));
    bus.on("updated-message", m => updates.push(m));
    return { listener: new IMessageListener(reader, store, bus, silent), news, updates };
}

test("poll emits new-message for inserts and persists the cursor", async () => {
    const db = seed();
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    const n = await listener.poll();

    assert.equal(n, 1);
    assert.equal(news.length, 1);
    assert.equal(updates.length, 0);
    assert.equal(store.saved.lastRowId, 1);
});

test("poll emits updated-message when an existing row's date_edited advances", async () => {
    const db = seed();
    const store = new FakeCursorStore();
    const { listener, news, updates } = listenerFor(db, store);

    await listener.init();
    await listener.poll(); // consume the initial insert
    db.prepare("UPDATE message SET date_edited = ? WHERE guid = ?").run(9999, "g1");
    const n = await listener.poll();

    assert.equal(n, 1);
    assert.equal(news.length, 1, "no new inserts");
    assert.equal(updates.length, 1, "one update");
});

test("a restart resumes from the persisted cursor (no re-emit)", async () => {
    const db = seed();
    const store = new FakeCursorStore();

    const first = listenerFor(db, store);
    await first.listener.init();
    await first.listener.poll();

    // New listener, same store -> should not re-emit the already-seen row.
    const second = listenerFor(db, store);
    await second.listener.init();
    const n = await second.listener.poll();
    assert.equal(n, 0);
    assert.equal(second.news.length, 0);
});

// ── Deletion detection (schema-gaps P6) ────────────────────────────────────────────────────────

/** A fixture WITH the macOS 13+ Recently-Deleted join table + a chat + a few messages. */
function seedForDeletions(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, date_edited INTEGER DEFAULT 0);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
         CREATE TABLE chat_recoverable_message_join(
            chat_id INTEGER, message_id INTEGER, delete_date INTEGER, PRIMARY KEY (chat_id, message_id))`
    );
    db.prepare("INSERT INTO chat(guid) VALUES (?)").run("iMessage;-;+15550001111"); // ROWID 1
    const ins = db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)");
    ins.run("m1", 1000); // ROWID 1
    ins.run("m2", 2000); // ROWID 2
    ins.run("m3", 3000); // ROWID 3
    return db;
}

const recover = (db: Database.Database, chatId: number, messageId: number, deleteDate: number) =>
    db
        .prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)")
        .run(chatId, messageId, deleteDate);

function deletionListenerFor(db: Database.Database, store: CursorStore) {
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const deletedReader = new DeletedMessageReader(db);
    const bus = new EventBus<DomainEvents>();
    const deleted: DeletedMessageRow[] = [];
    bus.on("message-deleted", d => deleted.push(d as DeletedMessageRow));
    return { listener: new IMessageListener(reader, store, bus, silent, deletedReader), deleted, deletedReader };
}

test("poll emits message-deleted for a Recently-Deleted row, exactly once across polls", async () => {
    const db = seedForDeletions();
    const store = new FakeCursorStore(); // starts at INITIAL_CURSOR (maxDeleteDate 0)
    const { listener, deleted } = deletionListenerFor(db, store);

    await listener.init();
    await listener.poll(); // consumes the message inserts; no deletions yet
    assert.equal(deleted.length, 0);

    recover(db, 1, 1, 100);
    await listener.poll();
    assert.equal(deleted.length, 1, "one deletion detected");
    assert.equal(deleted[0]!.guid, "m1");
    assert.equal(deleted[0]!.chatGuid, "iMessage;-;+15550001111");
    assert.equal(deleted[0]!.deleteDate, 100);
    assert.equal(store.saved.maxDeleteDate, 100, "cursor persisted the deletion mark");

    await listener.poll(); // no new deletion -> no re-emit
    assert.equal(deleted.length, 1);
});

test("deletion detection is silently disabled when the Recently-Deleted table is absent", async () => {
    const db = seed(); // base fixture: message table only, no join table
    const store = new FakeCursorStore();
    const { listener, deleted, deletedReader } = deletionListenerFor(db, store);
    assert.equal(deletedReader.enabled, false);

    await listener.init();
    const n = await listener.poll(); // the seed message emits as new-message; no deletions, no throw
    assert.equal(deleted.length, 0);
    assert.equal(n, 1, "message event still flows; deletion path is a no-op");
});

test("first-run/upgrade seeding does not replay pre-existing deletions; a new one emits exactly once", async () => {
    const db = seedForDeletions();
    // Two deletions already sitting in Recently Deleted BEFORE this server ever ran.
    recover(db, 1, 1, 100);
    recover(db, 1, 2, 300);

    const file = path.join(os.tmpdir(), `bbd-del-cursor-${process.pid}-${Date.now()}.json`);
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const deletedReader = new DeletedMessageReader(db);
    // The production seeding wiring: a MISSING cursor file seeds maxDeleteDate to the current max.
    const store = new FileCursorStore(file, { seedMaxDeleteDate: () => deletedReader.currentMaxDeleteDate() });
    const bus = new EventBus<DomainEvents>();
    const deleted: DeletedMessageRow[] = [];
    bus.on("message-deleted", d => deleted.push(d as DeletedMessageRow));
    const listener = new IMessageListener(reader, store, bus, silent, deletedReader);

    try {
        await listener.init();
        assert.equal(listener.cursor.maxDeleteDate, 300, "seeded to current max, not 0");

        await listener.poll(); // historical deletions (<= 300) must NOT replay
        assert.equal(deleted.length, 0, "no replay of pre-existing deletions on first run");

        // A genuinely new deletion after the server started -> exactly one event.
        recover(db, 1, 3, 500);
        await listener.poll();
        assert.equal(deleted.length, 1, "the new deletion emits exactly once");
        assert.equal(deleted[0]!.guid, "m3");
        assert.equal(deleted[0]!.deleteDate, 500);
    } finally {
        fs.rmSync(file, { force: true });
    }
});
