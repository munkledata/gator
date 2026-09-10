import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { StatsReader } from "../src/data/imessage/StatsReader";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";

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
            guid TEXT, handle_id INTEGER, is_from_me INTEGER DEFAULT 0, date INTEGER
         );
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, display_name TEXT);
         CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
         CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
         CREATE TABLE attachment(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT, mime_type TEXT, uti TEXT
         );`
    );

    const h = db.prepare("INSERT INTO handle(id) VALUES (?)");
    h.run("+15551111"); // ROWID 1 — the best friend
    h.run("+15552222"); // ROWID 2

    const m = db.prepare("INSERT INTO message(guid, handle_id, is_from_me, date) VALUES (?, ?, ?, ?)");
    m.run("m1", 1, 0, unixMsToAppleNanos(1_000));
    m.run("m2", 1, 0, unixMsToAppleNanos(2_000));
    m.run("m3", 1, 0, unixMsToAppleNanos(3_000)); // h1: 3 incoming
    m.run("m4", 2, 0, unixMsToAppleNanos(4_000)); // h2: 1 incoming
    m.run("m5", 0, 1, unixMsToAppleNanos(5_000)); // from me — excluded from bestFriend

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
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)").run(1, 1);
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)").run(2, 2);
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)").run(3, 3);
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)").run(4, 4);
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)").run(5, 5);
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)").run(5, 6);
    return db;
}

const DAY_MS = 86_400_000;
const RANGE_NOW = Date.UTC(2026, 7, 4, 18, 0, 0);
const RANGE_CUTOFFS = {
    day: RANGE_NOW - DAY_MS,
    week: RANGE_NOW - 7 * DAY_MS,
    month: RANGE_NOW - 30 * DAY_MS,
    year: RANGE_NOW - 365 * DAY_MS
} as const;

/**
 * Fifteen incoming messages split into successively smaller time bands. Every boundary has one
 * message exactly on it and another one millisecond before it. Each band has its own handle/group,
 * so filtering changes both winners as well as totals. Every message owns one image; the first in
 * each band also owns one video through the real message_attachment_join table.
 */
function seedRanges(): Database.Database {
    const db = new Database(":memory:");
    db.exec(
        `CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
         CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT, handle_id INTEGER, is_from_me INTEGER DEFAULT 0, date INTEGER
         );
         CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, display_name TEXT);
         CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
         CREATE TABLE attachment(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT, mime_type TEXT, uti TEXT
         );
         CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);`
    );

    const bands = [
        {
            name: "Legacy",
            dates: Array.from({ length: 5 }, () => RANGE_CUTOFFS.year - 1)
        },
        {
            name: "Year",
            dates: [
                RANGE_CUTOFFS.year,
                RANGE_CUTOFFS.year + DAY_MS,
                RANGE_CUTOFFS.year + 2 * DAY_MS,
                RANGE_CUTOFFS.month - 1
            ]
        },
        {
            name: "Month",
            dates: [RANGE_CUTOFFS.month, RANGE_CUTOFFS.month + DAY_MS, RANGE_CUTOFFS.week - 1]
        },
        {
            name: "Week",
            dates: [RANGE_CUTOFFS.week, RANGE_CUTOFFS.day - 1]
        },
        {
            name: "Today",
            dates: [RANGE_CUTOFFS.day]
        }
    ] as const;

    const insertHandle = db.prepare("INSERT INTO handle(id) VALUES (?)");
    const insertChat = db.prepare("INSERT INTO chat(display_name) VALUES (?)");
    const insertMessage = db.prepare("INSERT INTO message(guid, handle_id, is_from_me, date) VALUES (?, ?, 0, ?)");
    const insertChatJoin = db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (?, ?)");
    const insertAttachment = db.prepare("INSERT INTO attachment(mime_type, uti) VALUES (?, ?)");
    const insertAttachmentJoin = db.prepare(
        "INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)"
    );

    for (const band of bands) {
        const handleId = Number(insertHandle.run(`${band.name} Friend`).lastInsertRowid);
        const chatId = Number(insertChat.run(`${band.name} Group`).lastInsertRowid);
        band.dates.forEach((date, index) => {
            const messageId = Number(
                insertMessage.run(`${band.name.toLowerCase()}-${index + 1}`, handleId, unixMsToAppleNanos(date))
                    .lastInsertRowid
            );
            insertChatJoin.run(chatId, messageId);

            const imageId = Number(insertAttachment.run("image/png", "public.png").lastInsertRowid);
            insertAttachmentJoin.run(messageId, imageId);
            if (index === 0) {
                const videoId = Number(insertAttachment.run("video/mp4", "public.mpeg-4").lastInsertRowid);
                insertAttachmentJoin.run(messageId, videoId);
            }
        });
    }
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

test("snapshot applies one inclusive cutoff to messages, linked media, top group, and best friend", () => {
    const stats = new StatsReader(seedRanges());
    const cases = [
        {
            after: null,
            messageCount: 15,
            imageCount: 15,
            videoCount: 5,
            topGroup: "Legacy Group",
            bestFriend: "Legacy Friend"
        },
        {
            after: RANGE_CUTOFFS.year,
            messageCount: 10,
            imageCount: 10,
            videoCount: 4,
            topGroup: "Year Group",
            bestFriend: "Year Friend"
        },
        {
            after: RANGE_CUTOFFS.month,
            messageCount: 6,
            imageCount: 6,
            videoCount: 3,
            topGroup: "Month Group",
            bestFriend: "Month Friend"
        },
        {
            after: RANGE_CUTOFFS.week,
            messageCount: 3,
            imageCount: 3,
            videoCount: 2,
            topGroup: "Week Group",
            bestFriend: "Week Friend"
        },
        {
            after: RANGE_CUTOFFS.day,
            messageCount: 1,
            imageCount: 1,
            videoCount: 1,
            topGroup: "Today Group",
            bestFriend: "Today Friend"
        }
    ];

    for (const expected of cases) {
        assert.deepEqual(stats.snapshot(expected.after), expected);
    }
});

test("snapshot excludes Recently Deleted messages from every message-derived statistic", () => {
    const db = seed();
    db.exec("CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER)");
    db.exec(
        `INSERT INTO chat_recoverable_message_join(chat_id, message_id) VALUES
         (1, 1), (1, 2), (1, 3)`
    );

    assert.deepEqual(new StatsReader(db).snapshot(), {
        after: null,
        messageCount: 2,
        imageCount: 0,
        videoCount: 0,
        topGroup: "Work",
        bestFriend: "+15552222"
    });
});

test("snapshot degrades every field safely when chat.db schema is unavailable", () => {
    const stats = new StatsReader(new Database(":memory:"));
    assert.deepEqual(stats.snapshot(RANGE_CUTOFFS.day), {
        after: RANGE_CUTOFFS.day,
        messageCount: 0,
        imageCount: 0,
        videoCount: 0,
        topGroup: "N/A",
        bestFriend: "N/A"
    });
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
