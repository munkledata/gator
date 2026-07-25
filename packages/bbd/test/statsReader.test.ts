import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { StatsReader } from "../src/data/imessage/StatsReader";

/**
 * A small, realistic chat.db fixture. Two handles, five messages (four incoming,
 * one from me), four chats (two named, one empty-named, one NULL-named), and a
 * spread of attachment media types straddling every filter boundary.
 */
function seed(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
         CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT, handle_id INTEGER, is_from_me INTEGER DEFAULT 0
         );
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, display_name TEXT);
         CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
         CREATE TABLE attachment(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT, mime_type TEXT, uti TEXT
         );`
    );

    const h = db.prepare("INSERT INTO handle(id) VALUES (?)");
    h.run("+15551111"); // ROWID 1 — the best friend
    h.run("+15552222"); // ROWID 2

    const m = db.prepare("INSERT INTO message(guid, handle_id, is_from_me) VALUES (?, ?, ?)");
    m.run("m1", 1, 0);
    m.run("m2", 1, 0);
    m.run("m3", 1, 0); // h1: 3 incoming
    m.run("m4", 2, 0); // h2: 1 incoming
    m.run("m5", 0, 1); // from me — excluded from bestFriend

    const c = db.prepare("INSERT INTO chat(display_name) VALUES (?)");
    c.run("Family"); // ROWID 1
    c.run("Work"); // ROWID 2
    c.run(""); // ROWID 3 — empty name, excluded from group counts
    c.run(null); // ROWID 4 — NULL name, excluded

    const j = db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (?, ?)");
    j.run(1, 1);
    j.run(1, 2);
    j.run(1, 3); // Family: 3 messages
    j.run(2, 4); // Work: 1 message
    j.run(3, 1); // empty-named chat DOES have a joined message — only the display_name filter excludes it
    j.run(4, 2); // NULL-named chat DOES have a joined message — only the display_name filter excludes it

    const a = db.prepare("INSERT INTO attachment(mime_type, uti) VALUES (?, ?)");
    a.run("image/png", "public.png");
    a.run("image/jpeg", "public.jpeg"); // 2 images
    a.run("video/mp4", "public.mpeg-4"); // 1 video
    a.run("text/x-vlocation", null); // location by mime_type
    a.run(null, "public.vlocation"); // location by uti
    a.run("application/pdf", "com.adobe.pdf"); // neither image/video/location
    return db;
}

test("scalar count methods return correct totals against a seeded DB", () => {
    const stats = new StatsReader(seed());
    assert.equal(stats.messageCount(), 5);
    assert.equal(stats.chatCount(), 4);
    assert.equal(stats.handleCount(), 2);
});

test("attachmentCount returns the total wrapped as [{ media_count }]", () => {
    const stats = new StatsReader(seed());
    assert.deepEqual(stats.attachmentCount(), [{ media_count: 6 }]);
});

test("media-type filters partition attachments across each boundary", () => {
    const stats = new StatsReader(seed());
    // 6 attachments: 2 image/*, 1 video/*, 2 locations, 1 pdf (matches nothing).
    assert.deepEqual(stats.imageCount(), [{ media_count: 2 }]);
    assert.deepEqual(stats.videoCount(), [{ media_count: 1 }]);
    // location matches EITHER mime_type = 'text/x-vlocation' OR uti = 'public.vlocation'.
    assert.deepEqual(stats.locationCount(), [{ media_count: 2 }]);
});

test("groupMessageCounts ranks named group chats by message count, excluding blank/NULL names", () => {
    const stats = new StatsReader(seed());
    assert.deepEqual(stats.groupMessageCounts(), [
        { group_name: "Family", message_count: 3 },
        { group_name: "Work", message_count: 1 }
    ]);
});

test("bestFriend is the most-messaged incoming handle (is_from_me = 0 only)", () => {
    const stats = new StatsReader(seed());
    assert.equal(stats.bestFriend(), "+15551111");
});

test("bestFriend falls back to N/A when there are handles but no incoming messages", () => {
    const db = seed();
    db.exec("DELETE FROM message WHERE is_from_me = 0");
    const stats = new StatsReader(db);
    assert.equal(stats.bestFriend(), "N/A");
});

test("every method degrades to its documented zero/empty fallback on an empty DB (no tables)", () => {
    // The #safe wrapper's reason to exist: schema drift / a bare DB must not throw.
    const stats = new StatsReader(new Database(":memory:"));
    assert.equal(stats.messageCount(), 0);
    assert.equal(stats.chatCount(), 0);
    assert.equal(stats.handleCount(), 0);
    assert.deepEqual(stats.attachmentCount(), [{ media_count: 0 }]);
    assert.deepEqual(stats.locationCount(), [{ media_count: 0 }]);
    assert.deepEqual(stats.imageCount(), [{ media_count: 0 }]);
    assert.deepEqual(stats.videoCount(), [{ media_count: 0 }]);
    assert.deepEqual(stats.groupMessageCounts(), []);
    assert.equal(stats.bestFriend(), "N/A");
});
