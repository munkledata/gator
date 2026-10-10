import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import fs, {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryBackupRunStore } from "../src/message-backup/BackupRun";
import { BACKUP_DIR_NAME, MessageBackupService } from "../src/message-backup/MessageBackupService";
import type { Logger, LogLevel } from "../src/core/logger";

// exFAT and FAT32 (common on USB drives) give a new, empty file a placeholder inode number that
// changes on its first write. Only a real volume behaves like that, so these tests run the real
// backup writers against small temporary disk images. They need macOS and hdiutil.
const HDIUTIL = "/usr/bin/hdiutil";
const SKIP = process.platform !== "darwin" || !fs.existsSync(HDIUTIL);

interface CapturedLog {
    level: LogLevel;
    message: string;
}

function makeLogCapture(): { logger: Logger; entries: CapturedLog[] } {
    const entries: CapturedLog[] = [];
    const record = (level: LogLevel, message: string): void => {
        entries.push({ level, message });
    };
    const logger: Logger = {
        trace: message => record("trace", message),
        debug: message => record("debug", message),
        info: message => record("info", message),
        warn: message => record("warn", message),
        error: message => record("error", message),
        fatal: message => record("fatal", message),
        child: () => logger
    };
    return { logger, entries };
}

/** Create and attach a temporary 64 MB disk image, run `body`, then always detach and delete it. */
async function withDiskImage(fsName: string, body: (dir: string, mnt: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "gator-backup-fat-"));
    const mnt = path.join(dir, "mnt");
    let attached = false;
    try {
        execFileSync(
            HDIUTIL,
            ["create", "-size", "64m", "-fs", fsName, "-volname", "GTRBK", "-type", "UDIF", path.join(dir, "img")],
            { stdio: "pipe" }
        );
        mkdirSync(mnt);
        execFileSync(HDIUTIL, ["attach", "-nobrowse", "-noverify", "-mountpoint", mnt, path.join(dir, "img.dmg")], {
            stdio: "pipe"
        });
        attached = true;
        await body(dir, mnt);
    } finally {
        if (attached) execFileSync(HDIUTIL, ["detach", "-force", mnt], { stdio: "pipe" });
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * A synthetic chat.db with one conversation and one attachment on the local disk, backing up to
 * `<mnt>/backup`. `emptyAttachment` adds a second, zero-byte attachment; `paddingBytes` makes the
 * database bigger.
 */
function makeFixture(dir: string, mnt: string, options: { emptyAttachment?: boolean; paddingBytes?: number } = {}) {
    const chatDbPath = path.join(dir, "chat.db");
    const attRoot = path.join(dir, "Attachments");
    const dest = path.join(mnt, "backup");
    const tmp = path.join(dir, "tmp");
    mkdirSync(path.join(attRoot, "ab"), { recursive: true });
    mkdirSync(path.join(attRoot, "cd"), { recursive: true });
    mkdirSync(dest);
    writeFileSync(path.join(attRoot, "ab", "pic.png"), "png-bytes");
    writeFileSync(path.join(attRoot, "cd", "empty.txt"), "");

    const db = new Database(chatDbPath);
    db.exec(`
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, chat_identifier TEXT,
            display_name TEXT, style INTEGER, is_archived INTEGER DEFAULT 0, group_id TEXT);
        CREATE TABLE message(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, date INTEGER,
            handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
        CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join(chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE handle(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, country TEXT, service TEXT, uncanonicalized_id TEXT);
        CREATE TABLE attachment(ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0, hide_attachment INTEGER DEFAULT 0);
        CREATE TABLE message_attachment_join(message_id INTEGER, attachment_id INTEGER);
    `);
    db.prepare("INSERT INTO chat(guid, chat_identifier, display_name, style) VALUES (?,?,?,?)").run(
        "iMessage;-;+1111",
        "+1111",
        "Alice",
        45
    );
    db.prepare("INSERT INTO message(guid, text, date) VALUES (?,?,?)").run("m1", "hello", 1000);
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,1)").run();
    const insertAttachment = db.prepare(
        "INSERT INTO attachment(guid, filename, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?,?)"
    );
    insertAttachment.run("att-1", path.join(attRoot, "ab", "pic.png"), "image/png", "pic.png", 9);
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1,1)").run();
    if (options.emptyAttachment) {
        insertAttachment.run("att-2", path.join(attRoot, "cd", "empty.txt"), "text/plain", "empty.txt", 0);
        db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1,2)").run();
    }
    if (options.paddingBytes) {
        db.exec(`CREATE TABLE padding(data BLOB); INSERT INTO padding VALUES (zeroblob(${options.paddingBytes}));`);
    }
    db.close();
    return { chatDbPath, attRoot, dest, tmp };
}

function makeService(f: ReturnType<typeof makeFixture>, logger: Logger) {
    const runStore = new InMemoryBackupRunStore();
    const service = new MessageBackupService({
        settings: () => ({
            enabled: true,
            destinationType: "folder",
            folderPath: f.dest,
            smbUrl: "",
            smbUsername: "",
            smbPassword: "",
            interval: "daily",
            retainSnapshots: 7
        }),
        runStore,
        chatDbPath: f.chatDbPath,
        attachmentRoot: f.attRoot,
        tmpDir: f.tmp,
        emit: () => {},
        logger
    });
    return { service, runStore };
}

/** Fill the volume with a filler file until only about `leaveBytes` stay free. */
function fillVolume(mnt: string, leaveBytes: number): void {
    const fd = fs.openSync(path.join(mnt, "filler.bin"), "w");
    try {
        const chunk = Buffer.alloc(1024 * 1024);
        for (;;) {
            const { bavail, bsize } = fs.statfsSync(mnt);
            const toWrite = Math.min(chunk.length, bavail * bsize - leaveBytes);
            if (toWrite <= 0) break;
            fs.writeSync(fd, chunk, 0, toWrite);
            fs.fsyncSync(fd);
        }
    } finally {
        fs.closeSync(fd);
    }
}

/** Names of the backup writers' temporary files left anywhere on the volume. */
function leftoverTempFiles(mnt: string): string[] {
    return readdirSync(mnt, { recursive: true, encoding: "utf8" }).filter(
        name => name.endsWith(".partial") || name.endsWith(".probe")
    );
}

/** Run Test connection and then one manual backup; return the finished run and the log lines. */
async function testConnectionThenBackUp(f: ReturnType<typeof makeFixture>) {
    const capture = makeLogCapture();
    const { service, runStore } = makeService(f, capture.logger);
    await service.testConnection();
    const started = await service.runNow("manual");
    await started.completion;
    const [run] = await runStore.list();
    return { run, logs: JSON.stringify(capture.entries) };
}

const FAT_FAMILY = ["ExFAT", "MS-DOS FAT32"];

test("Test connection and a full backup run work on exFAT and FAT32 drives", { skip: SKIP }, async t => {
    for (const fsName of FAT_FAMILY) {
        await t.test(fsName, () =>
            withDiskImage(fsName, async (dir, mnt) => {
                const f = makeFixture(dir, mnt);

                const { run, logs } = await testConnectionThenBackUp(f);

                assert.equal(run?.status, "success", logs);
                const backupRoot = path.join(f.dest, BACKUP_DIR_NAME);
                const snapshots = readdirSync(path.join(backupRoot, "snapshots"));
                assert.equal(snapshots.length, 1);
                assert.match(snapshots[0]!, /^chat-.*\.db$/);
                assert.equal(readdirSync(path.join(backupRoot, "conversations")).length, 1);
                assert.equal(readFileSync(path.join(backupRoot, "attachments", "ab", "pic.png"), "utf8"), "png-bytes");
                assert.ok(existsSync(path.join(backupRoot, "attachments-manifest.json")));
                assert.ok(existsSync(path.join(backupRoot, "backup-info.json")));
                assert.deepEqual(leftoverTempFiles(mnt), []);
            })
        );
    }
});

// An empty file on exFAT and FAT also gets a new placeholder inode number when it is renamed.
test("a zero-byte attachment backs up on exFAT and FAT32 drives", { skip: SKIP }, async t => {
    for (const fsName of FAT_FAMILY) {
        await t.test(fsName, () =>
            withDiskImage(fsName, async (dir, mnt) => {
                const f = makeFixture(dir, mnt, { emptyAttachment: true });

                const first = await testConnectionThenBackUp(f);

                assert.equal(first.run?.status, "success", first.logs);
                assert.equal(first.run?.attachmentsCopied, 2);
                const backupRoot = path.join(f.dest, BACKUP_DIR_NAME);
                assert.equal(statSync(path.join(backupRoot, "attachments", "cd", "empty.txt")).size, 0);
                assert.deepEqual(leftoverTempFiles(mnt), []);

                // The next run finds both files already backed up and copies nothing.
                const second = await testConnectionThenBackUp(f);

                assert.equal(second.run?.status, "success", second.logs);
                assert.equal(second.run?.attachmentsCopied, 0);
            })
        );
    }
});

test("a full exFAT drive fails the run at the snapshot step and leaves no temporary file", { skip: SKIP }, () =>
    withDiskImage("ExFAT", async (dir, mnt) => {
        const f = makeFixture(dir, mnt, { paddingBytes: 2 * 1024 * 1024 });
        const capture = makeLogCapture();
        const { service, runStore } = makeService(f, capture.logger);
        // Leave room for the first 1 MiB chunk of the 2 MiB snapshot copy but not the rest, so the
        // copy fails part-way with data already in its temporary file.
        fillVolume(mnt, 1536 * 1024);

        const started = await service.runNow("manual");
        await started.completion;

        const [run] = await runStore.list();
        assert.equal(run?.status, "failed");
        assert.deepEqual(leftoverTempFiles(mnt), []);
        const { bavail, bsize } = fs.statfsSync(mnt);
        assert.deepEqual(
            capture.entries,
            [
                {
                    level: "error",
                    message: "message-backup: pipeline failed; trigger=manual; step=snapshot; code=ENOSPC"
                }
            ],
            `free bytes after the run: ${bavail * bsize}`
        );
    })
);
