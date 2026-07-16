import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { DeletedMessageReader } from "../src/data/imessage/DeletedMessageReader";
import { INITIAL_CURSOR, type Cursor } from "../src/data/imessage/cursor";

/** A fixture WITH the macOS 13+ Recently-Deleted join table (message + chat + join). */
function seedWithJoinTable(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
         CREATE TABLE chat_recoverable_message_join(
            chat_id INTEGER, message_id INTEGER, delete_date INTEGER, ck_sync_state INTEGER DEFAULT 0,
            PRIMARY KEY (chat_id, message_id))`
    );
    db.prepare("INSERT INTO chat(guid) VALUES (?)").run("iMessage;-;+15550001111"); // ROWID 1
    const insMsg = db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)");
    insMsg.run("msg-guid-1", 500); // ROWID 1
    insMsg.run("msg-guid-2", 600); // ROWID 2
    return db;
}

/** A pre-macOS-13 fixture: NO recoverable join table. */
function seedWithoutJoinTable(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT)`
    );
    return db;
}

const recover = (db: Database.Database, chatId: number, messageId: number, deleteDate: number) =>
    db
        .prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)")
        .run(chatId, messageId, deleteDate);

test("reader is disabled (empty, no throw) when the Recently-Deleted table is absent", () => {
    const db = seedWithoutJoinTable();
    const reader = new DeletedMessageReader(db);
    assert.equal(reader.enabled, false);
    assert.equal(reader.currentMaxDeleteDate(), 0);
    const res = reader.readSince(INITIAL_CURSOR);
    assert.deepEqual(res.rows, []);
    assert.equal(res.maxDeleteDate, INITIAL_CURSOR.maxDeleteDate);
});

test("delta query recovers guid + chatGuid and advances the high-water mark", () => {
    const db = seedWithJoinTable();
    // Apple/Cocoa-nanosecond scale (kept < 2^53 so it's exactly representable as a JS double —
    // real chat.db values are ~8e17 and lossy, exercised in the live smoke, not asserted here).
    const deleteDate = 1_700_000_000_000_000;
    recover(db, 1, 1, deleteDate);
    const reader = new DeletedMessageReader(db);
    assert.equal(reader.enabled, true);

    const res = reader.readSince(INITIAL_CURSOR);
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0]!.guid, "msg-guid-1");
    assert.equal(res.rows[0]!.chatGuid, "iMessage;-;+15550001111");
    assert.equal(res.rows[0]!.deleteDate, deleteDate);
    assert.equal(res.maxDeleteDate, deleteDate);
});

test("a deletion emits exactly once across polls (never re-emit)", () => {
    const db = seedWithJoinTable();
    recover(db, 1, 1, 100);
    const reader = new DeletedMessageReader(db);

    const first = reader.readSince(INITIAL_CURSOR);
    assert.equal(first.rows.length, 1);

    // Poll again from the advanced cursor — the same deletion must NOT come back.
    const cursor: Cursor = { ...INITIAL_CURSOR, maxDeleteDate: first.maxDeleteDate };
    const second = reader.readSince(cursor);
    assert.equal(second.rows.length, 0);
    assert.equal(second.maxDeleteDate, first.maxDeleteDate);

    // A NEW deletion (strictly larger delete_date) qualifies exactly once.
    recover(db, 1, 2, 200);
    const third = reader.readSince(cursor); // cursor.maxDeleteDate is still 100
    assert.equal(third.rows.length, 1);
    assert.equal(third.rows[0]!.guid, "msg-guid-2");
    assert.equal(third.maxDeleteDate, 200);
});

test("currentMaxDeleteDate returns the DB max (seed source), 0 when empty", () => {
    const db = seedWithJoinTable();
    const reader = new DeletedMessageReader(db);
    assert.equal(reader.currentMaxDeleteDate(), 0, "no deletions yet");
    recover(db, 1, 1, 100);
    recover(db, 1, 2, 300);
    assert.equal(reader.currentMaxDeleteDate(), 300, "max across rows");
});

test("multiple deletions past the mark all come back in one read, ordered by delete_date", () => {
    const db = seedWithJoinTable();
    recover(db, 1, 1, 100);
    recover(db, 1, 2, 300);
    const reader = new DeletedMessageReader(db);
    const res = reader.readSince(INITIAL_CURSOR);
    assert.deepEqual(
        res.rows.map(r => r.deleteDate),
        [100, 300]
    );
    assert.equal(res.maxDeleteDate, 300);
});
