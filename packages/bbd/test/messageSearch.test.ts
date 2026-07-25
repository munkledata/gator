import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { introspectTable } from "../src/data/imessage/schema";
import { MessageReader } from "../src/data/imessage/MessageReader";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";

/** A message table (+ optional chat join) seeded for search. `date` is Apple/Cocoa nanos. */
function seed(rows: { guid: string; text: string; unixMs: number; fromMe?: 0 | 1; chatGuid?: string }[], opts: { withDate?: boolean } = {}): Database.Database {
    const db = new Database(":memory:");
    const dateCol = opts.withDate === false ? "" : "date INTEGER,";
    db.exec(
        `CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, ${dateCol} is_from_me INTEGER DEFAULT 0);
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT);
         CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);`
    );
    const chatId = new Map<string, number>();
    for (const r of rows) {
        const cols = ["guid", "text", "is_from_me", ...(opts.withDate === false ? [] : ["date"])];
        const vals = [r.guid, r.text, r.fromMe ?? 0, ...(opts.withDate === false ? [] : [unixMsToAppleNanos(r.unixMs)])];
        const info = db.prepare(`INSERT INTO message(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...vals);
        const msgRowId = Number(info.lastInsertRowid);
        if (r.chatGuid) {
            if (!chatId.has(r.chatGuid)) {
                const ci = db.prepare("INSERT INTO chat(guid) VALUES (?)").run(r.chatGuid);
                chatId.set(r.chatGuid, Number(ci.lastInsertRowid));
            }
            db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (?,?)").run(chatId.get(r.chatGuid), msgRowId);
        }
    }
    return db;
}

const reader = (db: Database.Database) => new MessageReader(db, introspectTable(db, "message"));
const guids = (rows: Record<string, unknown>[]) => rows.map(r => String(r["guid"]));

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
    const db2 = seed([{ guid: "u", text: "a_b", unixMs: 1 }, { guid: "x", text: "axb", unixMs: 2 }]);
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
        [{ guid: "g1", text: "find me", unixMs: 0 }, { guid: "g2", text: "find me", unixMs: 0 }],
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

test("search: a missing `text` column drops the text filter instead of crashing", () => {
    // Seed a message table WITHOUT a `text` column. The text filter must be skipped
    // (message.has('text') is false); if that guard were removed the WHERE would
    // reference a nonexistent `message.text` and sqlite would throw "no such column".
    const db = new Database(":memory:");
    db.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, date INTEGER, is_from_me INTEGER DEFAULT 0);");
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g1", unixMsToAppleNanos(1000));
    db.prepare("INSERT INTO message(guid, date) VALUES (?, ?)").run("g2", unixMsToAppleNanos(2000));
    // The text filter is silently ignored, so all rows come back (newest-first).
    assert.deepEqual(guids(reader(db).search({ text: "anything", limit: 10 })), ["g2", "g1"]);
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
