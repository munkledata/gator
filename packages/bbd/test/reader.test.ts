import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ColumnSet, introspectTable } from "../src/data/imessage/schema";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { HandleReader } from "../src/data/imessage/HandleReader";
import { AttachmentReader } from "../src/data/imessage/AttachmentReader";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { INITIAL_CURSOR } from "../src/data/imessage/cursor";

function seed(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT, text TEXT, date INTEGER,
            date_edited INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0
        )`
    );
    const ins = db.prepare("INSERT INTO message(guid, text, date) VALUES (?, ?, ?)");
    ins.run("g1", "hello", 1000);
    ins.run("g2", "world", 2000);
    return db;
}

test("readSince from the initial cursor returns all rows, ordered, projecting existing columns", () => {
    const db = seed();
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const { rows, cursor } = reader.readSince(INITIAL_CURSOR);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!["guid"], "g1");
    assert.equal(cursor.lastRowId, 2);
    // attributedBody is wanted but absent in this schema -> not selected, no throw.
    assert.equal("attributedBody" in rows[0]!, false);
});

test("readSince after advancing returns only new inserts", () => {
    const db = seed();
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const first = reader.readSince(INITIAL_CURSOR);
    db.prepare("INSERT INTO message(guid, text, date) VALUES (?, ?, ?)").run("g3", "new", 3000);
    const second = reader.readSince(first.cursor);
    assert.equal(second.rows.length, 1);
    assert.equal(second.rows[0]!["guid"], "g3");
});

test("an edit to an existing row is re-detected via date_edited (no ROWID change)", () => {
    const db = seed();
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const first = reader.readSince(INITIAL_CURSOR);
    db.prepare("UPDATE message SET date_edited = ? WHERE guid = ?").run(5000, "g1");
    const second = reader.readSince(first.cursor);
    assert.equal(second.rows.length, 1);
    assert.equal(second.rows[0]!["guid"], "g1");
});

test("drains the full delta set across pages — no loss when updates exceed the page size", () => {
    // Regression for the LIMIT-truncation cursor bug: many OLD rows (low ROWID) get a
    // read receipt at once. With a tiny page size, a naive reader would advance the
    // date watermark past un-returned old rows and lose them forever.
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, date_read INTEGER DEFAULT 0)"
    );
    const ins = db.prepare("INSERT INTO message(guid, date, date_read) VALUES (?, ?, ?)");
    for (let i = 1; i <= 25; i++) ins.run(`g${i}`, 1000, 5000); // 25 old rows, all read at t=5000
    const reader = new MessageReader(db, introspectTable(db, "message"));

    // page size 10 << 25 rows: must still return all 25 and advance the cursor fully.
    const { rows, cursor } = reader.readSince(INITIAL_CURSOR, 10);
    assert.equal(rows.length, 25);
    assert.equal(cursor.lastRowId, 25);
    assert.equal(cursor.maxDateRead, 5000);

    // A second poll from the advanced cursor returns nothing (no re-emit, no loss).
    assert.equal(reader.readSince(cursor, 10).rows.length, 0);
});

test("message_summary_info is projected when the column exists, and omitted (no throw) when absent", () => {
    // Absent case: the default seed()'s schema has no message_summary_info → not selected.
    const bare = seed();
    const bareRows = new MessageReader(bare, introspectTable(bare, "message")).readSince(INITIAL_CURSOR).rows;
    assert.equal("message_summary_info" in bareRows[0]!, false);

    // Present case: a schema that DOES carry the column projects its BLOB value onto the row.
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT, text TEXT, date INTEGER,
            date_edited INTEGER DEFAULT 0, message_summary_info BLOB
        )`
    );
    const blob = Buffer.from("bplist00-fixture");
    db.prepare("INSERT INTO message(guid, text, date, date_edited, message_summary_info) VALUES (?, ?, ?, ?, ?)").run(
        "g1",
        "edited",
        1000,
        5000,
        blob
    );
    const rows = new MessageReader(db, introspectTable(db, "message")).readSince(INITIAL_CURSOR).rows;
    assert.equal("message_summary_info" in rows[0]!, true);
    assert.deepEqual(rows[0]!["message_summary_info"], blob);
});

test("byGuid hydrates specific messages", () => {
    const db = seed();
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const rows = reader.byGuid(["g2"]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!["text"], "world");
    assert.deepEqual(reader.byGuid([]), []);
});

test("ordinary message and chat reads exclude Recently Deleted rows", () => {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT, text TEXT, date INTEGER,
            date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0,
            associated_message_type INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0
        );
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO chat(guid) VALUES ('chat-guid');
        INSERT INTO message(guid, text, date) VALUES ('active', 'shared text', 1000);
        INSERT INTO message(guid, text, date) VALUES ('deleted', 'shared text', 2000);
        INSERT INTO chat_message_join(chat_id, message_id) VALUES (1, 1), (1, 2);
        INSERT INTO chat_recoverable_message_join(chat_id, message_id) VALUES (1, 2);
        INSERT INTO attachment(guid) VALUES ('active-attachment'), ('deleted-attachment');
        INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1, 1), (2, 2);`
    );
    const message = introspectTable(db, "message");
    const reader = new MessageReader(db, message);
    const guids = (rows: Record<string, unknown>[]) => rows.map(row => row["guid"]);

    assert.deepEqual(guids(reader.readSince(INITIAL_CURSOR).rows), ["active"]);
    assert.deepEqual(guids(reader.queryAfter({ afterRowId: 0, limit: 10 })), ["active"]);
    assert.deepEqual(
        guids(reader.queryAfter({ afterTimestamp: Date.UTC(2001, 0, 1), limit: 10 })),
        ["active"]
    );
    assert.deepEqual(guids(reader.queryAfter({ limit: 10 })), ["active"]);
    assert.deepEqual(guids(reader.search({ text: "shared", limit: 10 })), ["active"]);
    assert.deepEqual(guids(reader.searchBoundedText("shared")), ["active"]);
    assert.deepEqual(guids(reader.byGuid(["active", "deleted"])), ["active"]);

    const chats = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message
    });
    assert.deepEqual(guids(chats.getChatMessages({ chatGuid: "chat-guid" })), ["active"]);
    assert.equal(chats.getLastMessages([1]).get(1)?.["guid"], "active");

    const attachments = new AttachmentReader(db, introspectTable(db, "attachment"));
    assert.deepEqual(guids(attachments.getMessageAttachments("active")), ["active-attachment"]);
    assert.deepEqual(attachments.getMessageAttachments("deleted"), []);
    const attachmentBatch = attachments.getMessageAttachmentsBatch(["active", "deleted"]);
    assert.deepEqual(guids(attachmentBatch.get("active") ?? []), ["active-attachment"]);
    assert.equal(attachmentBatch.has("deleted"), false);
});

function chatIdentityReader(accountLogins: string[]): ChatReader {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, account_login TEXT)");
    const insert = db.prepare("INSERT INTO chat(account_login) VALUES (?)");
    for (const accountLogin of accountLogins) insert.run(accountLogin);
    return new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message")
    });
}

test("iMessage account detection returns the latest email without the E: prefix", () => {
    const reader = chatIdentityReader(["E:older@example.test", "P:+15551234567", "E:newest@example.test"]);

    assert.deepEqual(reader.detectImessageAccount(), {
        status: "detected",
        address: "newest@example.test"
    });
});

test("iMessage account detection distinguishes a healthy query with no email account", () => {
    const reader = chatIdentityReader(["P:+15551234567", "E:"]);

    assert.deepEqual(reader.detectImessageAccount(), { status: "not_detected" });
});

test("iMessage account detection reports an unavailable database without exposing its error", () => {
    const unavailableDb = {
        prepare(): never {
            throw new Error("private database failure details");
        }
    } as unknown as Database.Database;
    const reader = new ChatReader(unavailableDb, {
        chat: new ColumnSet(["ROWID", "account_login"]),
        message: new ColumnSet([])
    });

    assert.deepEqual(reader.detectImessageAccount(), { status: "unavailable" });
});

test("readers return empty results when chat.db is unavailable and the fallback schema has no tables", () => {
    const db = new Database(":memory:");
    const message = new MessageReader(db, introspectTable(db, "message"));
    const handles = new HandleReader(db, introspectTable(db, "handle"));
    const attachments = new AttachmentReader(db, introspectTable(db, "attachment"));

    assert.deepEqual(message.readSince(INITIAL_CURSOR), {
        rows: [],
        cursor: INITIAL_CURSOR,
        cursorChanged: false
    });
    const legacyCursor = { ...INITIAL_CURSOR, pendingScheduledRowIds: null };
    assert.deepEqual(message.readSince(legacyCursor), {
        rows: [],
        cursor: INITIAL_CURSOR,
        cursorChanged: true
    });
    assert.deepEqual(message.byGuid(["missing-guid"]), []);
    assert.deepEqual(handles.getHandles(), []);
    assert.equal(handles.getHandle("person@example.test"), undefined);
    assert.deepEqual(attachments.getMessageAttachments("missing-guid"), []);
});
