import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { StatsRangeV1 } from "@bluebubbles/protocol";
import { unixMsToAppleNanos } from "../../bbd/src/data/imessage/appleConstants";

interface StatsExpectation {
    messageCount: number;
    imageCount: number;
    videoCount: number;
    topGroup: string;
    bestFriend: string;
}

export const E2E_STATS_EXPECTATIONS = {
    "all-time": {
        messageCount: 15,
        imageCount: 15,
        videoCount: 5,
        topGroup: "Ancient Browser Group",
        bestFriend: "Ancient Browser Friend"
    },
    "365-days": {
        messageCount: 10,
        imageCount: 10,
        videoCount: 4,
        topGroup: "Year Browser Group",
        bestFriend: "Year Browser Friend"
    },
    // The oldest retained Year band is 100 days old, so these two windows share totals.
    "180-days": {
        messageCount: 10,
        imageCount: 10,
        videoCount: 4,
        topGroup: "Year Browser Group",
        bestFriend: "Year Browser Friend"
    },
    "30-days": {
        messageCount: 6,
        imageCount: 6,
        videoCount: 3,
        topGroup: "Month Browser Group",
        bestFriend: "Month Browser Friend"
    },
    "7-days": {
        messageCount: 3,
        imageCount: 3,
        videoCount: 2,
        topGroup: "Week Browser Group",
        bestFriend: "Week Browser Friend"
    },
    today: {
        messageCount: 1,
        imageCount: 1,
        videoCount: 1,
        topGroup: "Today Browser Group",
        bestFriend: "Today Browser Friend"
    }
} as const satisfies Record<StatsRangeV1, StatsExpectation>;

interface StatsChatDbFixture {
    messagesDir: string;
    chatDbPath: string;
}

/**
 * Build a small, on-disk chat.db inside the E2E temp directory. Every range has a distinct
 * winning chat/handle and count, so the browser test proves the real route and SQL cutoff changed.
 * The cursor is seeded past every fixture row before the daemon starts: the read watcher can query
 * this database, but it will never fan the synthetic rows out as live message events.
 */
export function createStatsChatDbFixture(userDataPath: string, now = new Date()): StatsChatDbFixture {
    const messagesDir = path.join(userDataPath, "Messages");
    const chatDbPath = path.join(messagesDir, "chat.db");
    fs.mkdirSync(messagesDir, { recursive: true, mode: 0o700 });

    const db = new Database(chatDbPath);
    db.exec(
        `CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
         CREATE TABLE message(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT,
            handle_id INTEGER,
            is_from_me INTEGER DEFAULT 0,
            date INTEGER
         );
         CREATE TABLE chat(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            guid TEXT,
            display_name TEXT,
            account_login TEXT
         );
         CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
         CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
         CREATE TABLE attachment(
            ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
            mime_type TEXT,
            uti TEXT
         );
         CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);`
    );

    const bands = [
        { name: "Ancient", daysAgo: 400, count: 5 },
        { name: "Year", daysAgo: 100, count: 4 },
        { name: "Month", daysAgo: 10, count: 3 },
        { name: "Week", daysAgo: 2, count: 2 },
        { name: "Today", daysAgo: 0, count: 1 }
    ] as const;
    const insertHandle = db.prepare("INSERT INTO handle(id) VALUES (?)");
    const insertChat = db.prepare("INSERT INTO chat(guid, display_name) VALUES (?, ?)");
    const insertMessage = db.prepare("INSERT INTO message(guid, handle_id, is_from_me, date) VALUES (?, ?, 0, ?)");
    const insertChatJoin = db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (?, ?)");
    const insertHandleJoin = db.prepare("INSERT INTO chat_handle_join(chat_id, handle_id) VALUES (?, ?)");
    const insertAttachment = db.prepare("INSERT INTO attachment(mime_type, uti) VALUES (?, ?)");
    const insertAttachmentJoin = db.prepare(
        "INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (?, ?)"
    );

    let lastRowId = 0;
    let maxDate = 0;
    const seed = db.transaction(() => {
        for (const band of bands) {
            const handleId = Number(insertHandle.run(`${band.name} Browser Friend`).lastInsertRowid);
            const chatId = Number(
                insertChat.run(`e2e-${band.name.toLowerCase()}-chat`, `${band.name} Browser Group`).lastInsertRowid
            );
            insertHandleJoin.run(chatId, handleId);
            const unixMs = new Date(
                now.getFullYear(),
                now.getMonth(),
                now.getDate() - band.daysAgo,
                12,
                0,
                0,
                0
            ).getTime();
            const appleDate = unixMsToAppleNanos(unixMs);
            maxDate = Math.max(maxDate, appleDate);

            for (let index = 0; index < band.count; index += 1) {
                const messageId = Number(
                    insertMessage.run(`e2e-${band.name.toLowerCase()}-${index + 1}`, handleId, appleDate)
                        .lastInsertRowid
                );
                lastRowId = Math.max(lastRowId, messageId);
                insertChatJoin.run(chatId, messageId);

                const imageId = Number(insertAttachment.run("image/png", "public.png").lastInsertRowid);
                insertAttachmentJoin.run(messageId, imageId);
                if (index === 0) {
                    const videoId = Number(insertAttachment.run("video/mp4", "public.mpeg-4").lastInsertRowid);
                    insertAttachmentJoin.run(messageId, videoId);
                }
            }
        }
    });
    seed();
    db.close();
    fs.chmodSync(chatDbPath, 0o600);

    fs.writeFileSync(
        path.join(userDataPath, "cursor.json"),
        JSON.stringify({
            lastRowId,
            maxDate,
            maxDateEdited: 0,
            maxDateRetracted: 0,
            maxDateDelivered: 0,
            maxDateRead: 0,
            maxDeleteDate: 0
        }),
        { mode: 0o600 }
    );

    return { messagesDir, chatDbPath };
}
