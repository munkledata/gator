import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConversationExporter, chatFileName } from "../src/message-backup/ConversationExporter";
import { emptyManifest } from "../src/message-backup/manifest";

/** A 2-chat fixture in the readOperations.test.ts style. */
function seed(): Database.Database {
    const db = new Database(":memory:");
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
    `);
    db.prepare("INSERT INTO handle(id, country, service) VALUES (?,?,?)").run("+1111", "us", "iMessage");
    const c = db.prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?,?,?,?)");
    c.run("iMessage;-;+1111", "+1111", "Alice", 45); // chat 1
    c.run("iMessage;+;chat99", "chat99", "Group / Fun!", 43); // chat 2
    const m = db.prepare("INSERT INTO message(guid, text, date, is_from_me) VALUES (?,?,?,?)");
    m.run("m-old", "hello", 1000, 0); // msg 1 → chat 1
    m.run("m-new", "world", 2000, 1); // msg 2 → chat 1
    m.run("g-1", "group msg", 1500, 0); // msg 3 → chat 2
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,1),(1,2),(2,3)").run();
    db.prepare("INSERT INTO chat_handle_join(chat_id, handle_id) VALUES (1,1)").run();
    db.prepare("INSERT INTO attachment(guid, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?)")
        .run("att-1", "image/png", "pic.png", 4096);
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (2,1)").run();
    return db;
}

function tmpRoot() {
    return mkdtempSync(path.join(tmpdir(), "gator-export-"));
}

test("export writes one JSON per chat: chronological messages, participants, attachment metadata", async () => {
    const db = seed();
    const root = tmpRoot();
    try {
        const exporter = new ConversationExporter(db);
        const manifest = emptyManifest();
        const result = await exporter.exportChanged(root, manifest, { nowMs: 12345 });

        assert.equal(result.exported, 2);
        assert.equal(result.skipped, 0);

        const dir = path.join(root, "conversations");
        const files = readdirSync(dir).sort();
        assert.equal(files.length, 2);
        // Sanitized name + guid hash; no .partial leftovers.
        assert.ok(files.every(f => /^[A-Za-z0-9._-]+-[0-9a-f]{8}\.json$/.test(f)), `bad names: ${files}`);

        const alice = JSON.parse(
            readFileSync(path.join(dir, chatFileName({ display_name: "Alice", chat_identifier: "+1111" }, "iMessage;-;+1111")), "utf8")
        );
        assert.equal(alice.exportedAt, 12345);
        assert.equal(alice.chat.guid, "iMessage;-;+1111");
        assert.equal(alice.chat.displayName, "Alice");
        assert.equal(alice.chat.participants.length, 1);
        assert.equal(alice.chat.participants[0].address, "+1111");
        // Chronological (oldest first), wire-shaped fields.
        assert.deepEqual(alice.messages.map((m: { guid: string }) => m.guid), ["m-old", "m-new"]);
        assert.equal(alice.messages[0].text, "hello");
        assert.equal(alice.messages[1].isFromMe, true);
        // Attachment metadata is embedded so its guid locates the file under attachments/.
        assert.equal(alice.messages[1].attachments.length, 1);
        assert.equal(alice.messages[1].attachments[0].guid, "att-1");
        assert.equal(alice.messages[0].attachments.length, 0);
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("unchanged chats are skipped; a new message re-exports only that chat", async () => {
    const db = seed();
    const root = tmpRoot();
    try {
        const exporter = new ConversationExporter(db);
        const manifest = emptyManifest();
        await exporter.exportChanged(root, manifest);

        // Nothing changed → everything skipped, files untouched.
        const aliceFile = path.join(root, "conversations", chatFileName({ display_name: "Alice" }, "iMessage;-;+1111"));
        const groupFile = path.join(
            root,
            "conversations",
            chatFileName({ display_name: "Group / Fun!" }, "iMessage;+;chat99")
        );
        const aliceMtime = statSync(aliceFile).mtimeMs;
        const groupMtime = statSync(groupFile).mtimeMs;

        const second = await exporter.exportChanged(root, manifest);
        assert.equal(second.exported, 0);
        assert.equal(second.skipped, 2);
        assert.equal(statSync(aliceFile).mtimeMs, aliceMtime);
        assert.equal(statSync(groupFile).mtimeMs, groupMtime);

        // A new message in Alice's chat → only that chat re-exports.
        db.prepare("INSERT INTO message(guid, text, date) VALUES (?,?,?)").run("m-3", "again", 3000);
        db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,4)").run();
        const third = await exporter.exportChanged(root, manifest);
        assert.equal(third.exported, 1);
        assert.equal(third.skipped, 1);
        assert.equal(statSync(groupFile).mtimeMs, groupMtime, "unchanged chat file rewritten");
        const alice = JSON.parse(readFileSync(aliceFile, "utf8"));
        assert.equal(alice.messages.length, 3);
        assert.equal(alice.messages[2].guid, "m-3");
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a chat row with a non-string (NULL) guid is skipped, not exported or counted", async () => {
    const db = seed();
    const root = tmpRoot();
    try {
        // A malformed chat row whose guid is NULL — the export must skip it silently.
        db.prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?,?,?,?)").run(
            null,
            "broken",
            "Broken",
            45
        );

        const exporter = new ConversationExporter(db);
        const result = await exporter.exportChanged(root, emptyManifest(), { nowMs: 12345 });

        // Only the two valid chats are exported; the guid-less row is neither exported nor skipped.
        assert.equal(result.exported, 2);
        assert.equal(result.skipped, 0);

        const files = readdirSync(path.join(root, "conversations"));
        assert.equal(files.length, 2, `guid-less chat must not write a file: ${files}`);
        assert.ok(!files.some(f => f.startsWith("Broken-")), `no file for the malformed chat: ${files}`);
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("deleting a non-newest message re-exports the chat: messageCount alone trips the fingerprint", async () => {
    const db = seed();
    const root = tmpRoot();
    try {
        const exporter = new ConversationExporter(db);
        const manifest = emptyManifest();
        await exporter.exportChanged(root, manifest);

        const aliceFile = path.join(root, "conversations", chatFileName({ display_name: "Alice" }, "iMessage;-;+1111"));
        assert.equal(JSON.parse(readFileSync(aliceFile, "utf8")).messages.length, 2);

        // Delete m-old (date 1000), the OLDER of Alice's two messages: maxMessageDate stays 2000,
        // only messageCount drops (2 → 1). If the fingerprint ignored count, this would be missed.
        db.prepare("DELETE FROM chat_message_join WHERE message_id = (SELECT ROWID FROM message WHERE guid = 'm-old')").run();
        db.prepare("DELETE FROM message WHERE guid = 'm-old'").run();

        const second = await exporter.exportChanged(root, manifest);
        assert.equal(second.exported, 1, "count-only change must re-export Alice");
        assert.equal(second.skipped, 1, "the unchanged group chat stays skipped");

        const alice = JSON.parse(readFileSync(aliceFile, "utf8"));
        assert.deepEqual(alice.messages.map((m: { guid: string }) => m.guid), ["m-new"]);
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("chatFileName sanitizes hostile names and never collides for same-named chats", () => {
    const a = chatFileName({ display_name: "../../etc/passwd" }, "guid-a");
    assert.ok(!a.includes("/"), a);
    assert.ok(!a.startsWith("."), a);

    const b1 = chatFileName({ display_name: "Family" }, "guid-1");
    const b2 = chatFileName({ display_name: "Family" }, "guid-2");
    assert.notEqual(b1, b2);

    // Empty/missing names fall back to "chat".
    assert.ok(chatFileName({}, "g").startsWith("chat-"));
});
