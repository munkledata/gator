import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import fs, {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ConversationExporter, chatFileName } from "../src/message-backup/ConversationExporter";
import { emptyManifest } from "../src/message-backup/manifest";

/** A 2-chat fixture in the readOperations.test.ts style. */
function seed(filename = ":memory:"): Database.Database {
    const db = new Database(filename);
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
    db.prepare("INSERT INTO attachment(guid, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?)").run(
        "att-1",
        "image/png",
        "pic.png",
        4096
    );
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (2,1)").run();
    return db;
}

function tmpRoot() {
    return mkdtempSync(path.join(tmpdir(), "gator-export-"));
}

const EXPORT_SAVE_ERROR = "Conversation export could not be safely saved.";
const EXPORT_OUTCOME_UNKNOWN_ERROR = "Conversation export save outcome could not be confirmed.";
const ALICE_GUID = "iMessage;-;+1111";

function seedSingleChat(): Database.Database {
    const db = seed();
    db.exec(`
        DELETE FROM chat_message_join WHERE chat_id = 2;
        DELETE FROM message WHERE guid = 'g-1';
        DELETE FROM chat WHERE ROWID = 2;
    `);
    return db;
}

function aliceFileName(): string {
    return chatFileName({ display_name: "Alice", chat_identifier: "+1111" }, ALICE_GUID);
}

function manifestWithAliceFingerprint() {
    const manifest = emptyManifest();
    manifest.chats[ALICE_GUID] = { maxMessageDate: 2000, messageCount: 2 };
    return manifest;
}

function isRandomConversationStage(filePath: unknown, finalName: string): boolean {
    if (typeof filePath !== "string") return false;
    const base = path.basename(filePath);
    return base.startsWith(`.${finalName}.`) && base.endsWith(".partial");
}

function randomConversationStages(directory: string, finalName: string): string[] {
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter(entry => isRandomConversationStage(entry, finalName));
}

function assertFixedError(error: unknown, message: string, canary?: string): boolean {
    assert.ok(error instanceof Error);
    assert.equal(error.message, message);
    if (canary) assert.equal(error.message.includes(canary), false);
    return true;
}

async function completesWithin<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                    () => reject(new Error("operation did not settle within the test bound")),
                    timeoutMs
                );
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function makeFifo(filePath: string): Promise<void> {
    const child = spawn("mkfifo", [filePath]);
    await completesWithin(
        new Promise<void>((resolve, reject) => {
            child.once("exit", code => (code === 0 ? resolve() : reject(new Error("mkfifo failed"))));
            child.once("error", reject);
        })
    );
}

async function terminateChild(child: ReturnType<typeof spawn> | undefined): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await completesWithin(exited);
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
        assert.ok(
            files.every(f => /^[A-Za-z0-9._-]+-[0-9a-f]{8}\.json$/.test(f)),
            `bad names: ${files}`
        );

        const alice = JSON.parse(
            readFileSync(
                path.join(dir, chatFileName({ display_name: "Alice", chat_identifier: "+1111" }, "iMessage;-;+1111")),
                "utf8"
            )
        );
        assert.equal(alice.exportedAt, 12345);
        assert.equal(alice.chat.guid, "iMessage;-;+1111");
        assert.equal(alice.chat.displayName, "Alice");
        assert.equal(alice.chat.participants.length, 1);
        assert.equal(alice.chat.participants[0].address, "+1111");
        // Chronological (oldest first), wire-shaped fields.
        assert.deepEqual(
            alice.messages.map((m: { guid: string }) => m.guid),
            ["m-old", "m-new"]
        );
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

test("content fingerprints include edits below the maximum edit date, participants, and attachments", async () => {
    const db = seedSingleChat();
    db.exec("ALTER TABLE message ADD COLUMN date_edited INTEGER DEFAULT 0");
    db.exec("ALTER TABLE message ADD COLUMN date_retracted INTEGER DEFAULT 0");
    db.exec("ALTER TABLE message ADD COLUMN is_read INTEGER DEFAULT 0");
    db.exec("UPDATE message SET date_edited = 9000 WHERE guid = 'm-new'");
    const root = tmpRoot();
    const manifest = emptyManifest();
    const finalPath = path.join(root, "conversations", aliceFileName());
    try {
        const exporter = new ConversationExporter(db);
        await exporter.exportChanged(root, manifest, { nowMs: 1 });
        db.exec("UPDATE message SET text = 'corrected older text', date_edited = 2000 WHERE guid = 'm-old'");
        assert.deepEqual(await exporter.exportChanged(root, manifest, { nowMs: 2 }), { exported: 1, skipped: 0 });
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).messages[0].text, "corrected older text");

        db.exec("UPDATE handle SET id = '+1222'; UPDATE attachment SET transfer_name = 'renamed.png'");
        assert.deepEqual(await exporter.exportChanged(root, manifest, { nowMs: 3 }), { exported: 1, skipped: 0 });
        const doc = JSON.parse(readFileSync(finalPath, "utf8"));
        assert.equal(doc.chat.participants[0].address, "+1222");
        assert.equal(doc.messages[1].attachments[0].transferName, "renamed.png");
        const bytes = readFileSync(finalPath);
        assert.deepEqual(await exporter.exportChanged(root, manifest, { nowMs: 4 }), { exported: 0, skipped: 1 });
        assert.deepEqual(readFileSync(finalPath), bytes, "generated export timestamps do not force rewrites");
        db.exec(
            "UPDATE message SET is_read=1 WHERE guid='m-new'; UPDATE message SET date_retracted=4000 WHERE guid='m-old'"
        );
        assert.deepEqual(await exporter.exportChanged(root, manifest, { nowMs: 5 }), { exported: 1, skipped: 0 });
        const retracted = JSON.parse(readFileSync(finalPath, "utf8"));
        assert.equal(retracted.messages[0].text, null, "export cannot retain retracted text");
        assert.equal(retracted.messages[1].isRead, true, "mutable status belongs to the content digest");
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("same-size corrupt export is repaired despite unchanged content and manifest", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = emptyManifest();
    const finalPath = path.join(root, "conversations", aliceFileName());
    try {
        const exporter = new ConversationExporter(db);
        await exporter.exportChanged(root, manifest, { nowMs: 1 });
        const good = readFileSync(finalPath);
        const corrupt = Buffer.from(good);
        corrupt[corrupt.indexOf("hello")] = "j".charCodeAt(0);
        writeFileSync(finalPath, corrupt);
        assert.deepEqual(await exporter.exportChanged(root, manifest, { nowMs: 2 }), { exported: 1, skipped: 0 });
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).messages[0].text, "hello");
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("legacy manifests without content proof rebuild a safe existing export once", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = manifestWithAliceFingerprint();
    const finalPath = path.join(root, "conversations", aliceFileName());
    try {
        mkdirSync(path.dirname(finalPath), { recursive: true });
        writeFileSync(finalPath, '{"stale":"legacy"}');
        const exporter = new ConversationExporter(db);
        assert.deepEqual(await exporter.exportChanged(root, manifest), { exported: 1, skipped: 0 });
        assert.deepEqual(await exporter.exportChanged(root, manifest), { exported: 0, skipped: 1 });
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).messages[0].text, "hello");
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a matching manifest entry rebuilds a missing conversation export", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = manifestWithAliceFingerprint();
    const finalPath = path.join(root, "conversations", aliceFileName());
    try {
        const result = await new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 });

        assert.deepEqual(result, { exported: 1, skipped: 0 });
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 12345);
        assert.deepEqual(randomConversationStages(path.dirname(finalPath), path.basename(finalPath)), []);
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("deleting a confirmed conversation export makes the next run restore it", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = emptyManifest();
    const finalPath = path.join(root, "conversations", aliceFileName());
    try {
        const exporter = new ConversationExporter(db);
        assert.deepEqual(await exporter.exportChanged(root, manifest, { nowMs: 111 }), {
            exported: 1,
            skipped: 0
        });
        rmSync(finalPath);

        const repaired = await exporter.exportChanged(root, manifest, { nowMs: 222 });

        assert.deepEqual(repaired, { exported: 1, skipped: 0 });
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 222);
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a stable zero-byte conversation export is replaced instead of skipped", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const conversations = path.join(root, "conversations");
    const finalPath = path.join(conversations, aliceFileName());
    const manifest = manifestWithAliceFingerprint();
    try {
        mkdirSync(conversations);
        writeFileSync(finalPath, "", { mode: 0o600 });

        const result = await new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 });

        assert.deepEqual(result, { exported: 1, skipped: 0 });
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 12345);
        assert.ok(lstatSync(finalPath).size > 0);
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a matching safe nonempty export is verified through one no-follow descriptor before skipping", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = emptyManifest();
    const finalPath = path.join(root, "conversations", aliceFileName());
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let finalOpenCalls = 0;
    let finalCloseCalls = 0;
    let finalFlags = 0;
    try {
        const exporter = new ConversationExporter(db);
        await exporter.exportChanged(root, manifest, { nowMs: 12345 });
        const canonicalFinal = realpathSync(finalPath);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            if (typeof args[0] === "string" && path.resolve(args[0]) === canonicalFinal) {
                finalOpenCalls += 1;
                finalFlags = Number(args[1]);
                const originalClose = handle.close.bind(handle);
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        finalCloseCalls += 1;
                        await originalClose();
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;

        const result = await exporter.exportChanged(root, manifest, { nowMs: 99999 });

        assert.deepEqual(result, { exported: 0, skipped: 1 });
        assert.equal(finalOpenCalls, 1);
        assert.equal(finalCloseCalls, 1);
        assert.equal((finalFlags & fs.constants.O_WRONLY) === 0, true);
        assert.equal((finalFlags & fs.constants.O_RDWR) === 0, true);
        assert.equal((finalFlags & fs.constants.O_NONBLOCK) !== 0, true);
        const expectedNoFollow = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;
        assert.equal((finalFlags & expectedNoFollow) !== 0, true);
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 12345);
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("matching manifest entries reject unsafe conversation exports without mutation", async t => {
    for (const kind of ["symlink", "hardlink", "fifo", "directory"] as const) {
        await t.test(kind, async () => {
            const db = seedSingleChat();
            const root = tmpRoot();
            const conversations = path.join(root, "conversations");
            const finalPath = path.join(conversations, aliceFileName());
            const outside = path.join(root, `unchanged-outside-${kind}`);
            const canary = `PRIVATE_UNCHANGED_EXPORT_${kind.toUpperCase()}_CANARY`;
            const manifest = manifestWithAliceFingerprint();
            const beforeManifest = JSON.stringify(manifest);
            try {
                mkdirSync(conversations);
                if (kind === "symlink") {
                    writeFileSync(outside, canary, { mode: 0o600 });
                    symlinkSync(outside, finalPath);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary, { mode: 0o600 });
                    linkSync(outside, finalPath);
                } else if (kind === "fifo") {
                    await makeFifo(finalPath);
                } else {
                    mkdirSync(finalPath);
                    writeFileSync(path.join(finalPath, "canary"), canary, { mode: 0o600 });
                }

                await assert.rejects(
                    () => completesWithin(new ConversationExporter(db).exportChanged(root, manifest), 1_000),
                    error => assertFixedError(error, EXPORT_SAVE_ERROR, canary)
                );

                if (kind === "symlink") assert.equal(lstatSync(finalPath).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(finalPath).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(finalPath).isFIFO(), true);
                if (kind === "directory") {
                    assert.equal(lstatSync(finalPath).isDirectory(), true);
                    assert.equal(readFileSync(path.join(finalPath, "canary"), "utf8"), canary);
                } else if (kind !== "fifo") {
                    assert.equal(readFileSync(outside, "utf8"), canary);
                }
                assert.equal(JSON.stringify(manifest), beforeManifest);
                assert.deepEqual(randomConversationStages(conversations, path.basename(finalPath)), []);
            } finally {
                db.close();
                rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

test("a same-size final swap during unchanged verification fails closed and closes the held file once", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = emptyManifest();
    const finalPath = path.join(root, "conversations", aliceFileName());
    const heldPath = `${finalPath}.held`;
    const canary = "PRIVATE_UNCHANGED_FINAL_SWAP_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let swapped = false;
    let finalCloseCalls = 0;
    try {
        const exporter = new ConversationExporter(db);
        await exporter.exportChanged(root, manifest, { nowMs: 12345 });
        const beforeManifest = JSON.stringify(manifest);
        const canonicalFinal = realpathSync(finalPath);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            if (!swapped && typeof args[0] === "string" && path.resolve(args[0]) === canonicalFinal) {
                swapped = true;
                const originalClose = handle.close.bind(handle);
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        finalCloseCalls += 1;
                        await originalClose();
                    }
                });
                renameSync(finalPath, heldPath);
                const decoy = Buffer.alloc(lstatSync(heldPath).size, 0x64);
                decoy.write(canary, 0, "utf8");
                writeFileSync(finalPath, decoy, { mode: 0o600 });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => exporter.exportChanged(root, manifest),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, canary)
        );

        assert.equal(swapped, true);
        assert.equal(finalCloseCalls, 1);
        assert.equal(readFileSync(finalPath).subarray(0, canary.length).toString(), canary);
        assert.equal(JSON.parse(readFileSync(heldPath, "utf8")).exportedAt, 12345);
        assert.equal(JSON.stringify(manifest), beforeManifest);
        assert.deepEqual(randomConversationStages(path.dirname(finalPath), path.basename(finalPath)), []);
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a conversations-directory swap during unchanged verification fails closed", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const conversations = path.join(root, "conversations");
    const movedConversations = path.join(root, "conversations-held");
    const finalPath = path.join(conversations, aliceFileName());
    const replacementCanary = "PRIVATE_UNCHANGED_PARENT_SWAP_CANARY";
    const manifest = emptyManifest();
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let swapped = false;
    let finalCloseCalls = 0;
    try {
        const exporter = new ConversationExporter(db);
        await exporter.exportChanged(root, manifest, { nowMs: 12345 });
        const beforeManifest = JSON.stringify(manifest);
        const canonicalFinal = realpathSync(finalPath);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            if (!swapped && typeof args[0] === "string" && path.resolve(args[0]) === canonicalFinal) {
                swapped = true;
                const originalClose = handle.close.bind(handle);
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        finalCloseCalls += 1;
                        await originalClose();
                    }
                });
                renameSync(conversations, movedConversations);
                mkdirSync(conversations);
                writeFileSync(path.join(conversations, "canary"), replacementCanary, { mode: 0o600 });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => exporter.exportChanged(root, manifest),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, replacementCanary)
        );

        assert.equal(swapped, true);
        assert.equal(finalCloseCalls, 1);
        assert.equal(readFileSync(path.join(conversations, "canary"), "utf8"), replacementCanary);
        assert.equal(
            JSON.parse(readFileSync(path.join(movedConversations, aliceFileName()), "utf8")).exportedAt,
            12345
        );
        assert.equal(JSON.stringify(manifest), beforeManifest);
        assert.deepEqual(randomConversationStages(conversations, aliceFileName()), []);
        assert.deepEqual(randomConversationStages(movedConversations, aliceFileName()), []);
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a backup-root swap during unchanged verification fails closed", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const movedRoot = `${root}-held`;
    const conversations = path.join(root, "conversations");
    const finalPath = path.join(conversations, aliceFileName());
    const replacementCanary = "PRIVATE_UNCHANGED_ROOT_SWAP_CANARY";
    const manifest = emptyManifest();
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let swapped = false;
    let finalCloseCalls = 0;
    try {
        const exporter = new ConversationExporter(db);
        await exporter.exportChanged(root, manifest, { nowMs: 12345 });
        const beforeManifest = JSON.stringify(manifest);
        const canonicalFinal = realpathSync(finalPath);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            if (!swapped && typeof args[0] === "string" && path.resolve(args[0]) === canonicalFinal) {
                swapped = true;
                const originalClose = handle.close.bind(handle);
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        finalCloseCalls += 1;
                        await originalClose();
                    }
                });
                renameSync(root, movedRoot);
                mkdirSync(conversations, { recursive: true });
                writeFileSync(path.join(conversations, "canary"), replacementCanary, { mode: 0o600 });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => exporter.exportChanged(root, manifest),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, replacementCanary)
        );

        assert.equal(swapped, true);
        assert.equal(finalCloseCalls, 1);
        assert.equal(readFileSync(path.join(conversations, "canary"), "utf8"), replacementCanary);
        assert.equal(
            JSON.parse(readFileSync(path.join(movedRoot, "conversations", aliceFileName()), "utf8")).exportedAt,
            12345
        );
        assert.equal(JSON.stringify(manifest), beforeManifest);
        assert.deepEqual(randomConversationStages(conversations, aliceFileName()), []);
        assert.deepEqual(randomConversationStages(path.join(movedRoot, "conversations"), aliceFileName()), []);
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(root, { recursive: true, force: true });
        rmSync(movedRoot, { recursive: true, force: true });
    }
});

test("an unchanged-export descriptor close failure is fixed and does not advance state", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = emptyManifest();
    const finalPath = path.join(root, "conversations", aliceFileName());
    const privateCanary = "PRIVATE_UNCHANGED_CLOSE_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let finalCloseCalls = 0;
    try {
        const exporter = new ConversationExporter(db);
        await exporter.exportChanged(root, manifest, { nowMs: 12345 });
        const beforeManifest = JSON.stringify(manifest);
        const canonicalFinal = realpathSync(finalPath);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            if (typeof args[0] === "string" && path.resolve(args[0]) === canonicalFinal) {
                const originalClose = handle.close.bind(handle);
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        finalCloseCalls += 1;
                        await originalClose();
                        throw new Error(privateCanary);
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => exporter.exportChanged(root, manifest),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, privateCanary)
        );

        assert.equal(finalCloseCalls, 1);
        assert.equal(JSON.stringify(manifest), beforeManifest);
        assert.deepEqual(randomConversationStages(path.dirname(finalPath), path.basename(finalPath)), []);
    } finally {
        mutableFsp.open = originalOpen;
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
        db.prepare(
            "DELETE FROM chat_message_join WHERE message_id = (SELECT ROWID FROM message WHERE guid = 'm-old')"
        ).run();
        db.prepare("DELETE FROM message WHERE guid = 'm-old'").run();

        const second = await exporter.exportChanged(root, manifest);
        assert.equal(second.exported, 1, "count-only change must re-export Alice");
        assert.equal(second.skipped, 1, "the unchanged group chat stays skipped");

        const alice = JSON.parse(readFileSync(aliceFile, "utf8"));
        assert.deepEqual(
            alice.messages.map((m: { guid: string }) => m.guid),
            ["m-new"]
        );
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("moving a message to Recently Deleted re-exports the chat without that message", async () => {
    const db = seed();
    const root = tmpRoot();
    db.exec("CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER)");
    try {
        const exporter = new ConversationExporter(db);
        const manifest = emptyManifest();
        await exporter.exportChanged(root, manifest);

        const aliceFile = path.join(root, "conversations", aliceFileName());
        assert.deepEqual(
            JSON.parse(readFileSync(aliceFile, "utf8")).messages.map((message: { guid: string }) => message.guid),
            ["m-old", "m-new"]
        );

        db.prepare(
            `INSERT INTO chat_recoverable_message_join(chat_id, message_id)
             SELECT 1, ROWID FROM message WHERE guid = 'm-old'`
        ).run();

        const second = await exporter.exportChanged(root, manifest);
        assert.deepEqual(second, { exported: 1, skipped: 1 });
        assert.deepEqual(
            JSON.parse(readFileSync(aliceFile, "utf8")).messages.map((message: { guid: string }) => message.guid),
            ["m-new"]
        );
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("an equal-count Recently Deleted restore/delete swap re-exports exact visible membership", async () => {
    const db = seed();
    const root = tmpRoot();
    db.exec("CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER)");
    try {
        const restoredRowId = db
            .prepare("INSERT INTO message(guid, text, date) VALUES (?,?,?)")
            .run("m-restored", "restored", 1000).lastInsertRowid;
        db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1, ?)").run(restoredRowId);
        db.prepare("INSERT INTO chat_recoverable_message_join(chat_id, message_id) VALUES (1, ?)").run(restoredRowId);

        const exporter = new ConversationExporter(db);
        const manifest = emptyManifest();
        await exporter.exportChanged(root, manifest);
        const aliceFile = path.join(root, "conversations", aliceFileName());
        const firstDigest = manifest.chats[ALICE_GUID]?.visibleMessageRowIdsSha256;
        assert.match(firstDigest ?? "", /^[0-9a-f]{64}$/);
        assert.deepEqual(
            JSON.parse(readFileSync(aliceFile, "utf8")).messages.map((message: { guid: string }) => message.guid),
            ["m-old", "m-new"]
        );

        db.prepare("DELETE FROM chat_recoverable_message_join WHERE message_id = ?").run(restoredRowId);
        db.prepare(
            `INSERT INTO chat_recoverable_message_join(chat_id, message_id)
             SELECT 1, ROWID FROM message WHERE guid = 'm-old'`
        ).run();

        const second = await exporter.exportChanged(root, manifest);
        assert.deepEqual(second, { exported: 1, skipped: 1 });
        assert.notEqual(manifest.chats[ALICE_GUID]?.visibleMessageRowIdsSha256, firstDigest);
        assert.deepEqual(
            JSON.parse(readFileSync(aliceFile, "utf8")).messages.map((message: { guid: string }) => message.guid),
            ["m-restored", "m-new"]
        );
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("Recently Deleted fingerprint and exported message rows share one SQLite snapshot", async () => {
    const container = tmpRoot();
    const databasePath = path.join(container, "chat.db");
    const setup = seed(databasePath);
    setup.exec("CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER)");
    setup.pragma("journal_mode = WAL");
    setup.close();

    const db = new Database(databasePath, { readonly: true, fileMustExist: true });
    const writer = new Database(databasePath);
    const backupRoot = path.join(container, "backup");
    let injectVisibilityChange = false;
    let injected = false;
    const interceptedDb = new Proxy(db, {
        get(target, property) {
            if (property === "prepare") {
                return (sql: string) => {
                    const statement = target.prepare(sql);
                    if (!sql.includes("ORDER BY message.date DESC")) return statement;
                    return new Proxy(statement, {
                        get(statementTarget, statementProperty) {
                            const value = Reflect.get(statementTarget, statementProperty, statementTarget);
                            if (statementProperty === "all" && typeof value === "function") {
                                return (...args: unknown[]) => {
                                    if (
                                        injectVisibilityChange &&
                                        !injected &&
                                        (args[0] as { chatGuid?: string })?.chatGuid === ALICE_GUID
                                    ) {
                                        writer
                                            .prepare("INSERT INTO chat_recoverable_message_join VALUES (?, ?)")
                                            .run(1, 1);
                                        injected = true;
                                    }
                                    return Reflect.apply(value, statementTarget, args);
                                };
                            }
                            return typeof value === "function" ? value.bind(statementTarget) : value;
                        }
                    });
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        }
    }) as Database.Database;

    try {
        const exporter = new ConversationExporter(interceptedDb);
        const manifest = emptyManifest();
        await exporter.exportChanged(backupRoot, manifest, { nowMs: 1 });

        const aliceFile = path.join(backupRoot, "conversations", aliceFileName());
        rmSync(aliceFile);
        injectVisibilityChange = true;
        assert.deepEqual(await exporter.exportChanged(backupRoot, manifest, { nowMs: 2 }), {
            exported: 1,
            skipped: 1
        });
        assert.equal(injected, true);

        writer.prepare("DELETE FROM chat_recoverable_message_join WHERE message_id = ?").run(1);
        assert.deepEqual(await exporter.exportChanged(backupRoot, manifest, { nowMs: 3 }), {
            exported: 0,
            skipped: 2
        });
        assert.deepEqual(
            JSON.parse(readFileSync(aliceFile, "utf8")).messages.map((message: { guid: string }) => message.guid),
            ["m-old", "m-new"]
        );
    } finally {
        writer.close();
        db.close();
        rmSync(container, { recursive: true, force: true });
    }
});

test("golden values: a fixed fixture and nowMs give this exact chat state and conversation file", async () => {
    // Recorded from the exporter at commit ce1b6635. No other test pins an exact export digest or
    // the exported file bytes. This one fails if a change alters Alice's chat state in the manifest
    // (values or key order) or any byte of her exported conversation file.
    const db = seed();
    // With this table present the exporter also records a digest of the visible message ROWIDs.
    db.exec("CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER)");
    const root = tmpRoot();
    try {
        const manifest = emptyManifest();
        await new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 });

        const aliceState = manifest.chats[ALICE_GUID];
        assert.deepEqual(aliceState, {
            maxMessageDate: 2000,
            messageCount: 2,
            visibleMessageRowIdsSha256: "f9763ada6d9501dc0ef9da4e181e6781d7c00da61a1b56b6646bb5088e960135",
            contentSha256: "426fc6a5751d526fdf58d0d9f0813a2fdfde5e2262e5b43f44f9eeed7759a664",
            payloadSha256: "cfbecb81ec972892990fa68fb33fad61f7bdcf2c5c9d02ca4d7001c08cfbde34",
            payloadBytes: 2667
        });
        // The manifest is saved as JSON, so the key order is part of the saved bytes.
        assert.deepEqual(Object.keys(aliceState ?? {}), [
            "maxMessageDate",
            "messageCount",
            "visibleMessageRowIdsSha256",
            "contentSha256",
            "payloadSha256",
            "payloadBytes"
        ]);

        const fileBytes = readFileSync(path.join(root, "conversations", aliceFileName()));
        assert.equal(fileBytes.byteLength, 2667);
        assert.equal(
            createHash("sha256").update(fileBytes).digest("hex"),
            "cfbecb81ec972892990fa68fb33fad61f7bdcf2c5c9d02ca4d7001c08cfbde34"
        );
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("chatFileName sanitizes hostile names and distinguishes these same-named chats", () => {
    const a = chatFileName({ display_name: "../../etc/passwd" }, "guid-a");
    assert.ok(!a.includes("/"), a);
    assert.ok(!a.startsWith("."), a);

    const b1 = chatFileName({ display_name: "Family" }, "guid-1");
    const b2 = chatFileName({ display_name: "Family" }, "guid-2");
    assert.notEqual(b1, b2);

    // Empty/missing names fall back to "chat".
    assert.ok(chatFileName({}, "g").startsWith("chat-"));
});

test("a planted conversations-directory symlink is rejected without writing outside the backup root", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const backupRoot = path.join(root, "backup");
    const outside = path.join(root, "outside");
    const canary = "PRIVATE_CONVERSATIONS_DIRECTORY_CANARY";
    const manifest = emptyManifest();
    try {
        mkdirSync(backupRoot);
        mkdirSync(outside);
        writeFileSync(path.join(outside, "canary"), canary);
        symlinkSync(outside, path.join(backupRoot, "conversations"));

        await assert.rejects(
            () => new ConversationExporter(db).exportChanged(backupRoot, manifest, { nowMs: 12345 }),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, canary)
        );

        assert.equal(readFileSync(path.join(outside, "canary"), "utf8"), canary);
        assert.deepEqual(readdirSync(outside), ["canary"]);
        assert.equal(lstatSync(path.join(backupRoot, "conversations")).isSymbolicLink(), true);
        assert.deepEqual(manifest.chats, {});
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("legacy deterministic partial links and FIFOs remain inert while a random stage commits", async t => {
    for (const kind of ["symlink", "hardlink", "fifo"] as const) {
        await t.test(kind, async () => {
            const db = seedSingleChat();
            const root = tmpRoot();
            const conversations = path.join(root, "conversations");
            const finalName = aliceFileName();
            const finalPath = path.join(conversations, finalName);
            const legacyPartial = `${finalPath}.partial`;
            const outside = path.join(root, `outside-${kind}`);
            const canary = `PRIVATE_EXPORT_LEGACY_${kind.toUpperCase()}_CANARY`;
            const manifest = emptyManifest();
            let fifoReader: ReturnType<typeof spawn> | undefined;
            try {
                mkdirSync(conversations);
                if (kind === "symlink") {
                    writeFileSync(outside, canary);
                    symlinkSync(outside, legacyPartial);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary);
                    linkSync(outside, legacyPartial);
                } else {
                    await makeFifo(legacyPartial);
                    fifoReader = spawn("cat", [legacyPartial], { stdio: ["ignore", "ignore", "ignore"] });
                    await completesWithin(
                        new Promise<void>((resolve, reject) => {
                            fifoReader!.once("spawn", resolve);
                            fifoReader!.once("error", reject);
                        })
                    );
                }

                const result = await completesWithin(
                    new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 }),
                    2_000
                );

                assert.equal(result.exported, 1);
                assert.equal(result.skipped, 0);
                if (kind === "symlink") assert.equal(lstatSync(legacyPartial).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(legacyPartial).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(legacyPartial).isFIFO(), true);
                if (kind !== "fifo") assert.equal(readFileSync(outside, "utf8"), canary);
                assert.equal(lstatSync(finalPath).isFile(), true);
                assert.equal(lstatSync(finalPath).nlink, 1);
                assert.ok(Object.hasOwn(manifest.chats, ALICE_GUID));
                assert.deepEqual(randomConversationStages(conversations, finalName), []);
            } finally {
                await terminateChild(fifoReader);
                db.close();
                rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

test("unsafe existing final conversation objects reject without replacement or disclosure", async t => {
    for (const kind of ["symlink", "hardlink", "fifo", "directory"] as const) {
        await t.test(kind, async () => {
            const db = seedSingleChat();
            const root = tmpRoot();
            const conversations = path.join(root, "conversations");
            const finalName = aliceFileName();
            const finalPath = path.join(conversations, finalName);
            const outside = path.join(root, `unsafe-final-${kind}`);
            const canary = `PRIVATE_EXPORT_FINAL_${kind.toUpperCase()}_CANARY`;
            const manifest = emptyManifest();
            try {
                mkdirSync(conversations);
                if (kind === "symlink") {
                    writeFileSync(outside, canary);
                    symlinkSync(outside, finalPath);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary);
                    linkSync(outside, finalPath);
                } else if (kind === "fifo") {
                    await makeFifo(finalPath);
                } else {
                    mkdirSync(finalPath);
                    writeFileSync(path.join(finalPath, "canary"), canary);
                }

                await assert.rejects(
                    () => completesWithin(new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 })),
                    error => assertFixedError(error, EXPORT_SAVE_ERROR, canary)
                );

                if (kind === "symlink") assert.equal(lstatSync(finalPath).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(finalPath).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(finalPath).isFIFO(), true);
                if (kind === "directory") assert.equal(lstatSync(finalPath).isDirectory(), true);
                if (kind === "symlink" || kind === "hardlink") {
                    assert.equal(readFileSync(outside, "utf8"), canary);
                }
                if (kind === "directory") {
                    assert.equal(readFileSync(path.join(finalPath, "canary"), "utf8"), canary);
                }
                assert.deepEqual(manifest.chats, {});
                assert.deepEqual(randomConversationStages(conversations, finalName), []);
                assert.equal(existsSync(`${finalPath}.partial`), false);
            } finally {
                db.close();
                rmSync(root, { recursive: true, force: true });
            }
        });
    }
});

test("descriptor writes complete short progress and reject zero progress before manifest advancement", async t => {
    await t.test("short positive write", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const finalName = aliceFileName();
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        const manifest = emptyManifest();
        let writeCalls = 0;
        try {
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomConversationStage(args[0], finalName)) {
                    const originalWrite = handle.write.bind(handle);
                    Object.defineProperty(handle, "write", {
                        configurable: true,
                        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                            writeCalls += 1;
                            const bounded = writeCalls === 1 ? Math.max(1, Math.floor(length / 2)) : length;
                            return originalWrite(buffer, offset, bounded, position);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            const result = await new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 });

            assert.equal(result.exported, 1);
            assert.ok(writeCalls >= 2, "a short write is completed through the held descriptor");
            assert.ok(Object.hasOwn(manifest.chats, ALICE_GUID));
            assert.equal(
                JSON.parse(readFileSync(path.join(root, "conversations", finalName), "utf8")).exportedAt,
                12345
            );
        } finally {
            mutableFsp.open = originalOpen;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    await t.test("zero write", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const conversations = path.join(root, "conversations");
        const finalName = aliceFileName();
        const finalPath = path.join(conversations, finalName);
        const prior = "PRIOR_CONVERSATION_EXPORT_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        const manifest = emptyManifest();
        let stageCloseCalls = 0;
        try {
            mkdirSync(conversations);
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomConversationStage(args[0], finalName)) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperties(handle, {
                        write: {
                            configurable: true,
                            value: async (buffer: Uint8Array) => ({ bytesWritten: 0, buffer })
                        },
                        close: {
                            configurable: true,
                            value: async () => {
                                stageCloseCalls += 1;
                                await originalClose();
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 }),
                error => assertFixedError(error, EXPORT_SAVE_ERROR)
            );

            assert.equal(stageCloseCalls, 1);
            assert.equal(readFileSync(finalPath, "utf8"), prior);
            assert.deepEqual(manifest.chats, {});
            assert.deepEqual(randomConversationStages(conversations, finalName), []);
        } finally {
            mutableFsp.open = originalOpen;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
});

test("pre-commit sync and identity failures preserve the prior conversation and manifest", async t => {
    await t.test("staged file sync failure", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const conversations = path.join(root, "conversations");
        const finalName = aliceFileName();
        const finalPath = path.join(conversations, finalName);
        const prior = "PRIOR_EXPORT_SYNC_CANARY";
        const privateCanary = "PRIVATE_EXPORT_SYNC_ERROR_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        const manifest = emptyManifest();
        try {
            mkdirSync(conversations);
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomConversationStage(args[0], finalName)) {
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            throw new Error(privateCanary);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ConversationExporter(db).exportChanged(root, manifest),
                error => assertFixedError(error, EXPORT_SAVE_ERROR, privateCanary)
            );
            assert.equal(readFileSync(finalPath, "utf8"), prior);
            assert.deepEqual(manifest.chats, {});
            assert.deepEqual(randomConversationStages(conversations, finalName), []);
        } finally {
            mutableFsp.open = originalOpen;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    for (const kind of ["root", "parent"] as const) {
        await t.test(`${kind} directory swap`, async () => {
            const db = seedSingleChat();
            const container = tmpRoot();
            const backupRoot = path.join(container, "backup");
            const movedRoot = path.join(container, "backup-owned");
            const conversations = path.join(backupRoot, "conversations");
            const movedConversations = path.join(backupRoot, "conversations-owned");
            const finalName = aliceFileName();
            const finalPath = path.join(conversations, finalName);
            const prior = `PRIOR_EXPORT_${kind.toUpperCase()}_CANARY`;
            const replacementCanary = `PRIVATE_EXPORT_${kind.toUpperCase()}_SWAP_CANARY`;
            const originalOpen = fsp.open;
            const mutableFsp = fsp as { open: typeof fsp.open };
            const manifest = emptyManifest();
            let swapped = false;
            try {
                mkdirSync(conversations, { recursive: true });
                writeFileSync(finalPath, prior);
                mutableFsp.open = (async (...args: unknown[]) => {
                    const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<
                        ReturnType<typeof fsp.open>
                    >;
                    if (isRandomConversationStage(args[0], finalName)) {
                        const originalSync = handle.sync.bind(handle);
                        Object.defineProperty(handle, "sync", {
                            configurable: true,
                            value: async () => {
                                await originalSync();
                                if (swapped) return;
                                swapped = true;
                                if (kind === "root") {
                                    renameSync(backupRoot, movedRoot);
                                    mkdirSync(path.join(backupRoot, "conversations"), { recursive: true });
                                    writeFileSync(path.join(backupRoot, "canary"), replacementCanary);
                                } else {
                                    renameSync(conversations, movedConversations);
                                    mkdirSync(conversations);
                                    writeFileSync(path.join(conversations, "canary"), replacementCanary);
                                }
                            }
                        });
                    }
                    return handle;
                }) as typeof fsp.open;

                await assert.rejects(
                    () => new ConversationExporter(db).exportChanged(backupRoot, manifest),
                    error => assertFixedError(error, EXPORT_SAVE_ERROR, replacementCanary)
                );
                assert.equal(swapped, true);
                if (kind === "root") {
                    assert.equal(readFileSync(path.join(movedRoot, "conversations", finalName), "utf8"), prior);
                    assert.equal(readFileSync(path.join(backupRoot, "canary"), "utf8"), replacementCanary);
                    assert.equal(existsSync(path.join(backupRoot, "conversations", finalName)), false);
                    assert.equal(
                        randomConversationStages(path.join(movedRoot, "conversations"), finalName).length,
                        1,
                        "a whole-root move can strand only the random owned stage in the moved root"
                    );
                } else {
                    assert.equal(readFileSync(path.join(movedConversations, finalName), "utf8"), prior);
                    assert.equal(readFileSync(path.join(conversations, "canary"), "utf8"), replacementCanary);
                    assert.equal(existsSync(path.join(conversations, finalName)), false);
                    assert.equal(
                        randomConversationStages(movedConversations, finalName).length,
                        1,
                        "a whole-parent move can strand only the random owned stage in the moved directory"
                    );
                }
                assert.deepEqual(manifest.chats, {});
            } finally {
                mutableFsp.open = originalOpen;
                db.close();
                rmSync(container, { recursive: true, force: true });
            }
        });
    }

    await t.test("same-size staged path swap", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const conversations = path.join(root, "conversations");
        const finalName = aliceFileName();
        const finalPath = path.join(conversations, finalName);
        const prior = "PRIOR_EXPORT_STAGE_SWAP_CANARY";
        const decoyCanary = "PRIVATE_EXPORT_STAGE_SWAP_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        const manifest = emptyManifest();
        let movedStage = "";
        let decoyStage = "";
        try {
            mkdirSync(conversations);
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? args[0] : "";
                if (isRandomConversationStage(openedPath, finalName)) {
                    const originalSync = handle.sync.bind(handle);
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            await originalSync();
                            if (movedStage) return;
                            movedStage = `${openedPath}.owned`;
                            decoyStage = openedPath;
                            renameSync(openedPath, movedStage);
                            const size = lstatSync(movedStage).size;
                            const decoy = Buffer.alloc(size, 0x71);
                            decoy.write(decoyCanary, 0, "utf8");
                            writeFileSync(decoyStage, decoy, { mode: 0o640 });
                            fs.chmodSync(decoyStage, 0o640);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ConversationExporter(db).exportChanged(root, manifest),
                error => assertFixedError(error, EXPORT_SAVE_ERROR, decoyCanary)
            );
            assert.equal(readFileSync(finalPath, "utf8"), prior);
            assert.ok(movedStage && existsSync(movedStage));
            assert.ok(readFileSync(decoyStage).subarray(0, decoyCanary.length).equals(Buffer.from(decoyCanary)));
            assert.equal(lstatSync(decoyStage).mode & 0o777, 0o640);
            assert.deepEqual(manifest.chats, {});
        } finally {
            mutableFsp.open = originalOpen;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    await t.test("same-size existing final replacement before rename", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const conversations = path.join(root, "conversations");
        const finalName = aliceFileName();
        const finalPath = path.join(conversations, finalName);
        const movedPrior = path.join(conversations, `${finalName}.prior`);
        const prior = "PRIOR_EXPORT_FINAL_FENCE_CANARY";
        const decoyCanary = "PRIVATE_EXPORT_FINAL_FENCE_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        const manifest = emptyManifest();
        let swapped = false;
        try {
            mkdirSync(conversations);
            writeFileSync(finalPath, prior);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomConversationStage(args[0], finalName)) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperty(handle, "close", {
                        configurable: true,
                        value: async () => {
                            await originalClose();
                            if (swapped) return;
                            swapped = true;
                            renameSync(finalPath, movedPrior);
                            const decoy = Buffer.alloc(Buffer.byteLength(prior), 0x72);
                            decoy.write(decoyCanary.slice(0, decoy.length), 0, "utf8");
                            writeFileSync(finalPath, decoy, { mode: 0o600 });
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ConversationExporter(db).exportChanged(root, manifest),
                error => assertFixedError(error, EXPORT_SAVE_ERROR, decoyCanary)
            );
            assert.equal(swapped, true);
            assert.equal(readFileSync(movedPrior, "utf8"), prior);
            assert.ok(
                readFileSync(finalPath)
                    .subarray(0, Math.min(decoyCanary.length, prior.length))
                    .equals(Buffer.from(decoyCanary.slice(0, prior.length)))
            );
            assert.deepEqual(manifest.chats, {});
            assert.deepEqual(randomConversationStages(conversations, finalName), []);
        } finally {
            mutableFsp.open = originalOpen;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
});

test("ambiguous rename and post-commit failures do not advance the manifest", async t => {
    await t.test("rename committed then rejected", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const conversations = path.join(root, "conversations");
        const finalName = aliceFileName();
        const finalPath = path.join(conversations, finalName);
        const prior = "PRIOR_EXPORT_RENAME_CANARY";
        const privateCanary = "PRIVATE_EXPORT_RENAME_ERROR_CANARY";
        const originalRename = fsp.rename;
        const mutableFsp = fsp as { rename: typeof fsp.rename };
        const manifest = emptyManifest();
        let committedStage = "";
        try {
            mkdirSync(conversations);
            writeFileSync(finalPath, prior);
            mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
                committedStage = String(args[0]);
                await Reflect.apply(originalRename, fsp, args);
                throw new Error(privateCanary);
            }) as typeof fsp.rename;

            await assert.rejects(
                () => new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 }),
                error => assertFixedError(error, EXPORT_OUTCOME_UNKNOWN_ERROR, privateCanary)
            );
            assert.equal(existsSync(committedStage), false);
            assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 12345);
            assert.deepEqual(manifest.chats, {});
            assert.deepEqual(randomConversationStages(conversations, finalName), []);
        } finally {
            mutableFsp.rename = originalRename;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    await t.test("final path swapped after rename", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const conversations = path.join(root, "conversations");
        const finalName = aliceFileName();
        const finalPath = path.join(conversations, finalName);
        const committedPath = path.join(conversations, `${finalName}.committed`);
        const decoyCanary = "PRIVATE_EXPORT_POST_RENAME_SWAP_CANARY";
        const originalRename = fsp.rename;
        const mutableFsp = fsp as { rename: typeof fsp.rename };
        const manifest = emptyManifest();
        let swapped = false;
        try {
            mkdirSync(conversations);
            const canonicalFinalPath = path.join(realpathSync(conversations), finalName);
            const canonicalCommittedPath = path.join(realpathSync(conversations), `${finalName}.committed`);
            mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
                await Reflect.apply(originalRename, fsp, args);
                if (String(args[1]) === canonicalFinalPath && !swapped) {
                    swapped = true;
                    renameSync(canonicalFinalPath, canonicalCommittedPath);
                    const size = lstatSync(canonicalCommittedPath).size;
                    const decoy = Buffer.alloc(size, 0x73);
                    decoy.write(decoyCanary, 0, "utf8");
                    writeFileSync(canonicalFinalPath, decoy, { mode: 0o600 });
                }
            }) as typeof fsp.rename;

            await assert.rejects(
                () => new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 }),
                error => assertFixedError(error, EXPORT_OUTCOME_UNKNOWN_ERROR, decoyCanary)
            );
            assert.equal(swapped, true);
            assert.ok(readFileSync(finalPath).subarray(0, decoyCanary.length).equals(Buffer.from(decoyCanary)));
            assert.equal(JSON.parse(readFileSync(committedPath, "utf8")).exportedAt, 12345);
            assert.deepEqual(manifest.chats, {});
        } finally {
            mutableFsp.rename = originalRename;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    await t.test("conversation directory sync failure", async () => {
        const db = seedSingleChat();
        const root = tmpRoot();
        const conversations = path.join(root, "conversations");
        const finalName = aliceFileName();
        const finalPath = path.join(conversations, finalName);
        const privateCanary = "PRIVATE_EXPORT_DIRECTORY_SYNC_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        const manifest = emptyManifest();
        let directoryCloseCalls = 0;
        try {
            mkdirSync(conversations);
            const canonicalConversations = realpathSync(conversations);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
                if (openedPath === canonicalConversations) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperties(handle, {
                        sync: {
                            configurable: true,
                            value: async () => {
                                throw new Error(privateCanary);
                            }
                        },
                        close: {
                            configurable: true,
                            value: async () => {
                                directoryCloseCalls += 1;
                                await originalClose();
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await assert.rejects(
                () => new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 }),
                error => assertFixedError(error, EXPORT_OUTCOME_UNKNOWN_ERROR, privateCanary)
            );
            assert.equal(directoryCloseCalls, 1);
            assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 12345);
            assert.deepEqual(manifest.chats, {});
        } finally {
            mutableFsp.open = originalOpen;
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
});

test("a fresh conversations directory is synced through its pinned parent before export", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const finalName = aliceFileName();
    const privateCanary = "PRIVATE_EXPORT_ROOT_SYNC_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const manifest = emptyManifest();
    let rootSyncCalls = 0;
    let stageOpenCalls = 0;
    try {
        const canonicalRoot = realpathSync(root);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            if (openedPath === canonicalRoot) {
                Object.defineProperty(handle, "sync", {
                    configurable: true,
                    value: async () => {
                        rootSyncCalls += 1;
                        throw new Error(privateCanary);
                    }
                });
            }
            if (isRandomConversationStage(openedPath, finalName)) stageOpenCalls += 1;
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ConversationExporter(db).exportChanged(root, manifest),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, privateCanary)
        );
        assert.equal(rootSyncCalls, 1);
        assert.equal(stageOpenCalls, 0, "no stage may open before the new child is durably linked");
        assert.deepEqual(manifest.chats, {});
        assert.deepEqual(randomConversationStages(path.join(root, "conversations"), finalName), []);
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a newly created conversations directory stays pinned across its parent sync", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const conversations = path.join(root, "conversations");
    const movedConversations = path.join(root, "conversations-pinned-before-sync");
    const finalName = aliceFileName();
    const replacementCanary = "PRIVATE_EXPORT_POST_ROOT_SYNC_SWAP_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const manifest = emptyManifest();
    let swapped = false;
    let stageOpenCalls = 0;
    try {
        const canonicalRoot = realpathSync(root);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            if (openedPath === canonicalRoot) {
                const originalSync = handle.sync.bind(handle);
                Object.defineProperty(handle, "sync", {
                    configurable: true,
                    value: async () => {
                        await originalSync();
                        if (swapped) return;
                        swapped = true;
                        renameSync(conversations, movedConversations);
                        mkdirSync(conversations);
                        writeFileSync(path.join(conversations, "canary"), replacementCanary);
                    }
                });
            }
            if (isRandomConversationStage(openedPath, finalName)) stageOpenCalls += 1;
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ConversationExporter(db).exportChanged(root, manifest),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, replacementCanary)
        );
        assert.equal(swapped, true);
        assert.equal(stageOpenCalls, 0, "the swapped namespace must be rejected before staging");
        assert.deepEqual(readdirSync(movedConversations), []);
        assert.equal(readFileSync(path.join(conversations, "canary"), "utf8"), replacementCanary);
        assert.equal(existsSync(path.join(conversations, finalName)), false);
        assert.deepEqual(manifest.chats, {});
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("a confirmed export does not advance the manifest until pinned handles close", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const conversations = path.join(root, "conversations");
    const finalName = aliceFileName();
    const finalPath = path.join(conversations, finalName);
    const privateCanary = "PRIVATE_EXPORT_DIRECTORY_CLOSE_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const manifest = emptyManifest();
    let conversationsCloseCalls = 0;
    let rootCloseCalls = 0;
    try {
        mkdirSync(conversations);
        const canonicalRoot = realpathSync(root);
        const canonicalConversations = realpathSync(conversations);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            if (openedPath === canonicalRoot || openedPath === canonicalConversations) {
                const originalClose = handle.close.bind(handle);
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        await originalClose();
                        if (openedPath === canonicalConversations) {
                            conversationsCloseCalls += 1;
                            throw new Error(privateCanary);
                        }
                        rootCloseCalls += 1;
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;

        await assert.rejects(
            () => new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 }),
            error => assertFixedError(error, EXPORT_SAVE_ERROR, privateCanary)
        );
        assert.equal(conversationsCloseCalls, 1);
        assert.equal(rootCloseCalls, 1);
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 12345);
        assert.deepEqual(manifest.chats, {});
        assert.deepEqual(randomConversationStages(conversations, finalName), []);
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test("verified success uses one canonical private stage, syncs, closes, then advances the manifest", async () => {
    const db = seedSingleChat();
    const container = tmpRoot();
    const realRoot = path.join(container, "real-backup");
    const aliasRoot = path.join(container, "backup-alias");
    const finalName = aliceFileName();
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const manifest = emptyManifest();
    const opened: Array<{
        path: string;
        flags: unknown;
        mode: unknown;
        closeCalls: number;
        syncCalls: number;
        manifestEmptyAtClose?: boolean;
    }> = [];
    let manifestWasEmptyAtDirectorySync = false;
    try {
        mkdirSync(realRoot);
        symlinkSync(realRoot, aliasRoot);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            const record = {
                path: openedPath,
                flags: args[1],
                mode: args[2],
                closeCalls: 0,
                syncCalls: 0,
                manifestEmptyAtClose: undefined as boolean | undefined
            };
            opened.push(record);
            const originalClose = handle.close.bind(handle);
            const originalSync = handle.sync.bind(handle);
            Object.defineProperties(handle, {
                close: {
                    configurable: true,
                    value: async () => {
                        record.closeCalls += 1;
                        record.manifestEmptyAtClose = Object.keys(manifest.chats).length === 0;
                        await originalClose();
                    }
                },
                sync: {
                    configurable: true,
                    value: async () => {
                        record.syncCalls += 1;
                        if (path.basename(openedPath) === "conversations") {
                            manifestWasEmptyAtDirectorySync = Object.keys(manifest.chats).length === 0;
                        }
                        await originalSync();
                    }
                }
            });
            return handle;
        }) as typeof fsp.open;

        const result = await new ConversationExporter(db).exportChanged(aliasRoot, manifest, { nowMs: 12345 });

        const canonicalRoot = realpathSync(realRoot);
        const canonicalConversations = realpathSync(path.join(realRoot, "conversations"));
        const finalPath = path.join(canonicalConversations, finalName);
        const stages = opened.filter(record => isRandomConversationStage(record.path, finalName));
        assert.equal(stages.length, 1, "exactly one random conversation stage is opened");
        const stage = stages[0]!;
        assert.equal(path.dirname(stage.path), canonicalConversations);
        const flags = Number(stage.flags);
        assert.equal((flags & fs.constants.O_CREAT) !== 0, true);
        assert.equal((flags & fs.constants.O_EXCL) !== 0, true);
        assert.equal((flags & fs.constants.O_NONBLOCK) !== 0, true);
        const expectedNoFollow = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;
        assert.equal((flags & expectedNoFollow) !== 0, true);
        assert.equal(stage.mode, 0o600);
        assert.equal(stage.syncCalls, 1);
        assert.equal(lstatSync(finalPath).mode & 0o777, 0o600);
        assert.equal(lstatSync(finalPath).isFile(), true);
        assert.equal(lstatSync(finalPath).nlink, 1);

        const rootHandle = opened.find(record => record.path === canonicalRoot);
        const conversationsHandle = opened.find(record => record.path === canonicalConversations);
        assert.ok(rootHandle, "the canonical backup root is pinned");
        assert.ok(conversationsHandle, "the canonical conversations directory is pinned");
        assert.equal(conversationsHandle!.syncCalls, 1);
        assert.equal(manifestWasEmptyAtDirectorySync, true);
        assert.ok(
            opened.every(record => record.closeCalls === 1),
            "every opened descriptor closes exactly once"
        );
        assert.ok(
            opened.every(record => record.manifestEmptyAtClose === true),
            "the manifest advances only after every opened descriptor closes"
        );
        assert.equal(result.exported, 1);
        assert.ok(Object.hasOwn(manifest.chats, ALICE_GUID));
        assert.deepEqual(randomConversationStages(canonicalConversations, finalName), []);
        assert.equal(existsSync(`${finalPath}.partial`), false);
        assert.equal(JSON.parse(readFileSync(finalPath, "utf8")).exportedAt, 12345);
    } finally {
        mutableFsp.open = originalOpen;
        db.close();
        rmSync(container, { recursive: true, force: true });
    }
});

test("a __proto__ chat guid becomes an own manifest key only after a confirmed commit", async () => {
    const db = seedSingleChat();
    const root = tmpRoot();
    const manifest = emptyManifest();
    try {
        db.prepare("UPDATE chat SET guid = ? WHERE ROWID = 1").run("__proto__");
        const originalPrototype = Object.getPrototypeOf(manifest.chats);

        const result = await new ConversationExporter(db).exportChanged(root, manifest, { nowMs: 12345 });

        assert.equal(result.exported, 1);
        assert.equal(Object.getPrototypeOf(manifest.chats), originalPrototype);
        assert.equal(Object.hasOwn(manifest.chats, "__proto__"), true);
        const state = Object.getOwnPropertyDescriptor(manifest.chats, "__proto__")?.value;
        assert.equal(state.maxMessageDate, 2000);
        assert.equal(state.messageCount, 2);
        assert.match(state.contentSha256, /^[0-9a-f]{64}$/);
        assert.match(state.payloadSha256, /^[0-9a-f]{64}$/);
        assert.ok(state.payloadBytes > 0);
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});
