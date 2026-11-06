import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ColumnSet, introspectTable } from "../src/data/imessage/schema";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { HandleReader } from "../src/data/imessage/HandleReader";
import { AttachmentReader } from "../src/data/imessage/AttachmentReader";
import { ChatReader } from "../src/data/imessage/ChatReader";
import { INITIAL_CURSOR } from "../src/data/imessage/cursor";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";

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
            date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0, message_summary_info BLOB,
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
    assert.equal(
        reader.supportsTextSearch,
        true,
        "fixture reaches deletion filtering instead of the unsupported-schema gate"
    );
    const guids = (rows: Record<string, unknown>[]) => rows.map(row => row["guid"]);

    assert.deepEqual(guids(reader.readSince(INITIAL_CURSOR).rows), ["active"]);
    assert.deepEqual(guids(reader.queryAfter({ afterRowId: 0, limit: 10 })), ["active"]);
    assert.deepEqual(guids(reader.queryAfter({ afterTimestamp: Date.UTC(2001, 0, 1), limit: 10 })), ["active"]);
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
    assert.equal(chats.hasMessageInChat("chat-guid", "active"), true);
    assert.equal(chats.hasMessageInChat("chat-guid", "deleted"), false);
    assert.equal(chats.hasMessageInChat("different-chat", "active"), false);

    const attachments = new AttachmentReader(db, introspectTable(db, "attachment"));
    assert.deepEqual(guids(attachments.getMessageAttachments("active")), ["active-attachment"]);
    assert.deepEqual(attachments.getMessageAttachments("deleted"), []);
    const attachmentBatch = attachments.getMessageAttachmentsBatch(["active", "deleted"]);
    assert.deepEqual(guids(attachmentBatch.get("active") ?? []), ["active-attachment"]);
    assert.equal(attachmentBatch.has("deleted"), false);
});

test("narrow edit eligibility requires one recent sent plain-text part with no retraction or attachment", () => {
    const now = 1_800_000_000_000;
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE chat(
            ROWID INTEGER PRIMARY KEY, guid TEXT, service_name TEXT, style INTEGER
        );
        CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER,
            date_retracted INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 1,
            is_sent INTEGER DEFAULT 1, is_audio_message INTEGER DEFAULT 0,
            item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0,
            balloon_bundle_id TEXT, part_count INTEGER DEFAULT 1
        );
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO chat VALUES (1, 'iMessage;-;+15551234567', 'iMessage', 45);
        INSERT INTO message(ROWID, guid, text, date)
            VALUES (1, 'message-guid', 'original text', ${unixMsToAppleNanos(now - 60_000)});
        INSERT INTO chat_message_join VALUES (1, 1);`
    );
    const reader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message")
    });

    assert.equal(reader.isMessageEligibleForEdit("iMessage;-;+15551234567", "message-guid", now), true);
    db.prepare("UPDATE message SET date = ? WHERE ROWID = 1").run(unixMsToAppleNanos(now - 15 * 60_000 - 1));
    assert.equal(reader.isMessageEligibleForEdit("iMessage;-;+15551234567", "message-guid", now), false);
    db.prepare("UPDATE message SET date = ?, date_retracted = 1 WHERE ROWID = 1").run(unixMsToAppleNanos(now - 60_000));
    assert.equal(reader.isMessageEligibleForEdit("iMessage;-;+15551234567", "message-guid", now), false);
    db.prepare("UPDATE message SET date_retracted = 0 WHERE ROWID = 1").run();
    db.prepare("INSERT INTO message_attachment_join VALUES (1, 99)").run();
    assert.equal(reader.isMessageEligibleForEdit("iMessage;-;+15551234567", "message-guid", now), false);
});

test("narrow unsend eligibility enforces the two-minute ordinary part-zero envelope", () => {
    const now = 1_800_000_000_000;
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE chat(
            ROWID INTEGER PRIMARY KEY, guid TEXT, service_name TEXT, style INTEGER
        );
        CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, subject TEXT,
            date INTEGER, date_retracted INTEGER DEFAULT 0, message_summary_info BLOB,
            is_from_me INTEGER DEFAULT 1, is_sent INTEGER DEFAULT 1,
            error INTEGER DEFAULT 0,
            is_audio_message INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
            associated_message_guid TEXT, associated_message_type INTEGER DEFAULT 0,
            balloon_bundle_id TEXT, expressive_send_style_id TEXT,
            thread_originator_guid TEXT, thread_originator_part TEXT,
            reply_to_guid TEXT, part_count INTEGER DEFAULT 1,
            schedule_type INTEGER DEFAULT 0, schedule_state INTEGER DEFAULT 0
        );
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO chat VALUES (1, 'iMessage;-;+15551234567', 'iMessage', 45);
        INSERT INTO message(ROWID, guid, text, date)
            VALUES (1, 'message-guid', 'original text', ${unixMsToAppleNanos(now - 30_000)});
        INSERT INTO chat_message_join VALUES (1, 1);`
    );
    const reader = new ChatReader(db, {
        chat: introspectTable(db, "chat"),
        message: introspectTable(db, "message")
    });
    const eligible = () => reader.isMessageEligibleForUnsend("iMessage;-;+15551234567", "message-guid", now);

    assert.equal(eligible(), true);
    db.prepare("UPDATE message SET reply_to_guid = 'previous-conversation-message' WHERE ROWID = 1").run();
    assert.equal(eligible(), true, "a non-threaded conversation backreference does not prove a quoted reply");
    db.prepare("UPDATE message SET thread_originator_guid = 'thread-root' WHERE ROWID = 1").run();
    assert.equal(eligible(), false, "an actual thread originator rejects unsend");
    db.prepare(
        "UPDATE message SET thread_originator_guid = NULL, thread_originator_part = '0:0:1' WHERE ROWID = 1"
    ).run();
    assert.equal(eligible(), false, "an orphaned thread-originator part also rejects unsend");
    db.prepare("UPDATE message SET thread_originator_part = NULL WHERE ROWID = 1").run();
    assert.equal(eligible(), true);
    db.prepare("UPDATE message SET date = ? WHERE ROWID = 1").run(unixMsToAppleNanos(now - 2 * 60_000 - 1));
    assert.equal(eligible(), false);
    db.prepare("UPDATE message SET date = ?, expressive_send_style_id = 'effect' WHERE ROWID = 1").run(
        unixMsToAppleNanos(now - 30_000)
    );
    assert.equal(eligible(), false);
    db.prepare(
        "UPDATE message SET expressive_send_style_id = NULL, schedule_type = 2, schedule_state = 1 WHERE ROWID = 1"
    ).run();
    assert.equal(eligible(), false);
    db.prepare("UPDATE message SET schedule_type = 0, schedule_state = 0 WHERE ROWID = 1").run();
    db.prepare("INSERT INTO message_attachment_join VALUES (1, 99)").run();
    assert.equal(eligible(), false);
    db.prepare("DELETE FROM message_attachment_join").run();
    db.prepare("UPDATE message SET error = 1 WHERE ROWID = 1").run();
    assert.equal(eligible(), false);
    const editedPartZeroSummary = Buffer.from(
        "YnBsaXN0MDDRAQJSZWPRAwRRMKEF0gYHCAlRZFF0I0HGTHu7/68WTxAdc3RyZWFtdHlwZWROU1N0cmluZysIb3JpZ2luYWwICw4RExUaHB4nAAAAAAAAAQEAAAAAAAAACgAAAAAAAAAAAAAAAAAAAEc=",
        "base64"
    );
    db.prepare("UPDATE message SET error = 0, message_summary_info = ? WHERE ROWID = 1").run(editedPartZeroSummary);
    assert.equal(eligible(), false);
    const emptyEditedPartsSummary = Buffer.from(
        "YnBsaXN0MDDRAQJSZWPQCAsOAAAAAAAAAQEAAAAAAAAAAwAAAAAAAAAAAAAAAAAAAA8=",
        "base64"
    );
    db.prepare("UPDATE message SET message_summary_info = ? WHERE ROWID = 1").run(emptyEditedPartsSummary);
    assert.equal(eligible(), true);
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

// ── First run / lost cursor seeding (B4) ────────────────────────────────────────────────────────

test("seedCursor lands where a full read from the initial cursor would, without reading the rows", () => {
    const db = seed();
    db.prepare("UPDATE message SET date_edited = ? WHERE guid = ?").run(5000, "g1");
    const reader = new MessageReader(db, introspectTable(db, "message"));
    const fullRead = reader.readSince(INITIAL_CURSOR).cursor;

    const seeded = reader.seedCursor({ ...INITIAL_CURSOR, maxDeleteDate: 777 });
    assert.deepEqual(seeded, { ...fullRead, maxDeleteDate: 777 }, "same marks; the deletion mark is the caller's");
    assert.equal(seeded.lastRowId, 2);
    assert.equal(seeded.maxDate, 2000);
    assert.equal(seeded.maxDateEdited, 5000);
    assert.deepEqual(reader.readSince(seeded).rows, [], "nothing already in chat.db qualifies again");

    db.prepare("INSERT INTO message(guid, text, date) VALUES (?, ?, ?)").run("g3", "new", 3000);
    assert.deepEqual(
        reader.readSince(seeded).rows.map(row => row["guid"]),
        ["g3"],
        "a message that arrives later is read normally"
    );
});

test("seedCursor on an empty table, or a schema without date columns, stays at the initial marks", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT)");
    const reader = new MessageReader(db, introspectTable(db, "message"));
    assert.deepEqual(reader.seedCursor(INITIAL_CURSOR), INITIAL_CURSOR);
    db.prepare("INSERT INTO message(guid) VALUES (?)").run("g1");
    assert.deepEqual(reader.seedCursor(INITIAL_CURSOR), { ...INITIAL_CURSOR, lastRowId: 1 });
});

test("seedCursor keeps a pending Send-Later row's date out of the watermark and keeps watching its ROWID", () => {
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, " +
            "date_delivered INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0, " +
            "schedule_type INTEGER DEFAULT 0, schedule_state INTEGER DEFAULT 0)"
    );
    const ordinary = unixMsToAppleNanos(Date.UTC(2020, 0, 1));
    const scheduledFor = unixMsToAppleNanos(Date.UTC(2020, 6, 1));
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("plain", ordinary);
    db.prepare("INSERT INTO message(guid, date, schedule_type, schedule_state, is_sent) VALUES (?, ?, 2, 2, 1)").run(
        "pending",
        scheduledFor
    );
    db.prepare(
        "INSERT INTO message(guid, date, date_delivered, schedule_type, schedule_state, is_sent) VALUES (?, ?, ?, 2, 3, 1)"
    ).run("sent", scheduledFor - 1, scheduledFor + 5);
    const reader = new MessageReader(db, introspectTable(db, "message"));

    const seeded = reader.seedCursor(INITIAL_CURSOR);
    assert.equal(seeded.lastRowId, 3);
    assert.equal(seeded.maxDate, ordinary, "scheduled base dates never seed the ordinary watermark");
    assert.equal(seeded.maxDateDelivered, scheduledFor + 5, "a scheduled row's receipt dates fold normally");
    assert.deepEqual(seeded.pendingScheduledRowIds, [2], "the pending row stays watched until it sends");
    assert.deepEqual(seeded, reader.readSince(INITIAL_CURSOR).cursor, "identical to the position a full read reaches");
    assert.deepEqual(reader.readSince(seeded).rows, [], "the pending row stays suppressed, nothing else qualifies");

    db.prepare("UPDATE message SET schedule_state = 3 WHERE ROWID = 2").run(); // the scheduled send happens
    const sent = reader.readSince(seeded);
    assert.deepEqual(
        sent.rows.map(row => row["guid"]),
        ["pending"],
        "the watched row is read once when it sends"
    );
    assert.deepEqual(sent.cursor.pendingScheduledRowIds, [], "and then leaves the watch");
});

test("seedCursor throws instead of starting from 0 when chat.db cannot be read", () => {
    const db = seed();
    const reader = new MessageReader(db, introspectTable(db, "message"));
    db.close();
    assert.throws(() => reader.seedCursor(INITIAL_CURSOR), /not open/);
});
