import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { introspectTable } from "../src/data/imessage/schema";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";
import { MESSAGE_METADATA_BLOB_MAX_BYTES } from "../src/data/imessage/attributedBody";

/** A message table (+ optional chat join) seeded for search. `date` is Apple/Cocoa nanos. */
function seed(
    rows: {
        guid: string;
        text: string | null;
        attributedBody?: Buffer;
        messageSummaryInfo?: Buffer;
        unixMs: number;
        fromMe?: 0 | 1;
        chatGuid?: string;
    }[],
    opts: { withDate?: boolean } = {}
): Database.Database {
    const db = new Database(":memory:");
    const dateCol = opts.withDate === false ? "" : "date INTEGER,";
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, attributedBody BLOB, message_summary_info BLOB, ${dateCol} is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER, date_retracted INTEGER);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
         CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);`
    );
    const chatId = new Map<string, number>();
    for (const r of rows) {
        const cols = [
            "guid",
            "text",
            "attributedBody",
            "message_summary_info",
            "is_from_me",
            ...(opts.withDate === false ? [] : ["date"])
        ];
        const vals = [
            r.guid,
            r.text,
            r.attributedBody ?? null,
            r.messageSummaryInfo ?? null,
            r.fromMe ?? 0,
            ...(opts.withDate === false ? [] : [unixMsToAppleNanos(r.unixMs)])
        ];
        const info = db
            .prepare(`INSERT INTO message(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
            .run(...vals);
        const msgRowId = Number(info.lastInsertRowid);
        if (r.chatGuid) {
            if (!chatId.has(r.chatGuid)) {
                const ci = db.prepare("INSERT INTO chat(guid) VALUES (?)").run(r.chatGuid);
                chatId.set(r.chatGuid, Number(ci.lastInsertRowid));
            }
            db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (?,?)").run(
                chatId.get(r.chatGuid),
                msgRowId
            );
        }
    }
    return db;
}

const reader = (db: Database.Database) => new MessageReader(db, introspectTable(db, "message"));
const guids = (rows: Record<string, unknown>[]) => rows.map(r => String(r["guid"]));
const PURE_RETRACTION_SUMMARY = Buffer.from(
    "YnBsaXN0MDDRAQJScnChAxAACAsOEAAAAAAAAAEBAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAS",
    "base64"
);

function attributedBody(value: string): Buffer {
    const text = Buffer.from(value, "utf8");
    assert.ok(text.length > 0 && text.length < 0x80);
    return Buffer.concat([
        Buffer.from([0x04, 0x0b]), // stream version 4, signature length 11: the bytes every real blob starts with
        Buffer.from("streamtyped\0\0\0\0\0", "latin1"),
        Buffer.from("NSString", "latin1"),
        Buffer.from([0x2b, text.length]),
        text
    ]);
}

test("search: case-insensitive text LIKE, newest-first", () => {
    const db = seed([
        { guid: "g1", text: "Hello World", unixMs: 1000 },
        { guid: "g2", text: "goodbye world", unixMs: 2000 },
        { guid: "g3", text: "nothing", unixMs: 3000 }
    ]);
    assert.deepEqual(guids(reader(db).search({ text: "world", limit: 10 })), ["g2", "g1"]);
});

test("search: LIKE metacharacters in the term are matched literally (escaped)", () => {
    const db = seed([
        { guid: "lit", text: "50% off", unixMs: 1000 },
        { guid: "not", text: "50 percent", unixMs: 2000 }
    ]);
    // Without escaping, "%" would be a wildcard and match both. Escaped, only the literal "%" row.
    assert.deepEqual(guids(reader(db).search({ text: "50%", limit: 10 })), ["lit"]);
    // Underscore is also a wildcard that must be treated literally.
    const db2 = seed([
        { guid: "u", text: "a_b", unixMs: 1 },
        { guid: "x", text: "axb", unixMs: 2 }
    ]);
    assert.deepEqual(guids(reader(db2).search({ text: "a_b", limit: 10 })), ["u"]);
});

test("search: chatGuid filter scopes to that chat via the join", () => {
    const db = seed([
        { guid: "a1", text: "hi", unixMs: 1000, chatGuid: "chatA" },
        { guid: "b1", text: "hi", unixMs: 2000, chatGuid: "chatB" },
        { guid: "a2", text: "hi", unixMs: 3000, chatGuid: "chatA" }
    ]);
    assert.deepEqual(guids(reader(db).search({ chatGuid: "chatA", limit: 10 })), ["a2", "a1"]);
});

test("search: fromMe filter", () => {
    const db = seed([
        { guid: "me", text: "x", unixMs: 1000, fromMe: 1 },
        { guid: "them", text: "x", unixMs: 2000, fromMe: 0 }
    ]);
    assert.deepEqual(guids(reader(db).search({ fromMe: true, limit: 10 })), ["me"]);
    assert.deepEqual(guids(reader(db).search({ fromMe: false, limit: 10 })), ["them"]);
});

test("search: before/after time bounds (inclusive)", () => {
    const db = seed([
        { guid: "t1", text: "x", unixMs: 1000 },
        { guid: "t2", text: "x", unixMs: 2000 },
        { guid: "t3", text: "x", unixMs: 3000 }
    ]);
    assert.deepEqual(guids(reader(db).search({ after: 2000, limit: 10 })), ["t3", "t2"]);
    assert.deepEqual(guids(reader(db).search({ before: 2000, limit: 10 })), ["t2", "t1"]);
    assert.deepEqual(guids(reader(db).search({ after: 2000, before: 2000, limit: 10 })), ["t2"]);
});

test("search: limit + offset paginate; asc reverses order", () => {
    const db = seed([
        { guid: "a", text: "x", unixMs: 1000 },
        { guid: "b", text: "x", unixMs: 2000 },
        { guid: "c", text: "x", unixMs: 3000 }
    ]);
    assert.deepEqual(guids(reader(db).search({ sort: "asc", limit: 2, offset: 1 })), ["b", "c"]);
    assert.deepEqual(guids(reader(db).search({ limit: 2, offset: 0 })), ["c", "b"]);
});

test("search: no `date` column degrades to ROWID ordering (no crash)", () => {
    const db = seed(
        [
            { guid: "g1", text: "find me", unixMs: 0 },
            { guid: "g2", text: "find me", unixMs: 0 }
        ],
        { withDate: false }
    );
    // Ordered by ROWID desc; time bounds are simply ignored when there's no date column.
    assert.deepEqual(guids(reader(db).search({ text: "find", before: 5, limit: 10 })), ["g2", "g1"]);
});

test("search: an empty message table returns [] (no matches, no crash)", () => {
    const db = seed([]);
    assert.deepEqual(reader(db).search({ text: "anything", limit: 10 }), []);
    assert.deepEqual(reader(db).search({ chatGuid: "nope", limit: 10 }), []);
    assert.deepEqual(reader(db).search({ limit: 10 }), []);
});

test("search: a message table with no projectable columns degrades to [] without querying", () => {
    // A `message` table whose columns don't overlap WANTED_MESSAGE_COLUMNS at all, so
    // ColumnSet.project() yields [] and the `#columns.length === 0` guard short-circuits.
    // If that guard were removed the SELECT list would be empty ("SELECT  FROM message"),
    // a SQL syntax error — so this returning [] proves the query is never built.
    const db = new Database(":memory:");
    db.exec("CREATE TABLE message(foo TEXT, bar INTEGER);");
    db.prepare("INSERT INTO message(foo, bar) VALUES (?, ?)").run("hi", 1);
    assert.deepEqual(reader(db).search({ text: "hi", limit: 10 }), []);
    assert.deepEqual(reader(db).search({ limit: 10 }), []);
});

test("search: a missing `text` column fails closed instead of returning an unfiltered page", () => {
    // Seed a message table WITHOUT a `text` column. A stale client can still call the endpoint
    // after the capability goes false, so the reader itself must return no rows rather than
    // silently dropping the text predicate and exposing unrelated recent messages.
    const db = new Database(":memory:");
    db.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, is_from_me INTEGER DEFAULT 0);"
    );
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g1", unixMsToAppleNanos(1000));
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g2", unixMsToAppleNanos(2000));
    const searchReader = reader(db);
    assert.equal(searchReader.supportsTextSearch, false);
    assert.deepEqual(guids(searchReader.search({ text: "anything", limit: 10 })), []);
});

test("search: capability requires both text filtering and portable GUID identity", () => {
    const complete = seed([{ guid: "g1", text: "find me", unixMs: 1000 }]);
    assert.equal(reader(complete).supportsTextSearch, true);

    const noGuid = new Database(":memory:");
    noGuid.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT);");
    assert.equal(reader(noGuid).supportsTextSearch, false);

    const noDate = seed([{ guid: "g1", text: "find me", unixMs: 0 }], { withDate: false });
    assert.equal(reader(noDate).supportsTextSearch, false);

    const noSummary = new Database(":memory:");
    noSummary.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, date INTEGER, associated_message_type INTEGER, date_retracted INTEGER);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT);
         CREATE TABLE chat_message_join(message_id INTEGER, chat_id INTEGER);`
    );
    assert.equal(reader(noSummary).supportsTextSearch, false);

    const noRouting = new Database(":memory:");
    noRouting.exec(
        "CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER); CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT);"
    );
    assert.equal(reader(noRouting).supportsTextSearch, false);

    const degradedRoutingSchemas = [
        {
            name: "message ROWID",
            message: "CREATE TABLE message(guid TEXT, text TEXT, date INTEGER)",
            chat: "CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT)",
            join: "CREATE TABLE chat_message_join(message_id INTEGER, chat_id INTEGER)"
        },
        {
            name: "chat ROWID",
            message: "CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER)",
            chat: "CREATE TABLE chat(guid TEXT)",
            join: "CREATE TABLE chat_message_join(message_id INTEGER, chat_id INTEGER)"
        },
        {
            name: "chat GUID",
            message: "CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER)",
            chat: "CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, display_name TEXT)",
            join: "CREATE TABLE chat_message_join(message_id INTEGER, chat_id INTEGER)"
        },
        {
            name: "join message_id",
            message: "CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER)",
            chat: "CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT)",
            join: "CREATE TABLE chat_message_join(chat_id INTEGER)"
        },
        {
            name: "join chat_id",
            message: "CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER)",
            chat: "CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT)",
            join: "CREATE TABLE chat_message_join(message_id INTEGER)"
        }
    ];
    for (const degraded of degradedRoutingSchemas) {
        const db = new Database(":memory:");
        db.exec(`${degraded.message}; ${degraded.chat}; ${degraded.join};`);
        assert.equal(reader(db).supportsTextSearch, false, `missing ${degraded.name}`);
    }

    const malformedRecovery = seed([{ guid: "g1", text: "find me", unixMs: 1000 }]);
    malformedRecovery.exec("CREATE TABLE chat_recoverable_message_join(delete_date INTEGER);");
    assert.equal(reader(malformedRecovery).supportsTextSearch, false);
});

test("search: capability fails closed without the overlay classification column", () => {
    const db = seed([{ guid: "g1", text: "find me", unixMs: 1000, chatGuid: "chat" }]);
    db.exec("ALTER TABLE message DROP COLUMN associated_message_type;");

    assert.equal(reader(db).supportsTextSearch, false);
});

test("search: capability fails closed without the retraction marker column", () => {
    const db = seed([{ guid: "g1", text: "find me", unixMs: 1000, chatGuid: "chat" }]);
    db.exec("ALTER TABLE message DROP COLUMN date_retracted;");

    assert.equal(reader(db).supportsTextSearch, false);
});

test("bounded search: equal timestamps use portable GUID ordering", () => {
    const db = seed([
        { guid: "z-guid", text: "same match", unixMs: 1000, chatGuid: "chat" },
        { guid: "a-guid", text: "same match", unixMs: 1000, chatGuid: "chat" }
    ]);
    assert.deepEqual(guids(reader(db).searchBoundedText("match", 10)), ["a-guid", "z-guid"]);
});

test("bounded search: finds attributedBody-only text using the same fallback as serialization", () => {
    const db = seed([
        {
            guid: "edited",
            text: "",
            attributedBody: attributedBody("Edited needle from attributed body"),
            unixMs: 2000,
            chatGuid: "chat"
        },
        {
            guid: "plain-text-wins",
            text: "Current plain body",
            attributedBody: attributedBody("Stale needle must not match"),
            unixMs: 3000,
            chatGuid: "chat"
        },
        {
            guid: "null-text",
            text: null,
            attributedBody: attributedBody("SMS needle fallback"),
            unixMs: 1000,
            chatGuid: "chat"
        },
        {
            guid: "malformed",
            text: "",
            attributedBody: Buffer.from("malformed needle", "utf8"),
            unixMs: 4000,
            chatGuid: "chat"
        },
        {
            guid: "oversized",
            text: "",
            attributedBody: Buffer.alloc(MESSAGE_METADATA_BLOB_MAX_BYTES + 1, 0x61),
            unixMs: 5000,
            chatGuid: "chat"
        },
        {
            guid: "partially-retracted",
            text: "Retracted needle must not match",
            messageSummaryInfo: PURE_RETRACTION_SUMMARY,
            unixMs: 6000,
            chatGuid: "chat"
        },
        {
            guid: "malformed-summary",
            text: "Ambiguous needle must not match",
            messageSummaryInfo: Buffer.from("bplist00-truncated", "utf8"),
            unixMs: 7000,
            chatGuid: "chat"
        }
    ]);

    const searchReader = reader(db);
    assert.equal(searchReader.supportsTextSearch, true);
    assert.deepEqual(guids(searchReader.searchBoundedText("needle", 50)), ["edited", "null-text"]);
});

test("bounded search: excludes unroutable, empty-guid, overlay, retracted, and Recently Deleted hits", () => {
    const db = seed([
        { guid: "ordinary", text: "private match", unixMs: 1000, chatGuid: "chat" },
        { guid: "unroutable", text: "private match", unixMs: 2000 },
        { guid: "empty-guid", text: "private match", unixMs: 3000, chatGuid: "chat" },
        { guid: "overlay", text: "private match", unixMs: 4000, chatGuid: "chat" },
        { guid: "retracted", text: "private match", unixMs: 5000, chatGuid: "chat" },
        { guid: "deleted", text: "private match", unixMs: 6000, chatGuid: "chat" }
    ]);
    db.prepare("UPDATE message SET guid = '' WHERE guid = 'empty-guid'").run();
    db.prepare("UPDATE message SET associated_message_type = 2001 WHERE guid = 'overlay'").run();
    db.prepare("UPDATE message SET date_retracted = 99 WHERE guid = 'retracted'").run();
    db.exec("CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER, delete_date INTEGER);");
    const deleted = db.prepare("SELECT ROWID FROM message WHERE guid = 'deleted'").get() as { ROWID: number };
    const chat = db.prepare("SELECT ROWID FROM chat WHERE guid = 'chat'").get() as { ROWID: number };
    db.prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id, delete_date) VALUES (?, ?, ?)").run(
        chat.ROWID,
        deleted.ROWID,
        100
    );

    assert.deepEqual(guids(reader(db).searchBoundedText("match", 50)), ["ordinary"]);
});

test("search: a missing `is_from_me` column drops the fromMe filter instead of crashing", () => {
    // Seed a message table WITHOUT an `is_from_me` column. The fromMe filter must be
    // skipped; if the message.has('is_from_me') guard were removed the WHERE would
    // reference a nonexistent column and sqlite would throw "no such column".
    const db = new Database(":memory:");
    db.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER);");
    db.prepare("INSERT INTO message(guid, text, date) VALUES (?, ?, ?)").run("g1", "x", unixMsToAppleNanos(1000));
    db.prepare("INSERT INTO message(guid, text, date) VALUES (?, ?, ?)").run("g2", "x", unixMsToAppleNanos(2000));
    // The fromMe filter is silently ignored, so all rows come back regardless of value.
    assert.deepEqual(guids(reader(db).search({ fromMe: true, limit: 10 })), ["g2", "g1"]);
    assert.deepEqual(guids(reader(db).search({ fromMe: false, limit: 10 })), ["g2", "g1"]);
});
