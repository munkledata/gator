import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { DeletedMessageReader, RECOVERABLE_JOIN_TABLE } from "../src/data/imessage/DeletedMessageReader";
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

const recover = (db: Database.Database, chatId: number, messageId: number, deleteDate: number | bigint) =>
    db
        .prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)")
        .run(chatId, messageId, deleteDate);

const START_PAGE_CURSOR = { deleteDate: 0n, messageRowId: 0n, chatRowId: 0n };

function seedDeletionBatch(db: Database.Database, count: number, deleteDate: number | bigint): void {
    const insertMessage = db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)");
    const insertDeletion = db.prepare(
        "INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)"
    );
    const existing = Number(db.prepare("SELECT COUNT(*) FROM message").pluck().get());
    for (let messageId = 1; messageId <= count; messageId++) {
        if (messageId > existing) insertMessage.run(`msg-guid-${messageId}`, 700 + messageId);
        insertDeletion.run(1, messageId, deleteDate);
    }
}

test("reader is disabled (empty, no throw) when the Recently-Deleted table is absent", () => {
    const db = seedWithoutJoinTable();
    const reader = new DeletedMessageReader(db);
    assert.equal(reader.enabled, false);
    assert.equal(reader.currentMaxDeleteDate(), 0);
    assert.deepEqual(reader.readCurrentExact(), []);
    const res = reader.readSince(INITIAL_CURSOR);
    assert.deepEqual(res.rows, []);
    assert.equal(res.maxDeleteDate, INITIAL_CURSOR.maxDeleteDate);
});

test("reader is DISABLED (no throw) when the Recently-Deleted table exists but LACKS delete_date", () => {
    // Schema variant (Finding 1c): the join table is present but has NO delete_date column. Every
    // readSince/seed SELECT delete_date would throw here, so advertising deletion detection would be
    // a lie. The reader must self-disable at construction → enabled false → supports_message_deleted
    // false → currentMaxDeleteDate()/readSince() return 0/empty and never touch the DB, no throw.
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
         CREATE TABLE ${RECOVERABLE_JOIN_TABLE}(chat_id INTEGER, message_id INTEGER, PRIMARY KEY (chat_id, message_id))`
    );
    const reader = new DeletedMessageReader(db);
    assert.equal(reader.enabled, false, "table present but delete_date absent → disabled");
    assert.doesNotThrow(() => reader.currentMaxDeleteDate());
    assert.equal(reader.currentMaxDeleteDate(), 0);
    assert.doesNotThrow(() => reader.readSince(INITIAL_CURSOR));
    const res = reader.readSince(INITIAL_CURSOR);
    assert.deepEqual(res.rows, []);
    assert.equal(res.maxDeleteDate, INITIAL_CURSOR.maxDeleteDate);
});

test("currentMaxDeleteDate degrades to 0 (never throws) when the query fails at runtime", () => {
    // enabled is captured at construction, but the seed SELECT can still fail later — a transient
    // SqliteError (BUSY/IOERR at startup) or the table/column vanishing. Simulate by dropping the
    // table out from under an enabled reader: the seed must swallow it and return 0, because a
    // throwing seed crashes FileCursorStore.load() → listener.init() → daemon startup (invariant 5).
    const db = seedWithJoinTable();
    const reader = new DeletedMessageReader(db);
    assert.equal(reader.enabled, true);
    db.exec(`DROP TABLE ${RECOVERABLE_JOIN_TABLE}`);
    assert.doesNotThrow(() => reader.currentMaxDeleteDate());
    assert.equal(reader.currentMaxDeleteDate(), 0);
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

test("a deletion remains observable after its referenced chat row disappears", () => {
    const db = seedWithJoinTable();
    db.prepare("INSERT INTO chat(ROWID, guid) VALUES (?, ?)").run(999, "chat-that-will-disappear");
    recover(db, 999, 1, 100);
    db.prepare("DELETE FROM chat WHERE ROWID = ?").run(999);
    const reader = new DeletedMessageReader(db);

    assert.equal(reader.currentMaxDeleteDate(), 100, "the startup seed includes chatless tombstones");
    assert.deepEqual(reader.readCurrentExact(), [
        {
            guid: "msg-guid-1",
            chatGuid: null,
            deleteDate: 100n
        }
    ]);
    assert.deepEqual(reader.readSince(INITIAL_CURSOR).rows, [
        {
            guid: "msg-guid-1",
            chatGuid: null,
            deleteDate: 100
        }
    ]);
    assert.deepEqual(reader.readAfterMark(0).rows, [
        {
            guid: "msg-guid-1",
            chatGuid: null,
            deleteDate: 100
        }
    ]);

    const page = reader.readPageAfter(START_PAGE_CURSOR, 500);
    assert.deepEqual(page.rows, [
        {
            guid: "msg-guid-1",
            chatGuid: null,
            deleteDate: 100
        }
    ]);
    assert.deepEqual(page.cursor, { deleteDate: 100n, messageRowId: 1n, chatRowId: 999n });
    assert.equal(page.hasMore, false);
});

test("readCurrentExact rescans late older rows and preserves nanoseconds above 2^53", () => {
    const db = seedWithJoinTable();
    const newer = 800_000_000_000_000_001n;
    const lateOlder = 700_000_000_000_000_001n;
    recover(db, 1, 2, newer);
    const reader = new DeletedMessageReader(db);

    assert.deepEqual(reader.readCurrentExact(), [
        {
            guid: "msg-guid-2",
            chatGuid: "iMessage;-;+15550001111",
            deleteDate: newer
        }
    ]);

    recover(db, 1, 1, lateOlder);
    assert.deepEqual(reader.readCurrentExact(), [
        {
            guid: "msg-guid-1",
            chatGuid: "iMessage;-;+15550001111",
            deleteDate: lateOlder
        },
        {
            guid: "msg-guid-2",
            chatGuid: "iMessage;-;+15550001111",
            deleteDate: newer
        }
    ]);
});

test("readAfterMark caps a page at `limit`, oldest-first, and reports the PAGE's max (paging never skips)", () => {
    const db = seedWithJoinTable();
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("msg-guid-3", 700); // ROWID 3
    recover(db, 1, 1, 100);
    recover(db, 1, 2, 200);
    recover(db, 1, 3, 300);
    const reader = new DeletedMessageReader(db);

    const page1 = reader.readAfterMark(0, 2);
    assert.deepEqual(
        page1.rows.map(r => r.deleteDate),
        [100, 200],
        "capped page returns the OLDEST pending deletions"
    );
    assert.equal(page1.maxDeleteDate, 200, "mark advances only to the page's max, not the table's");

    // Re-calling from the page's mark yields the remainder — nothing skipped, nothing repeated.
    const page2 = reader.readAfterMark(page1.maxDeleteDate, 2);
    assert.deepEqual(
        page2.rows.map(r => r.deleteDate),
        [300]
    );
});

test("readAfterMark keeps every deletion tied at the page boundary", () => {
    const db = seedWithJoinTable();
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("msg-guid-3", 700); // ROWID 3
    recover(db, 1, 1, 100);
    recover(db, 1, 2, 100);
    recover(db, 1, 3, 100);
    const reader = new DeletedMessageReader(db);

    const first = reader.readAfterMark(0, 2);
    assert.equal(first.rows.length, 3, "the cap expands to include every row sharing its boundary timestamp");
    assert.deepEqual(
        new Set(first.rows.map(row => row.guid)),
        new Set(["msg-guid-1", "msg-guid-2", "msg-guid-3"])
    );
    assert.deepEqual(first.rows.map(row => row.deleteDate), [100, 100, 100]);
    assert.equal(first.maxDeleteDate, 100);

    const second = reader.readAfterMark(first.maxDeleteDate, 2);
    assert.deepEqual(second.rows, []);
    assert.equal(second.maxDeleteDate, 100);
});

test("readPageAfter hard-caps and drains 1,201 identical raw timestamps without a duplicate or skip", () => {
    const db = seedWithJoinTable();
    seedDeletionBatch(db, 1_201, 800_000_000_000_000_000n);
    const reader = new DeletedMessageReader(db);

    const first = reader.readPageAfter(START_PAGE_CURSOR, 500);
    const second = reader.readPageAfter(first.cursor, 500);
    const third = reader.readPageAfter(second.cursor, 500);
    const terminal = reader.readPageAfter(third.cursor, 500);

    assert.deepEqual([first.rows.length, second.rows.length, third.rows.length, terminal.rows.length], [500, 500, 201, 0]);
    assert.deepEqual([first.hasMore, second.hasMore, third.hasMore, terminal.hasMore], [true, true, false, false]);
    assert.deepEqual(terminal.cursor, third.cursor, "an empty poll preserves the durable checkpoint");

    const guids = [...first.rows, ...second.rows, ...third.rows].map(row => row.guid);
    assert.equal(new Set(guids).size, 1_201);
    assert.deepEqual(
        guids,
        Array.from({ length: 1_201 }, (_unused, index) => `msg-guid-${index + 1}`)
    );
});

test("readPageAfter advances past an exact 500-row tie to a later timestamp", () => {
    const db = seedWithJoinTable();
    seedDeletionBatch(db, 500, 800_000_000_000_000_000n);
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("msg-guid-501", 1_201);
    recover(db, 1, 501, 800_000_000_000_000_001n);
    const reader = new DeletedMessageReader(db);

    const tied = reader.readPageAfter(START_PAGE_CURSOR, 500);
    const later = reader.readPageAfter(tied.cursor, 500);

    assert.equal(tied.rows.length, 500);
    assert.equal(tied.hasMore, true);
    assert.deepEqual(later.rows.map(row => row.guid), ["msg-guid-501"]);
    assert.equal(later.hasMore, false);
});

test("readPageAfter keeps exact >2^53 nanoseconds in its cursor even when wire numbers round", () => {
    const db = seedWithJoinTable();
    const firstDate = 800_000_000_000_000_000n;
    const secondDate = firstDate + 1n;
    seedDeletionBatch(db, 1, firstDate);
    recover(db, 1, 2, secondDate);
    const reader = new DeletedMessageReader(db);

    const first = reader.readPageAfter(START_PAGE_CURSOR, 1);
    const second = reader.readPageAfter(first.cursor, 1);

    assert.equal(first.cursor.deleteDate, firstDate);
    assert.equal(second.cursor.deleteDate, secondDate);
    assert.equal(first.rows[0]!.deleteDate, second.rows[0]!.deleteDate, "the legacy wire numbers may round together");
});

test("readPageAfter uses joined primary identities and works when the recoverable join is WITHOUT ROWID", () => {
    const db = seedWithoutJoinTable();
    db.exec(
        `CREATE TABLE chat_recoverable_message_join(
            chat_id INTEGER, message_id INTEGER, delete_date INTEGER,
            PRIMARY KEY (chat_id, message_id)) WITHOUT ROWID;
         INSERT INTO chat(guid) VALUES ('chat-guid-1');
         INSERT INTO message(guid, date) VALUES ('message-guid-1', 1);
         INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date)
            VALUES (1, 1, 800000000000000000)`
    );
    const reader = new DeletedMessageReader(db);

    const page = reader.readPageAfter(START_PAGE_CURSOR, 500);
    assert.deepEqual(page.rows.map(row => row.guid), ["message-guid-1"]);
    assert.deepEqual(page.cursor, {
        deleteDate: 800_000_000_000_000_000n,
        messageRowId: 1n,
        chatRowId: 1n
    });
    assert.equal(page.hasMore, false);
});

test("a recoverable row for a message with a NULL guid is defensively skipped; well-formed peers still emit", () => {
    // The INNER JOIN on `message` can match a row whose guid is NULL (guid is a nullable TEXT
    // column), and we can't emit a `message-deleted` for a message we can't name — readAfterMark
    // must DROP it (source: `if (guid == null) continue;`) while other deletions in the same batch
    // still come back. Regression guard: if that skip were removed, the un-nameable deletion would
    // leak through as a row with guid null and this test would fail.
    const db = seedWithJoinTable();
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run(null, 700); // ROWID 3, NULL guid
    recover(db, 1, 3, 100); // the un-nameable deletion (older)
    recover(db, 1, 1, 200); // a well-formed deletion (newer)
    const reader = new DeletedMessageReader(db);

    const res = reader.readSince(INITIAL_CURSOR);
    assert.equal(res.rows.length, 1, "only the well-formed deletion survives; the NULL-guid row is dropped");
    assert.equal(res.rows[0]!.guid, "msg-guid-1");
    assert.deepEqual(res.rows.map(r => r.guid), ["msg-guid-1"], "no row with a null guid leaks through");
    // The skipped row's delete_date never advances the mark (the `continue` precedes the mark bump),
    // so the high-water mark reflects only the emitted deletion.
    assert.equal(res.maxDeleteDate, 200);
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
