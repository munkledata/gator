import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ChatDbSnapshotter } from "../src/message-backup/ChatDbSnapshotter";
import { ConversationExporter, chatFileName } from "../src/message-backup/ConversationExporter";
import { AttachmentCopier } from "../src/message-backup/AttachmentCopier";
import { loadManifest, saveManifest, MANIFEST_NAME } from "../src/message-backup/manifest";

test("synthetic message archive recovers edits, deletion membership and attachment bytes after interruption and manifest loss", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-archive-recovery-"));
    const source = path.join(root, "source.db");
    const attachmentRoot = path.join(root, "Attachments");
    const archive = path.join(root, "archive");
    fs.mkdirSync(attachmentRoot);
    fs.mkdirSync(archive);
    const attachmentBytes = Buffer.from([0, 1, 2, 255, 128, 7]);
    const originalAttachment = path.join(attachmentRoot, "fixture.bin");
    fs.writeFileSync(originalAttachment, attachmentBytes);
    const db = new Database(source);
    t.after(() => {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    db.pragma("journal_mode = WAL");
    db.exec(`CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, style INTEGER);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, date INTEGER, date_edited INTEGER DEFAULT 0);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER, delete_date INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
        INSERT INTO chat VALUES(1, 'fixture-chat', 'Archive fixture', 43);
        INSERT INTO message VALUES(1, 'edited', 'before edit', 1000, 0),(2, 'deleted', 'removed content', 2000, 0);
        INSERT INTO chat_message_join VALUES(1,1),(1,2);
        INSERT INTO handle VALUES(1, '+15550000001', 'iMessage');
        INSERT INTO chat_handle_join VALUES(1,1);
        INSERT INTO message_attachment_join VALUES(1,1);`);
    db.prepare("INSERT INTO attachment VALUES(1,'attachment',?,'application/octet-stream','fixture.bin',?)").run(
        originalAttachment,
        attachmentBytes.length
    );
    const exporter = new ConversationExporter(db);
    const copier = new AttachmentCopier(db, attachmentRoot);
    const snapshotter = new ChatDbSnapshotter(source, path.join(root, "scratch"));
    const jsonPath = path.join(
        archive,
        "conversations",
        chatFileName({ display_name: "Archive fixture" }, "fixture-chat")
    );
    const readJson = () => JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    const run = async (name: string) => {
        const manifest = await loadManifest(archive);
        await snapshotter.snapshot(path.join(archive, "snapshots"), name);
        await exporter.exportChanged(archive, manifest);
        await copier.copyNew(archive, manifest);
        await saveManifest(archive, manifest);
        return manifest;
    };
    await run("initial.db");
    const initialJson = fs.readFileSync(jsonPath);
    const initialManifest = fs.readFileSync(path.join(archive, MANIFEST_NAME));
    db.exec(
        "UPDATE message SET text='after edit', date_edited=3000 WHERE ROWID=1; INSERT INTO chat_recoverable_message_join VALUES(1,2,4000)"
    );

    const originalRename = fsp.rename;
    const rename = t.mock.method(fsp, "rename", async (...args: Parameters<typeof fsp.rename>) => {
        if (path.basename(String(args[1])) === path.basename(jsonPath)) {
            throw Object.assign(new Error("synthetic interrupted commit"), { code: "EIO" });
        }
        return originalRename(...args);
    });
    await assert.rejects(run("interrupted.db"), /Conversation export save outcome could not be confirmed/);
    rename.mock.restore();
    assert.deepEqual(fs.readFileSync(jsonPath), initialJson, "interruption preserves the last good JSON");
    assert.deepEqual(
        fs.readFileSync(path.join(archive, MANIFEST_NAME)),
        initialManifest,
        "failed run cannot advance the manifest"
    );

    for (const manifestFailure of ["corrupt", "missing"] as const) {
        if (manifestFailure === "corrupt") fs.writeFileSync(path.join(archive, MANIFEST_NAME), "{broken");
        else fs.unlinkSync(path.join(archive, MANIFEST_NAME));
        const manifest = await run(`${manifestFailure}.db`);
        const doc = readJson();
        assert.deepEqual(
            doc.messages.map((message: { guid: string }) => message.guid),
            ["edited"]
        );
        assert.equal(doc.messages[0].text, "after edit");
        assert.equal(doc.chat.participants[0].address, "+15550000001");
        assert.equal(doc.messages[0].attachments[0].guid, "attachment");
        const saved = manifest.attachments.attachment!;
        const copy = fs.readFileSync(path.join(archive, "attachments", saved.path));
        assert.deepEqual(copy, attachmentBytes);
        assert.equal(createHash("sha256").update(copy).digest("hex"), saved.sha256);
        assert.equal(
            createHash("sha256").update(fs.readFileSync(jsonPath)).digest("hex"),
            manifest.chats["fixture-chat"]!.payloadSha256
        );

        // Inspect the standalone SQLite artifact independently, without restoring over the source.
        const restored = new Database(path.join(archive, "snapshots", `${manifestFailure}.db`), {
            readonly: true,
            fileMustExist: true
        });
        try {
            assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
            assert.equal(restored.prepare("SELECT text FROM message WHERE guid='edited'").pluck().get(), "after edit");
            assert.equal(
                restored.prepare("SELECT count(*) FROM chat_recoverable_message_join WHERE message_id=2").pluck().get(),
                1
            );
            assert.equal(restored.prepare("SELECT id FROM handle").pluck().get(), "+15550000001");
            assert.equal(restored.prepare("SELECT guid FROM attachment").pluck().get(), "attachment");
        } finally {
            restored.close();
        }
    }
    db.exec("DELETE FROM chat_recoverable_message_join");
    await run("restored-membership.db");
    assert.deepEqual(
        readJson().messages.map((message: { guid: string }) => message.guid),
        ["edited", "deleted"]
    );
});
