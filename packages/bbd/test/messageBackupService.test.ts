import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryBackupRunStore } from "../src/message-backup/BackupRun";
import {
    BACKUP_DIR_NAME,
    MessageBackupService,
    STATUS_EVENT,
    timestampName,
    type MessageBackupSettings
} from "../src/message-backup/MessageBackupService";
import { FolderMounter, type MountHandle, type Mounter } from "../src/message-backup/SmbMounter";
import { buildMessageBackupOperations } from "../src/api/operations/messageBackupOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

/** A full on-disk fixture: chat.db file, attachments root with a file, destination dir. */
function makeFixture() {
    const root = mkdtempSync(path.join(tmpdir(), "gator-backup-svc-"));
    const chatDbPath = path.join(root, "chat.db");
    const attRoot = path.join(root, "Attachments");
    const dest = path.join(root, "dest");
    const tmp = path.join(root, "tmp");
    mkdirSync(path.join(attRoot, "ab"), { recursive: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(path.join(attRoot, "ab", "pic.png"), "png-bytes");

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
        "iMessage;-;+1111", "+1111", "Alice", 45
    );
    db.prepare("INSERT INTO message(guid, text, date) VALUES (?,?,?)").run("m1", "hello", 1000);
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,1)").run();
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?,?)").run(
        "att-1", path.join(attRoot, "ab", "pic.png"), "image/png", "pic.png", 9
    );
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1,1)").run();
    db.close();

    return { root, chatDbPath, attRoot, dest, tmp, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeService(
    f: ReturnType<typeof makeFixture>,
    overrides: {
        settings?: Partial<MessageBackupSettings>;
        makeMounter?: (s: MessageBackupSettings) => Mounter;
        now?: () => number;
    } = {}
) {
    const settings: MessageBackupSettings = {
        enabled: true,
        destinationType: "folder",
        folderPath: f.dest,
        smbUrl: "",
        smbUsername: "",
        smbPassword: "",
        interval: "daily",
        retainSnapshots: 7,
        ...overrides.settings
    };
    const runStore = new InMemoryBackupRunStore();
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const service = new MessageBackupService({
        settings: () => settings,
        runStore,
        chatDbPath: f.chatDbPath,
        attachmentRoot: f.attRoot,
        tmpDir: f.tmp,
        emit: (event, data) => events.push({ event, data: data as Record<string, unknown> }),
        logger: silent,
        ...(overrides.makeMounter ? { makeMounter: overrides.makeMounter } : {}),
        ...(overrides.now ? { now: overrides.now } : {})
    });
    return { service, runStore, events, settings };
}

test("happy path: full destination layout, success row with stats, status events", async () => {
    const f = makeFixture();
    try {
        const { service, runStore, events } = makeService(f);
        const result = service.runNow("manual");
        assert.equal(result.started, true);
        await result.completion;

        const backupRoot = path.join(f.dest, BACKUP_DIR_NAME);
        const snapshots = readdirSync(path.join(backupRoot, "snapshots"));
        assert.equal(snapshots.length, 1);
        assert.match(snapshots[0]!, /^chat-.*\.db$/);
        assert.equal(readdirSync(path.join(backupRoot, "conversations")).length, 1);
        assert.equal(readFileSync(path.join(backupRoot, "attachments", "ab", "pic.png"), "utf8"), "png-bytes");
        assert.ok(existsSync(path.join(backupRoot, "attachments-manifest.json")));
        const info = JSON.parse(readFileSync(path.join(backupRoot, "backup-info.json"), "utf8"));
        assert.equal(info.chatsExported, 1);
        assert.equal(info.attachmentsCopied, 1);

        const [run] = await runStore.list();
        assert.equal(run!.status, "success");
        assert.equal(run!.trigger, "manual");
        assert.equal(run!.chatsExported, 1);
        assert.equal(run!.attachmentsCopied, 1);
        assert.equal(run!.snapshotName, snapshots[0]);

        assert.ok(events.every(e => e.event === STATUS_EVENT));
        const states = events.map(e => e.data.state);
        assert.equal(states[0], "running");
        assert.equal(states.at(-1), "success");

        // Second run: incremental — nothing re-copied, chat unchanged, snapshot added.
        const again = service.runNow("manual");
        await again.completion;
        const [latest] = await runStore.list();
        assert.equal(latest!.attachmentsCopied, 0);
        assert.equal(latest!.chatsExported, 0);
    } finally {
        f.cleanup();
    }
});

test("concurrency: a second runNow while one is in flight reports already-running", async () => {
    const f = makeFixture();
    try {
        let release!: () => void;
        const gate = new Promise<void>(r => (release = r));
        const makeMounter = (s: MessageBackupSettings): Mounter => ({
            async prepare(): Promise<MountHandle> {
                await gate;
                return new FolderMounter(s.folderPath).prepare();
            }
        });
        const { service } = makeService(f, { makeMounter });

        const first = service.runNow("manual");
        assert.equal(first.started, true);
        const second = service.runNow("manual");
        assert.equal(second.started, false);
        assert.equal(second.alreadyRunning, true);

        release();
        await first.completion;
        // After completion a new run may start again.
        const third = service.runNow("manual");
        assert.equal(third.started, true);
        await third.completion;
    } finally {
        f.cleanup();
    }
});

test("tick due math: disabled never runs; due after interval elapses", async () => {
    const f = makeFixture();
    try {
        let nowMs = 1_000_000;
        const disabled = makeService(f, { settings: { enabled: false }, now: () => nowMs });
        assert.equal(await disabled.service.tick(), false);
        assert.equal(await disabled.service.nextDueAt(), null);

        const { service, runStore } = makeService(f, { now: () => nowMs });
        // Never backed up → due immediately.
        assert.equal(await service.tick(), true);
        await waitForIdle(service);
        assert.equal((await runStore.list())[0]!.status, "success");

        // Not due again until the daily interval passes.
        assert.equal(await service.tick(), false);
        nowMs += 24 * 60 * 60 * 1000 + 1;
        assert.equal(await service.tick(), true);
        await waitForIdle(service);
        assert.equal((await runStore.list()).length, 2);
    } finally {
        f.cleanup();
    }
});

test("mount failure: failed row + failed event; snapshot failure still unmounts", async () => {
    const f = makeFixture();
    try {
        // Case 1: mount itself fails.
        const failMount = makeService(f, {
            makeMounter: () => ({
                prepare: async () => {
                    throw new Error("mount boom");
                }
            })
        });
        await failMount.service.runNow("manual").completion;
        const [run1] = await failMount.runStore.list();
        assert.equal(run1!.status, "failed");
        assert.match(run1!.error!, /mount boom/);
        assert.equal(failMount.events.at(-1)!.data.state, "failed");

        // Case 2: mount succeeds, snapshot fails (chat.db gone) → cleanup still runs.
        rmSync(f.chatDbPath);
        let cleaned = false;
        const failSnap = makeService(f, {
            makeMounter: s => ({
                prepare: async () => ({
                    root: s.folderPath,
                    cleanup: async () => {
                        cleaned = true;
                    }
                })
            })
        });
        await failSnap.service.runNow("manual").completion;
        const [run2] = await failSnap.runStore.list();
        assert.equal(run2!.status, "failed");
        assert.match(run2!.error!, /Full Disk Access/);
        assert.equal(cleaned, true, "unmount must run even on failure");
    } finally {
        f.cleanup();
    }
});

test("retention: keeps only the newest N snapshots", async () => {
    const f = makeFixture();
    try {
        let nowMs = 1_700_000_000_000;
        const { service } = makeService(f, { settings: { retainSnapshots: 2 }, now: () => nowMs });
        for (let i = 0; i < 3; i++) {
            await service.runNow("manual").completion;
            nowMs += 60_000; // distinct snapshot names
        }
        const snapshots = readdirSync(path.join(f.dest, BACKUP_DIR_NAME, "snapshots")).sort();
        assert.equal(snapshots.length, 2);
        // The oldest was pruned: the two newest timestamps survive.
        assert.equal(snapshots[0], `chat-${timestampName(1_700_000_000_000 + 60_000)}.db`);
        assert.equal(snapshots[1], `chat-${timestampName(1_700_000_000_000 + 120_000)}.db`);
    } finally {
        f.cleanup();
    }
});

test("interrupted runs are marked failed on start()", async () => {
    const f = makeFixture();
    try {
        const { service, runStore } = makeService(f);
        await runStore.create("scheduled", 111); // orphaned `running` row from a "crash"
        await service.start();
        service.stop();
        const [run] = await runStore.list();
        assert.equal(run!.status, "failed");
        assert.match(run!.error!, /interrupted/);
    } finally {
        f.cleanup();
    }
});

test("operations: run-now + status round-trip; adminOnly rejects non-trusted callers", async () => {
    const f = makeFixture();
    try {
        const { service } = makeService(f);
        const ops = buildMessageBackupOperations({ service });
        const by = (name: string) => ops.find(o => o.name === name)!;
        const ctx = { logger: silent };
        const auth = { password: "pw" };

        // adminOnly: the shared password alone is NOT enough.
        const denied = await executeOperation(by("message-backup-run-now"), { input: {}, credential: "pw" }, ctx, auth);
        assert.equal(denied.status, 403);

        const started = await executeOperation(
            by("message-backup-run-now"),
            { input: {}, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(started.status, 200);
        assert.equal((started.data as { started: boolean }).started, true);
        await waitForIdle(service);

        const status = await executeOperation(
            by("message-backup-status"),
            { input: {}, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(status.status, 200);
        const data = status.data as { running: boolean; runs: { status: string }[]; nextDueAt: number };
        assert.equal(data.running, false);
        assert.equal(data.runs[0]!.status, "success");
        assert.ok(data.nextDueAt > 0);

        const probe = await executeOperation(
            by("message-backup-test-connection"),
            { input: {}, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(probe.status, 200);
        assert.equal((probe.data as { ok: boolean; root: string }).root, f.dest);
    } finally {
        f.cleanup();
    }
});

test("testConnection: write-probe failure still unmounts (cleanup runs in finally)", async () => {
    const f = makeFixture();
    try {
        // Point the mount root at a regular file so mkdir(backupRoot) fails with ENOTDIR.
        const filePath = path.join(f.root, "not-a-dir");
        writeFileSync(filePath, "x");
        let cleaned = false;
        const { service } = makeService(f, {
            makeMounter: () => ({
                prepare: async () => ({
                    root: filePath,
                    cleanup: async () => {
                        cleaned = true;
                    }
                })
            })
        });
        await assert.rejects(() => service.testConnection(), /ENOTDIR|not a directory/i);
        assert.equal(cleaned, true, "cleanup must run even when the write-probe fails");
    } finally {
        f.cleanup();
    }
});

/** Poll until the service reports not-running (ops fire-and-forget the pipeline). */
async function waitForIdle(service: MessageBackupService): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (!(await service.status()).running) return;
        await new Promise(r => setTimeout(r, 25));
    }
    throw new Error("backup never finished");
}
