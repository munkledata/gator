import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import Fastify from "fastify";
import fs, {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    AdminDashboardOperations,
    MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE,
    MESSAGE_BACKUP_STATUS_FIXTURE,
    MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
} from "@bluebubbles/admin-contract";
import { InMemoryBackupRunStore, type BackupRunStore } from "../src/message-backup/BackupRun";
import {
    BACKUP_DIR_NAME,
    BACKUP_FAILURE_MESSAGE,
    MessageBackupService,
    STATUS_EVENT,
    messageBackupSnapshotName,
    type MessageBackupSettings
} from "../src/message-backup/MessageBackupService";
import { FolderMounter, type MountHandle, type Mounter } from "../src/message-backup/SmbMounter";
import { buildMessageBackupOperations } from "../src/api/operations/messageBackupOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface CapturedLog {
    level: LogLevel;
    message: string;
    args: unknown[];
}

interface LogCapture {
    logger: Logger;
    entries: CapturedLog[];
    childBindings: Record<string, unknown>[];
}

const PRIVATE_LOG_CANARIES = [
    "UNLABELED_PRIVATE_PROSE_CANARY",
    "/Users/private/Library/Messages/chat.db",
    "smb://backup-user:backup-pass@nas.local/private-share",
    "password=message-backup-secret",
    "Bearer message-backup-bearer-secret",
    "backup-run-01J9PRIVATEIDENTIFIER",
    "chat-2099-01-02T03-04-05.db",
    "message-backup-secret",
    "message-backup-bearer-secret"
] as const;

function makePrivateError(label: string, code: string = PRIVATE_LOG_CANARIES[5]): Error {
    return Object.assign(new Error(`${label}: ${PRIVATE_LOG_CANARIES.join(" | ")}`), { code, errno: 5 });
}

function makeLogCapture(): LogCapture {
    const entries: CapturedLog[] = [];
    const childBindings: Record<string, unknown>[] = [];
    const record = (level: LogLevel, message: string, args: unknown[]): void => {
        entries.push({ level, message, args });
    };
    const logger: Logger = {
        trace: (message, ...args) => record("trace", message, args),
        debug: (message, ...args) => record("debug", message, args),
        info: (message, ...args) => record("info", message, args),
        warn: (message, ...args) => record("warn", message, args),
        error: (message, ...args) => record("error", message, args),
        fatal: (message, ...args) => record("fatal", message, args),
        child: bindings => {
            childBindings.push(bindings);
            return logger;
        }
    };
    return { logger, entries, childBindings };
}

function assertReviewedLogs(
    capture: LogCapture,
    expected: { level: LogLevel; message: string }[],
    forbidden: readonly string[] = []
): void {
    assert.deepEqual(capture.childBindings, [{ component: "MessageBackup" }]);
    assert.deepEqual(
        capture.entries.map(({ level, message }) => ({ level, message })),
        expected
    );
    for (const entry of capture.entries) {
        assert.equal(typeof entry.message, "string", "the reviewed message must be the sole string argument");
        assert.deepEqual(entry.args, [], "retained logger calls must receive exactly one reviewed string argument");
        assert.doesNotMatch(entry.message, /[\r\n]/, "reviewed log messages remain single-line");
    }
    const retained = capture.entries.map(entry => entry.message).join("\n");
    for (const canary of [...PRIVATE_LOG_CANARIES, ...forbidden]) {
        assert.equal(retained.includes(canary), false, `retained logs must omit private value: ${canary}`);
    }
}

/** Compare plain transport data while allowing validated records to use null prototypes. */
function assertPlainDataEqual(actual: unknown, expected: unknown, message?: string): void {
    assert.deepEqual(structuredClone(actual), structuredClone(expected), message);
}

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
        "iMessage;-;+1111",
        "+1111",
        "Alice",
        45
    );
    db.prepare("INSERT INTO message(guid, text, date) VALUES (?,?,?)").run("m1", "hello", 1000);
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id) VALUES (1,1)").run();
    db.prepare("INSERT INTO attachment(guid, filename, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?,?)").run(
        "att-1",
        path.join(attRoot, "ab", "pic.png"),
        "image/png",
        "pic.png",
        9
    );
    db.prepare("INSERT INTO message_attachment_join(message_id, attachment_id) VALUES (1,1)").run();
    db.close();

    return {
        root,
        chatDbPath,
        attRoot,
        dest,
        tmp,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function makeService(
    f: ReturnType<typeof makeFixture>,
    overrides: {
        settings?: Partial<MessageBackupSettings>;
        makeMounter?: (s: MessageBackupSettings) => Mounter;
        runStore?: BackupRunStore;
        now?: () => number;
        logger?: Logger;
        emit?: (event: string, data: unknown) => void;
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
    const runStore = overrides.runStore ?? new InMemoryBackupRunStore();
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const service = new MessageBackupService({
        settings: () => settings,
        runStore,
        chatDbPath: f.chatDbPath,
        attachmentRoot: f.attRoot,
        tmpDir: f.tmp,
        emit: overrides.emit ?? ((event, data) => events.push({ event, data: data as Record<string, unknown> })),
        logger: overrides.logger ?? silent,
        ...(overrides.makeMounter ? { makeMounter: overrides.makeMounter } : {}),
        ...(overrides.now ? { now: overrides.now } : {})
    });
    return { service, runStore, events, settings };
}

const BACKUP_INFO_NAME = "backup-info.json";

function backupRootOf(fixture: ReturnType<typeof makeFixture>): string {
    return path.join(fixture.dest, BACKUP_DIR_NAME);
}

function backupInfoPathOf(fixture: ReturnType<typeof makeFixture>): string {
    return path.join(backupRootOf(fixture), BACKUP_INFO_NAME);
}

function isRandomBackupInfoStage(filePath: unknown): boolean {
    if (typeof filePath !== "string") return false;
    const base = path.basename(filePath);
    return base.startsWith(`.${BACKUP_INFO_NAME}.`) && base.endsWith(".partial");
}

function randomBackupInfoStages(fixture: ReturnType<typeof makeFixture>): string[] {
    const backupRoot = backupRootOf(fixture);
    if (!existsSync(backupRoot)) return [];
    return readdirSync(backupRoot).filter(name => isRandomBackupInfoStage(name));
}

const LEGACY_CONNECTION_PROBE_NAME = ".gator-write-test";
const CONNECTION_PROBE_SAVE_ERROR = "Backup destination could not be safely tested.";
const CONNECTION_PROBE_OUTCOME_UNKNOWN_ERROR = "Backup destination test outcome could not be confirmed.";

function isRandomConnectionProbe(filePath: unknown): filePath is string {
    if (typeof filePath !== "string") return false;
    const name = path.basename(filePath);
    return name.startsWith(`${LEGACY_CONNECTION_PROBE_NAME}.`) && name.endsWith(".probe");
}

function randomConnectionProbes(fixture: ReturnType<typeof makeFixture>): string[] {
    const backupRoot = backupRootOf(fixture);
    if (!existsSync(backupRoot)) return [];
    return readdirSync(backupRoot).filter(isRandomConnectionProbe);
}

async function completeManualBackup(service: MessageBackupService): Promise<void> {
    const started = await service.runNow("manual");
    assert.equal(started.started, true);
    await started.completion;
}

async function assertBackupInfoFailureTruth(
    runStore: BackupRunStore,
    events: { event: string; data: Record<string, unknown> }[],
    capture: LogCapture,
    expectedLogLine: string,
    forbidden: readonly string[] = []
): Promise<void> {
    const [run] = await runStore.list();
    assert.equal(run?.status, "failed");
    assert.equal(run?.error, BACKUP_FAILURE_MESSAGE);
    assert.equal(
        events.some(event => event.data.state === "success"),
        false
    );
    assert.equal(events.at(-1)?.data.state, "failed");
    const retainedTruth = JSON.stringify({ run, events });
    for (const canary of forbidden) {
        assert.equal(retainedTruth.includes(canary), false, `terminal truth leaked private value: ${canary}`);
    }
    assertReviewedLogs(capture, [{ level: "error", message: expectedLogLine }], forbidden);
}

const BACKUP_INFO_FAILURE_LOG = "message-backup: pipeline failed; trigger=manual; step=backup-info; details=omitted";

function overrideStore(base: BackupRunStore, overrides: Partial<BackupRunStore>): BackupRunStore {
    return {
        create: (trigger, nowMs) => base.create(trigger, nowMs),
        finish: (id, outcome, nowMs) => base.finish(id, outcome, nowMs),
        list: limit => base.list(limit),
        latest: () => base.latest(),
        markInterrupted: nowMs => base.markInterrupted(nowMs),
        ...overrides
    };
}

test("happy path: full destination layout, success row with stats, status events", async () => {
    const f = makeFixture();
    try {
        const { service, runStore, events } = makeService(f);
        const result = await service.runNow("manual");
        assert.equal(result.started, true);
        await result.completion;

        const backupRoot = path.join(f.dest, BACKUP_DIR_NAME);
        const snapshots = readdirSync(path.join(backupRoot, "snapshots"));
        assert.equal(snapshots.length, 1);
        assert.match(snapshots[0]!, /^chat-.*\.db$/);
        assert.equal(readdirSync(path.join(backupRoot, "conversations")).length, 1);
        assert.equal(readFileSync(path.join(backupRoot, "attachments", "ab", "pic.png"), "utf8"), "png-bytes");
        assert.ok(existsSync(path.join(backupRoot, "attachments-manifest.json")));
        const rawInfo = readFileSync(path.join(backupRoot, BACKUP_INFO_NAME), "utf8");
        const info = JSON.parse(rawInfo);
        assert.equal(rawInfo, JSON.stringify(info, null, 2), "backup-info keeps its pretty JSON contract");
        assert.deepEqual(Object.keys(info), [
            "finishedAt",
            "snapshotName",
            "snapshotBytes",
            "chatsExported",
            "chatsSkipped",
            "attachmentsCopied",
            "attachmentsMissing",
            "bytesCopied"
        ]);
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
        const again = await service.runNow("manual");
        await again.completion;
        const [latest] = await runStore.list();
        assert.equal(latest!.attachmentsCopied, 0);
        assert.equal(latest!.chatsExported, 0);
    } finally {
        f.cleanup();
    }
});

test("backup-info rejects unsafe final entries without touching outside canaries or reporting success", async t => {
    for (const kind of ["symlink", "hardlink", "fifo"] as const) {
        await t.test(kind, async () => {
            const f = makeFixture();
            const backupRoot = backupRootOf(f);
            const infoPath = backupInfoPathOf(f);
            const outside = path.join(f.root, `backup-info-outside-${kind}`);
            const canary = `PRIVATE_BACKUP_INFO_${kind.toUpperCase()}_CANARY`;
            const capture = makeLogCapture();
            let fifoReader: Awaited<ReturnType<typeof fsp.open>> | undefined;
            try {
                mkdirSync(backupRoot, { recursive: true });
                writeFileSync(outside, canary, { mode: 0o600 });
                if (kind === "symlink") {
                    symlinkSync(outside, infoPath);
                } else if (kind === "hardlink") {
                    linkSync(outside, infoPath);
                } else {
                    const made = spawnSync("mkfifo", [infoPath]);
                    assert.equal(made.status, 0, made.stderr.toString());
                    fifoReader = await fsp.open(infoPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
                }
                const { service, runStore, events } = makeService(f, { logger: capture.logger });

                await completeManualBackup(service);

                assert.equal(readFileSync(outside, "utf8"), canary);
                if (kind === "symlink") assert.equal(lstatSync(infoPath).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(infoPath).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(infoPath).isFIFO(), true);
                assert.deepEqual(randomBackupInfoStages(f), []);
                await assertBackupInfoFailureTruth(runStore, events, capture, BACKUP_INFO_FAILURE_LOG, [
                    canary,
                    outside,
                    infoPath
                ]);
            } finally {
                if (fifoReader) await fifoReader.close();
                f.cleanup();
            }
        });
    }
});

test("backup-info staging failures preserve the prior valid summary and clean the owned stage", async t => {
    const priorSummary = {
        finishedAt: 1,
        snapshotName: "chat-prior.db",
        snapshotBytes: 2,
        chatsExported: 3,
        chatsSkipped: 4,
        attachmentsCopied: 5,
        attachmentsMissing: 6,
        bytesCopied: 7
    };
    const prior = JSON.stringify(priorSummary, null, 2);

    for (const kind of ["zero-write", "sync-failure"] as const) {
        await t.test(kind, async () => {
            const f = makeFixture();
            const backupRoot = backupRootOf(f);
            const infoPath = backupInfoPathOf(f);
            const privateCanary = `PRIVATE_BACKUP_INFO_${kind.toUpperCase()}_CANARY`;
            const capture = makeLogCapture();
            const originalOpen = fsp.open;
            const mutableFsp = fsp as { open: typeof fsp.open };
            let stageCloseCalls = 0;
            try {
                mkdirSync(backupRoot, { recursive: true });
                writeFileSync(infoPath, prior, { mode: 0o600 });
                mutableFsp.open = (async (...args: unknown[]) => {
                    const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<
                        ReturnType<typeof fsp.open>
                    >;
                    if (isRandomBackupInfoStage(args[0])) {
                        const originalClose = handle.close.bind(handle);
                        Object.defineProperties(handle, {
                            ...(kind === "zero-write"
                                ? {
                                      write: {
                                          configurable: true,
                                          value: async (buffer: Uint8Array) => ({ bytesWritten: 0, buffer })
                                      }
                                  }
                                : {
                                      sync: {
                                          configurable: true,
                                          value: async () => {
                                              throw new Error(privateCanary);
                                          }
                                      }
                                  }),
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
                const { service, runStore, events } = makeService(f, { logger: capture.logger });

                await completeManualBackup(service);

                assert.equal(readFileSync(infoPath, "utf8"), prior);
                assert.equal(stageCloseCalls, 1);
                assert.deepEqual(randomBackupInfoStages(f), []);
                await assertBackupInfoFailureTruth(runStore, events, capture, BACKUP_INFO_FAILURE_LOG, [
                    privateCanary,
                    infoPath,
                    prior
                ]);
            } finally {
                mutableFsp.open = originalOpen;
                f.cleanup();
            }
        });
    }
});

test("backup-info rename commit followed by rejection reports failure without false success", async () => {
    const f = makeFixture();
    const infoPath = backupInfoPathOf(f);
    const privateCanary = "PRIVATE_BACKUP_INFO_RENAME_CANARY";
    const capture = makeLogCapture();
    const originalRename = fsp.rename;
    const mutableFsp = fsp as { rename: typeof fsp.rename };
    let renameCalls = 0;
    try {
        mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
            if (path.basename(String(args[1])) !== BACKUP_INFO_NAME) {
                return Reflect.apply(originalRename, fsp, args);
            }
            renameCalls += 1;
            await Reflect.apply(originalRename, fsp, args);
            throw new Error(privateCanary);
        }) as typeof fsp.rename;
        const { service, runStore, events } = makeService(f, { logger: capture.logger });

        await completeManualBackup(service);

        assert.equal(renameCalls, 1);
        const committed = JSON.parse(readFileSync(infoPath, "utf8"));
        assert.deepEqual(Object.keys(committed), [
            "finishedAt",
            "snapshotName",
            "snapshotBytes",
            "chatsExported",
            "chatsSkipped",
            "attachmentsCopied",
            "attachmentsMissing",
            "bytesCopied"
        ]);
        assert.deepEqual(randomBackupInfoStages(f), []);
        await assertBackupInfoFailureTruth(runStore, events, capture, BACKUP_INFO_FAILURE_LOG, [
            privateCanary,
            infoPath
        ]);
    } finally {
        mutableFsp.rename = originalRename;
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

        const first = await service.runNow("manual");
        assert.equal(first.started, true);
        const second = await service.runNow("manual");
        assert.equal(second.started, false);
        assert.equal(second.alreadyRunning, true);

        release();
        await first.completion;
        // After completion a new run may start again.
        const third = await service.runNow("manual");
        assert.equal(third.started, true);
        await third.completion;
    } finally {
        f.cleanup();
    }
});

test("status events: 'mounting' comes before runNow answers, a refused start sends nothing, and each run ends with one terminal event", async () => {
    // The dashboard's Message Backup field applies these events as they arrive and relies on this order.
    const f = makeFixture();
    try {
        let release!: () => void;
        const gate = new Promise<void>(resolve => (release = resolve));
        const makeMounter = (s: MessageBackupSettings): Mounter => ({
            async prepare(): Promise<MountHandle> {
                await gate;
                return new FolderMounter(s.folderPath).prepare();
            }
        });
        const { service, events } = makeService(f, { makeMounter });

        const first = await service.runNow("manual");
        assert.equal(first.started, true);
        assertPlainDataEqual(
            events.map(e => e.data),
            [{ state: "running", phase: "mounting", runId: first.runId, trigger: "manual" }]
        );

        const refused = await service.runNow("manual");
        assert.equal(refused.alreadyRunning, true);
        assert.equal(refused.runId, first.runId);
        assert.equal(events.length, 1);

        release();
        await first.completion;
        const second = await service.runNow("manual");
        assert.equal(second.started, true);
        await second.completion;

        const firstEvents = events.filter(e => e.data.runId === first.runId);
        const secondEvents = events.filter(e => e.data.runId === second.runId);
        assert.deepEqual(events, [...firstEvents, ...secondEvents]);
        for (const own of [firstEvents, secondEvents]) {
            assert.equal(own[0]!.data.phase, "mounting");
            assert.equal(own.filter(e => e.data.state !== "running").length, 1);
            assert.notEqual(own.at(-1)!.data.state, "running");
        }
    } finally {
        f.cleanup();
    }
});

test("concurrency: a connection test owns the mount lifecycle and blocks backup start until cleanup", async () => {
    const f = makeFixture();
    try {
        let cleanupStarted!: () => void;
        let releaseCleanup!: () => void;
        const cleaning = new Promise<void>(resolve => (cleanupStarted = resolve));
        const cleanupGate = new Promise<void>(resolve => (releaseCleanup = resolve));
        const { service } = makeService(f, {
            makeMounter: settings => ({
                prepare: async () => ({
                    root: settings.folderPath,
                    cleanup: async () => {
                        cleanupStarted();
                        await cleanupGate;
                    }
                })
            })
        });

        const probe = service.testConnection();
        await cleaning;
        const duringProbe = await service.status();
        assert.equal(duringProbe.testing, true);
        assert.equal(duringProbe.running, false);

        const blocked = await service.runNow("manual");
        assert.deepEqual(blocked, {
            started: false,
            alreadyRunning: false,
            busy: "connection-test"
        });

        releaseCleanup();
        await probe;
        const afterProbe = await service.status();
        assert.equal(afterProbe.testing, false);

        const accepted = await service.runNow("manual");
        assert.equal(accepted.started, true, "a run may start only after test-owned cleanup finishes");
        await accepted.completion;
    } finally {
        f.cleanup();
    }
});

test("connection attempts pin the captured SMB username and the next attempt reads changes live", async () => {
    const f = makeFixture();
    try {
        let firstPrepareStarted!: () => void;
        let releaseFirstPrepare!: () => void;
        const firstPreparing = new Promise<void>(resolve => (firstPrepareStarted = resolve));
        const firstPrepareGate = new Promise<void>(resolve => (releaseFirstPrepare = resolve));
        const capturedUsernames: string[] = [];
        const { service, settings, runStore } = makeService(f, {
            settings: {
                destinationType: "smb",
                smbUrl: "smb://nas/backups",
                smbUsername: "first-user"
            },
            makeMounter: captured => {
                capturedUsernames.push(captured.smbUsername);
                const attempt = capturedUsernames.length;
                return {
                    prepare: async () => {
                        if (attempt === 1) {
                            firstPrepareStarted();
                            await firstPrepareGate;
                        }
                        throw new Error("FAKE_USERNAME_CAPTURE_STOP_BEFORE_PROBE");
                    }
                };
            }
        });

        const first = service.testConnection();
        await firstPreparing;
        settings.smbUsername = "second-user";
        assert.deepEqual(capturedUsernames, ["first-user"], "the active attempt keeps its captured username");

        releaseFirstPrepare();
        await assert.rejects(first, /FAKE_USERNAME_CAPTURE_STOP_BEFORE_PROBE/);
        await assert.rejects(service.testConnection(), /FAKE_USERNAME_CAPTURE_STOP_BEFORE_PROBE/);
        assert.deepEqual(capturedUsernames, ["first-user", "second-user"], "the next attempt reads live settings");
        assert.equal((await runStore.list()).length, 0, "connection tests never create backup runs");
        assert.equal(existsSync(backupRootOf(f)), false, "the fake stops before any destination probe");
    } finally {
        f.cleanup();
    }
});

test("connection attempts pin captured folder mode while the next attempt reads SMB live", async () => {
    let firstPrepareStarted!: () => void;
    let releaseFirstPrepare!: () => void;
    const firstPreparing = new Promise<void>(resolve => (firstPrepareStarted = resolve));
    const firstPrepareGate = new Promise<void>(resolve => (releaseFirstPrepare = resolve));
    const liveSettings: MessageBackupSettings = {
        enabled: true,
        destinationType: "folder",
        folderPath: "/FAKE_DESTINATION_CAPTURE_FOLDER_MUST_NOT_BE_TOUCHED",
        smbUrl: "smb://fake-destination-capture.invalid/share",
        smbUsername: "fake-user",
        smbPassword: "fake-password",
        interval: "daily",
        retainSnapshots: 7
    };
    const captured: MessageBackupSettings[] = [];
    const runStore = new InMemoryBackupRunStore();
    const service = new MessageBackupService({
        // Match the backend closure: each read returns a fresh snapshot of current config.
        settings: () => ({ ...liveSettings }),
        runStore,
        chatDbPath: "/FAKE_DESTINATION_CAPTURE_CHAT_DB_MUST_NOT_BE_TOUCHED",
        attachmentRoot: "/FAKE_DESTINATION_CAPTURE_ATTACHMENTS_MUST_NOT_BE_TOUCHED",
        tmpDir: "/FAKE_DESTINATION_CAPTURE_TMP_MUST_NOT_BE_TOUCHED",
        emit: () => {},
        logger: silent,
        makeMounter: settings => {
            captured.push(settings);
            const attempt = captured.length;
            return {
                prepare: async () => {
                    if (attempt === 1) {
                        firstPrepareStarted();
                        await firstPrepareGate;
                    }
                    // Reject before probeBackupDestination, FolderMounter, SmbMounter, or any
                    // filesystem, network, AppleScript, and child-process boundary can run.
                    throw new Error("FAKE_DESTINATION_CAPTURE_STOP_BEFORE_PREPARE_EFFECTS");
                }
            };
        }
    });

    const first = service.testConnection();
    await firstPreparing;
    liveSettings.destinationType = "smb";
    assert.equal(captured[0]?.destinationType, "folder", "the active attempt keeps its folder snapshot");

    releaseFirstPrepare();
    await assert.rejects(first, /FAKE_DESTINATION_CAPTURE_STOP_BEFORE_PREPARE_EFFECTS/);
    await assert.rejects(service.testConnection(), /FAKE_DESTINATION_CAPTURE_STOP_BEFORE_PREPARE_EFFECTS/);
    assert.deepEqual(
        captured.map(settings => settings.destinationType),
        ["folder", "smb"],
        "the next attempt reads the live destination mode"
    );
    assert.equal((await runStore.list()).length, 0, "connection tests do not create backup runs");
});

test("connection attempts pin the private folder path while the next attempt reads changes safely", async () => {
    const privatePathA = "  /PRIVATE_FOLDER_PATH_A_CANARY/../must-not-be-touched  ";
    const privatePathB = "/PRIVATE_FOLDER_PATH_B_CANARY/must-not-be-touched";
    const privateFailureCanary = "PRIVATE_FOLDER_PATH_FAILURE_CANARY";
    let firstPrepareStarted!: () => void;
    let releaseFirstPrepare!: () => void;
    const firstPreparing = new Promise<void>(resolve => (firstPrepareStarted = resolve));
    const firstPrepareGate = new Promise<void>(resolve => (releaseFirstPrepare = resolve));
    const liveSettings: MessageBackupSettings = {
        enabled: true,
        destinationType: "folder",
        folderPath: privatePathA,
        smbUrl: "smb://fake-folder-capture.invalid/share",
        smbUsername: "fake-user",
        smbPassword: "fake-password",
        interval: "daily",
        retainSnapshots: 7
    };
    const capturedPaths: string[] = [];
    const emitted: unknown[] = [];
    const runStore = new InMemoryBackupRunStore();
    const capture = makeLogCapture();
    const service = new MessageBackupService({
        settings: () => ({ ...liveSettings }),
        runStore,
        chatDbPath: "/FAKE_FOLDER_CAPTURE_CHAT_DB_MUST_NOT_BE_TOUCHED",
        attachmentRoot: "/FAKE_FOLDER_CAPTURE_ATTACHMENTS_MUST_NOT_BE_TOUCHED",
        tmpDir: "/FAKE_FOLDER_CAPTURE_TMP_MUST_NOT_BE_TOUCHED",
        emit: (_event, payload) => emitted.push(payload),
        logger: capture.logger,
        makeMounter: settings => {
            capturedPaths.push(settings.folderPath);
            const attempt = capturedPaths.length;
            return {
                prepare: async () => {
                    if (attempt === 1) {
                        firstPrepareStarted();
                        await firstPrepareGate;
                    }
                    // The injected rejection occurs before a handle exists, so neither destination
                    // probing nor filesystem, network, AppleScript, or child-process work can start.
                    throw new Error(`${privateFailureCanary}: ${settings.folderPath}`);
                }
            };
        }
    });
    const operation = buildMessageBackupOperations({ service }).find(
        candidate => candidate.name === "message-backup-test-connection"
    )!;
    const invoke = () =>
        executeOperation(
            operation,
            { input: {}, credential: "pw", trusted: true },
            { logger: capture.logger },
            { password: "pw" }
        );

    const first = invoke();
    await firstPreparing;
    liveSettings.folderPath = privatePathB;
    assert.deepEqual(capturedPaths, [privatePathA], "the active attempt keeps its exact captured path");

    releaseFirstPrepare();
    const firstResponse = await first;
    const secondResponse = await invoke();
    assert.deepEqual(capturedPaths, [privatePathA, privatePathB], "the next attempt reads the live path");
    for (const response of [firstResponse, secondResponse]) {
        assert.equal(response.status, 500);
        assert.deepEqual(response.error && { ...response.error, requestId: undefined }, {
            type: "internal_error",
            message: "an internal server error occurred",
            retryable: false,
            requestId: undefined
        });
        assert.match(response.error?.requestId ?? "", REQUEST_ID_RE);
    }
    assert.deepEqual(emitted, [], "connection attempts do not emit backup status or path data");
    assert.equal((await runStore.list()).length, 0, "connection attempts do not create backup rows");
    assert.deepEqual(capture.childBindings, [{ component: "MessageBackup" }]);
    assert.equal(capture.entries.length, 2, "each concealed failure produces one reviewed diagnostic");
    for (const entry of capture.entries) {
        assert.equal(entry.level, "error");
        assert.match(
            entry.message,
            /^operation "message-backup-test-connection" failed; requestId=[0-9a-f-]{36}; details=omitted$/
        );
        assert.deepEqual(entry.args, []);
    }
    const publicAndRetained = JSON.stringify({ firstResponse, secondResponse, emitted, logs: capture.entries });
    for (const canary of [privatePathA, privatePathB, privateFailureCanary]) {
        assert.equal(publicAndRetained.includes(canary), false, `private path material is not reflected: ${canary}`);
    }
});

test("SMB URL selection is fresh before a run, pinned per attempt, and private at every boundary", async () => {
    const urls = {
        due: "  //SMB-URL-DUE-CANARY.invalid/Private Due Share/  ",
        scheduled: "smb://SMB-URL-SCHEDULED-CANARY.invalid/Private Scheduled Share",
        connection: "\\\\SMB-URL-CONNECTION-CANARY.invalid\\Private Connection Share",
        next: "SMB-URL-NEXT-CANARY.invalid/Private Next Share"
    } as const;
    const failureCanary = "SMB_URL_FAKE_PREPARE_FAILURE_CANARY";
    const liveSettings: MessageBackupSettings = {
        enabled: true,
        destinationType: "smb",
        folderPath: "/FAKE_SMB_URL_CAPTURE_FOLDER_MUST_NOT_BE_TOUCHED",
        smbUrl: urls.due,
        smbUsername: "fake-user",
        smbPassword: "fake-password",
        interval: "daily",
        retainSnapshots: 7
    };
    const backing = new InMemoryBackupRunStore();
    let createStarted!: () => void;
    let releaseCreate!: () => void;
    const creating = new Promise<void>(resolve => (createStarted = resolve));
    const createGate = new Promise<void>(resolve => (releaseCreate = resolve));
    let gateFirstCreate = true;
    const runStore: BackupRunStore = {
        create: async (trigger, nowMs) => {
            if (gateFirstCreate) {
                gateFirstCreate = false;
                createStarted();
                await createGate;
            }
            return backing.create(trigger, nowMs);
        },
        finish: (id, outcome, nowMs) => backing.finish(id, outcome, nowMs),
        list: limit => backing.list(limit),
        latest: () => backing.latest(),
        markInterrupted: nowMs => backing.markInterrupted(nowMs)
    };

    let scheduledPrepareStarted!: () => void;
    let releaseScheduledPrepare!: () => void;
    const scheduledPreparing = new Promise<void>(resolve => (scheduledPrepareStarted = resolve));
    const scheduledPrepareGate = new Promise<void>(resolve => (releaseScheduledPrepare = resolve));
    let connectionPrepareStarted!: () => void;
    let releaseConnectionPrepare!: () => void;
    const connectionPreparing = new Promise<void>(resolve => (connectionPrepareStarted = resolve));
    const connectionPrepareGate = new Promise<void>(resolve => (releaseConnectionPrepare = resolve));
    let terminalPublished!: () => void;
    const terminal = new Promise<void>(resolve => (terminalPublished = resolve));
    const capturedUrls: string[] = [];
    const emitted: Array<{ event: string; data: unknown }> = [];
    const capture = makeLogCapture();
    const service = new MessageBackupService({
        settings: () => ({ ...liveSettings }),
        runStore,
        chatDbPath: "/FAKE_SMB_URL_CAPTURE_CHAT_DB_MUST_NOT_BE_TOUCHED",
        attachmentRoot: "/FAKE_SMB_URL_CAPTURE_ATTACHMENTS_MUST_NOT_BE_TOUCHED",
        tmpDir: "/FAKE_SMB_URL_CAPTURE_TMP_MUST_NOT_BE_TOUCHED",
        emit: (event, data) => {
            emitted.push({ event, data });
            if (data !== null && typeof data === "object" && (data as Record<string, unknown>).state === "failed") {
                terminalPublished();
            }
        },
        logger: capture.logger,
        makeMounter: settings => {
            capturedUrls.push(settings.smbUrl);
            const attempt = capturedUrls.length;
            return {
                prepare: async () => {
                    if (attempt === 1) {
                        scheduledPrepareStarted();
                        await scheduledPrepareGate;
                    } else if (attempt === 2) {
                        connectionPrepareStarted();
                        await connectionPrepareGate;
                    }
                    // Reject before a handle exists, keeping path joining, destination probing,
                    // default mounters, stat, filesystem, network, AppleScript, and processes unreachable.
                    throw new Error(`${failureCanary}: ${settings.smbUrl}`);
                }
            };
        }
    });

    const scheduledTick = service.tick();
    await creating;
    liveSettings.smbUrl = urls.scheduled;
    releaseCreate();
    await scheduledPreparing;
    assert.equal(await scheduledTick, true, "the already-due scheduled run is admitted");
    assert.deepEqual(
        capturedUrls,
        [urls.scheduled],
        "the pipeline reads the URL after due admission and durable run creation"
    );
    liveSettings.smbUrl = urls.connection;
    assert.deepEqual(capturedUrls, [urls.scheduled], "the active fake mounter keeps its captured URL");
    releaseScheduledPrepare();
    await terminal;

    const operation = buildMessageBackupOperations({ service }).find(
        candidate => candidate.name === "message-backup-test-connection"
    )!;
    const invokeConnection = () =>
        executeOperation(
            operation,
            { input: {}, credential: "pw", trusted: true },
            { logger: capture.logger },
            { password: "pw" }
        );
    const firstConnection = invokeConnection();
    await connectionPreparing;
    liveSettings.smbUrl = urls.next;
    assert.deepEqual(
        capturedUrls,
        [urls.scheduled, urls.connection],
        "an active connection attempt keeps its captured URL"
    );
    releaseConnectionPrepare();
    const firstResponse = await firstConnection;
    const secondResponse = await invokeConnection();
    assert.deepEqual(
        capturedUrls,
        [urls.scheduled, urls.connection, urls.next],
        "the next connection attempt reads the current URL"
    );

    for (const response of [firstResponse, secondResponse]) {
        assert.equal(response.status, 500);
        assert.deepEqual(response.error && { ...response.error, requestId: undefined }, {
            type: "internal_error",
            message: "an internal server error occurred",
            retryable: false,
            requestId: undefined
        });
        assert.match(response.error?.requestId ?? "", REQUEST_ID_RE);
    }
    assert.deepEqual(
        emitted.map(({ event, data }) => ({
            event,
            state: data !== null && typeof data === "object" ? (data as Record<string, unknown>).state : undefined
        })),
        [
            { event: STATUS_EVENT, state: "running" },
            { event: STATUS_EVENT, state: "failed" }
        ]
    );
    const [run] = await backing.list();
    assert.equal(run?.status, "failed");
    assert.equal(run?.error, BACKUP_FAILURE_MESSAGE);
    assert.deepEqual(capture.childBindings, [{ component: "MessageBackup" }]);
    assert.equal(capture.entries.length, 3, "one pipeline and two operation failures are retained");
    assert.deepEqual(capture.entries[0], {
        level: "error",
        message: "message-backup: pipeline failed; trigger=scheduled; step=mount; details=omitted",
        args: []
    });
    for (const entry of capture.entries.slice(1)) {
        assert.equal(entry.level, "error");
        assert.match(
            entry.message,
            /^operation "message-backup-test-connection" failed; requestId=[0-9a-f-]{36}; details=omitted$/
        );
        assert.deepEqual(entry.args, []);
    }
    const retained = JSON.stringify({ firstResponse, secondResponse, emitted, logs: capture.entries, run });
    for (const canary of [...Object.values(urls), failureCanary]) {
        assert.equal(retained.includes(canary), false, `private SMB URL material is not retained: ${canary}`);
    }
    await service.stop();
});

test("canonical enablement waits for an explicit due tick and a captured decision is not cancelled", async () => {
    const fakeSettings = (enabled: boolean): MessageBackupSettings => ({
        enabled,
        destinationType: "folder",
        folderPath: "/FAKE_ENABLED_CAPTURE_DESTINATION_MUST_NOT_BE_TOUCHED",
        smbUrl: "smb://fake-enabled-capture.invalid/share",
        smbUsername: "fake-user",
        smbPassword: "fake-password",
        interval: "daily",
        retainSnapshots: 7
    });
    const firstLive = fakeSettings(false);
    const firstBacking = new InMemoryBackupRunStore();
    const firstCalls = { latest: 0, create: 0, mounter: 0, prepare: 0 };
    const firstRunStore: BackupRunStore = {
        create: async (trigger, nowMs) => {
            firstCalls.create += 1;
            return firstBacking.create(trigger, nowMs);
        },
        finish: (id, outcome, nowMs) => firstBacking.finish(id, outcome, nowMs),
        list: limit => firstBacking.list(limit),
        latest: async () => {
            firstCalls.latest += 1;
            return firstBacking.latest();
        },
        markInterrupted: nowMs => firstBacking.markInterrupted(nowMs)
    };
    const firstService = new MessageBackupService({
        // This mutable closure models the backend reading the latest committed canonical config.
        settings: () => ({ ...firstLive }),
        runStore: firstRunStore,
        chatDbPath: "/FAKE_ENABLED_CAPTURE_CHAT_DB_MUST_NOT_BE_TOUCHED",
        attachmentRoot: "/FAKE_ENABLED_CAPTURE_ATTACHMENTS_MUST_NOT_BE_TOUCHED",
        tmpDir: "/FAKE_ENABLED_CAPTURE_TMP_MUST_NOT_BE_TOUCHED",
        emit: () => {},
        logger: silent,
        makeMounter: () => {
            firstCalls.mounter += 1;
            return {
                prepare: async () => {
                    firstCalls.prepare += 1;
                    // Reject before returning a handle, which keeps probe, filesystem, network,
                    // mount, AppleScript, and child-process boundaries unreachable.
                    throw new Error("FAKE_ENABLED_CAPTURE_STOP_BEFORE_PREPARE_EFFECTS");
                }
            };
        }
    });

    assert.equal(await firstService.tick(), false, "canonical false rejects scheduled admission");
    assert.equal(await firstService.nextDueAt(), null, "canonical false has no due time");
    assert.deepEqual(firstCalls, { latest: 0, create: 0, mounter: 0, prepare: 0 });
    firstLive.enabled = true;
    assert.deepEqual(
        firstCalls,
        { latest: 0, create: 0, mounter: 0, prepare: 0 },
        "a committed false-to-true mutation alone performs no scheduler or destination work"
    );
    assert.equal((await firstBacking.list()).length, 0, "the mutation alone creates no run row");

    assert.equal(await firstService.tick(), true, "only the next explicit due tick admits a run");
    assert.deepEqual(firstCalls, { latest: 1, create: 1, mounter: 1, prepare: 1 });
    await firstService.stop();
    assert.equal((await firstBacking.list()).length, 1, "the fake-only admitted attempt is terminal in memory");

    const secondLive = fakeSettings(true);
    const secondBacking = new InMemoryBackupRunStore();
    const secondCalls = { latest: 0, create: 0, mounter: 0, prepare: 0 };
    const capturedEnabled: boolean[] = [];
    let latestStarted!: () => void;
    let releaseLatest!: () => void;
    const readingLatest = new Promise<void>(resolve => (latestStarted = resolve));
    const latestGate = new Promise<void>(resolve => (releaseLatest = resolve));
    const secondRunStore: BackupRunStore = {
        create: async (trigger, nowMs) => {
            secondCalls.create += 1;
            return secondBacking.create(trigger, nowMs);
        },
        finish: (id, outcome, nowMs) => secondBacking.finish(id, outcome, nowMs),
        list: limit => secondBacking.list(limit),
        latest: async () => {
            secondCalls.latest += 1;
            latestStarted();
            await latestGate;
            return undefined;
        },
        markInterrupted: nowMs => secondBacking.markInterrupted(nowMs)
    };
    const secondService = new MessageBackupService({
        settings: () => ({ ...secondLive }),
        runStore: secondRunStore,
        chatDbPath: "/FAKE_ENABLED_RACE_CHAT_DB_MUST_NOT_BE_TOUCHED",
        attachmentRoot: "/FAKE_ENABLED_RACE_ATTACHMENTS_MUST_NOT_BE_TOUCHED",
        tmpDir: "/FAKE_ENABLED_RACE_TMP_MUST_NOT_BE_TOUCHED",
        emit: () => {},
        logger: silent,
        makeMounter: captured => {
            secondCalls.mounter += 1;
            capturedEnabled.push(captured.enabled);
            return {
                prepare: async () => {
                    secondCalls.prepare += 1;
                    throw new Error("FAKE_ENABLED_RACE_STOP_BEFORE_PREPARE_EFFECTS");
                }
            };
        }
    });

    const racingTick = secondService.tick();
    await readingLatest;
    secondLive.enabled = false;
    assert.deepEqual(
        secondCalls,
        { latest: 1, create: 0, mounter: 0, prepare: 0 },
        "disabling during the captured due lookup does not itself start or cancel work"
    );
    releaseLatest();
    assert.equal(await racingTick, true, "the already-captured enabled decision remains admitted when due");
    assert.deepEqual(secondCalls, { latest: 1, create: 1, mounter: 1, prepare: 1 });
    assert.deepEqual(
        capturedEnabled,
        [false],
        "the admitted pipeline reads fresh settings but does not reinterpret enablement as cancellation"
    );
    await secondService.stop();
    assert.equal((await secondBacking.list()).length, 1);
});

test("concurrency: an active backup rejects a connection test before a second mount is prepared", async () => {
    const f = makeFixture();
    try {
        let prepareStarted!: () => void;
        let releasePrepare!: () => void;
        const preparing = new Promise<void>(resolve => (prepareStarted = resolve));
        const prepareGate = new Promise<void>(resolve => (releasePrepare = resolve));
        let prepareCalls = 0;
        const { service } = makeService(f, {
            makeMounter: settings => ({
                prepare: async () => {
                    prepareCalls += 1;
                    prepareStarted();
                    await prepareGate;
                    return new FolderMounter(settings.folderPath).prepare();
                }
            })
        });

        const accepted = await service.runNow("manual");
        await preparing;
        await assert.rejects(
            () => service.testConnection(),
            error =>
                error instanceof Error &&
                error.message === "A backup is already running" &&
                (error as Error & { status?: number }).status === 503
        );
        assert.equal(prepareCalls, 1, "the rejected probe must not prepare or reuse the active mount");

        releasePrepare();
        await accepted.completion;
    } finally {
        f.cleanup();
    }
});

test("stop drains an accepted scheduled tick and the background run it starts", async () => {
    const f = makeFixture();
    try {
        const backing = new InMemoryBackupRunStore();
        const storeCalls: string[] = [];
        let latestStarted!: () => void;
        let releaseLatest!: () => void;
        let finishStarted!: () => void;
        let releaseFinish!: () => void;
        const readingLatest = new Promise<void>(resolve => (latestStarted = resolve));
        const latestGate = new Promise<void>(resolve => (releaseLatest = resolve));
        const finishing = new Promise<void>(resolve => (finishStarted = resolve));
        const finishGate = new Promise<void>(resolve => (releaseFinish = resolve));
        const runStore: BackupRunStore = {
            create: async (trigger, nowMs) => {
                storeCalls.push("create");
                return backing.create(trigger, nowMs);
            },
            finish: async (id, outcome, nowMs) => {
                storeCalls.push("finish:started");
                finishStarted();
                await finishGate;
                await backing.finish(id, outcome, nowMs);
                storeCalls.push("finish:finished");
            },
            list: async limit => {
                storeCalls.push("list");
                return backing.list(limit);
            },
            latest: async () => {
                storeCalls.push("latest:started");
                latestStarted();
                await latestGate;
                storeCalls.push("latest:finished");
                return undefined;
            },
            markInterrupted: async nowMs => {
                storeCalls.push("mark-interrupted");
                return backing.markInterrupted(nowMs);
            }
        };
        const { service } = makeService(f, { runStore });

        const ticking = service.tick();
        await readingLatest;
        const stopping = service.stop();
        assert.equal(service.stop(), stopping, "repeated stop calls share the same drain");
        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });
        await Promise.resolve();
        assert.equal(stopSettled, false, "the blocked accepted tick keeps stop pending");

        assert.equal(await service.tick(), false, "shutdown suppresses a second scheduled tick");
        assert.deepEqual(await service.runNow("manual"), { started: false, alreadyRunning: false });
        assert.equal(await service.nextDueAt(), null);
        assert.deepEqual((await service.status()).runs, []);
        assert.deepEqual(storeCalls, ["latest:started"], "suppressed work never reaches the run store");

        releaseLatest();
        assert.equal(await ticking, true, "the already-accepted tick is allowed to finish acceptance");
        await finishing;
        await Promise.resolve();
        assert.equal(stopSettled, false, "stop also discovers and drains the tick's background run");

        releaseFinish();
        await stopping;
        storeCalls.push("stop:resolved");
        assert.deepEqual(storeCalls, [
            "latest:started",
            "latest:finished",
            "create",
            "finish:started",
            "finish:finished",
            "stop:resolved"
        ]);

        const callsAtStop = storeCalls.length;
        assert.equal(await service.tick(), false);
        assert.equal((await service.status()).running, false);
        assert.equal(await service.nextDueAt(), null);
        assert.deepEqual(await service.runNow("manual"), { started: false, alreadyRunning: false });
        await service.start();
        await assert.rejects(() => service.testConnection(), /backup service is stopping/);
        await Promise.resolve();
        assert.equal(storeCalls.length, callsAtStop, "no backup-run store call starts after stop resolves");
    } finally {
        f.cleanup();
    }
});

test("stop drains a run whose terminal persistence fails without allowing a later retry", async () => {
    const f = makeFixture();
    try {
        const backing = new InMemoryBackupRunStore();
        let finishAttempts = 0;
        let finishStarted!: () => void;
        let releaseFinish!: () => void;
        const finishing = new Promise<void>(resolve => (finishStarted = resolve));
        const finishGate = new Promise<void>(resolve => (releaseFinish = resolve));
        const runStore = overrideStore(backing, {
            finish: async () => {
                finishAttempts += 1;
                finishStarted();
                await finishGate;
                throw new Error("finish unavailable during shutdown");
            }
        });
        const { service } = makeService(f, { runStore });

        const accepted = await service.runNow("manual");
        assert.equal(accepted.started, true);
        const overlapping = await service.runNow("manual");
        assert.equal(overlapping.started, false);
        assert.equal(overlapping.alreadyRunning, true, "the existing single-run guard is preserved");
        await assert.rejects(() => service.testConnection(), /backup is already running/);
        await finishing;

        const stopping = service.stop();
        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });
        await Promise.resolve();
        assert.equal(stopSettled, false, "the blocked failed finish keeps stop pending");

        releaseFinish();
        await accepted.completion;
        await stopping;
        assert.equal(finishAttempts, 1);

        assert.equal(await service.tick(), false, "a stopped scheduler cannot retry the pending outcome");
        assert.deepEqual((await service.status()).runs, [], "stopped status does not poll or retry persistence");
        await Promise.resolve();
        assert.equal(finishAttempts, 1, "terminal persistence cannot resume after stop resolves");
    } finally {
        f.cleanup();
    }
});

test("persistence: a create failure is rejected before acceptance and releases the run guard", async () => {
    const f = makeFixture();
    try {
        const backing = new InMemoryBackupRunStore();
        let failCreate = true;
        const runStore = overrideStore(backing, {
            create: async (trigger, nowMs) => {
                if (failCreate) throw new Error("create unavailable");
                return backing.create(trigger, nowMs);
            }
        });
        const { service, events } = makeService(f, { runStore });

        await assert.rejects(() => service.runNow("manual"), /create unavailable/);
        assert.equal(
            await service.tick(),
            false,
            "a scheduled create failure is contained instead of rejecting its timer"
        );
        assert.equal((await service.status()).running, false);
        assert.equal(events.length, 0, "a run that was never accepted must not emit a running state");

        failCreate = false;
        const accepted = await service.runNow("manual");
        assert.equal(accepted.started, true, "the failed create must not leave the service locked");
        await accepted.completion;
    } finally {
        f.cleanup();
    }
});

test("persistence: a finish failure still emits and reports terminal status, then retries into the store", async () => {
    const f = makeFixture();
    try {
        const backing = new InMemoryBackupRunStore();
        let failFinish = true;
        let finishAttempts = 0;
        const runStore = overrideStore(backing, {
            finish: async (id, outcome, nowMs) => {
                finishAttempts += 1;
                if (failFinish) throw new Error("finish unavailable");
                await backing.finish(id, outcome, nowMs);
            }
        });
        const { service, events } = makeService(f, { runStore });

        const accepted = await service.runNow("manual");
        await accepted.completion;
        assert.equal(events.at(-1)?.data.state, "success", "terminal emission survives the failed finish write");
        assert.equal((await backing.list())[0]?.status, "running", "the backing row demonstrates the failed write");

        const overlaid = await service.status();
        assert.equal(overlaid.running, false);
        assert.equal(
            overlaid.runs[0]?.status,
            "success",
            "status overlays the terminal result while persistence is down"
        );
        assert.ok(finishAttempts >= 2, "status polling retries the pending finish");

        failFinish = false;
        assert.equal(await service.tick(), false, "the scheduler retries persistence without starting an early run");
        assert.equal((await backing.list())[0]?.status, "success", "the background tick persists the pending result");
        const reconciled = await service.status();
        assert.equal(reconciled.runs[0]?.status, "success");
    } finally {
        f.cleanup();
    }
});

test("persistence: a failed backup remains terminal and queryable when finish keeps throwing", async () => {
    const f = makeFixture();
    try {
        const backing = new InMemoryBackupRunStore();
        const runStore = overrideStore(backing, {
            finish: async () => {
                throw new Error("finish unavailable");
            }
        });
        const { service, events } = makeService(f, {
            runStore,
            makeMounter: () => ({
                prepare: async () => {
                    throw new Error("mount unavailable");
                }
            })
        });

        const accepted = await service.runNow("manual");
        await accepted.completion;
        assert.equal(events.at(-1)?.data.state, "failed");
        const status = await service.status();
        assert.equal(status.running, false);
        assert.equal(status.runs[0]?.status, "failed");
        assert.equal(status.runs[0]?.error, BACKUP_FAILURE_MESSAGE);
    } finally {
        f.cleanup();
    }
});

test("tick due math: disabled never runs; due after interval elapses", async () => {
    const f = makeFixture();
    try {
        let nowMs = 1_000_000;
        const disabled = makeService(f, {
            settings: { enabled: false },
            now: () => nowMs
        });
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

test("next-due cadence reads interval changes live without starting a backup", async () => {
    const f = makeFixture();
    try {
        const startedAt = 1_000_000;
        const runStore = new InMemoryBackupRunStore();
        const prior = await runStore.create("manual", startedAt);
        await runStore.finish(prior.id, { status: "success" }, startedAt + 5_000);
        const { service, settings } = makeService(f, { runStore, now: () => startedAt + 10_000 });

        assert.equal(
            await service.nextDueAt(),
            startedAt + 24 * 60 * 60 * 1000,
            "daily cadence is anchored to the latest run's start time"
        );
        settings.interval = "hourly";
        assert.equal(
            await service.nextDueAt(),
            startedAt + 60 * 60 * 1000,
            "a live canonical change applies on the next due-time read"
        );
        settings.interval = "weekly";
        assert.equal(await service.nextDueAt(), startedAt + 7 * 24 * 60 * 60 * 1000);
        assert.equal((await runStore.list()).length, 1, "due-time reads never create a run");
        assert.equal(existsSync(backupRootOf(f)), false, "no destination backup is started");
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
        await (
            await failMount.service.runNow("manual")
        ).completion;
        const [run1] = await failMount.runStore.list();
        assert.equal(run1!.status, "failed");
        assert.equal(run1!.error, BACKUP_FAILURE_MESSAGE);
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
        await (
            await failSnap.service.runNow("manual")
        ).completion;
        const [run2] = await failSnap.runStore.list();
        assert.equal(run2!.status, "failed");
        assert.equal(run2!.error, BACKUP_FAILURE_MESSAGE);
        assert.equal(cleaned, true, "unmount must run even on failure");
    } finally {
        f.cleanup();
    }
});

test("retention: keeps only the newest N snapshots", async () => {
    const f = makeFixture();
    try {
        let nowMs = 1_700_000_000_000;
        const { service } = makeService(f, {
            settings: { retainSnapshots: 2 },
            now: () => nowMs
        });
        for (let i = 0; i < 3; i++) {
            await (
                await service.runNow("manual")
            ).completion;
            nowMs += 60_000; // distinct snapshot names
        }
        const snapshots = readdirSync(path.join(f.dest, BACKUP_DIR_NAME, "snapshots")).sort();
        assert.equal(snapshots.length, 2);
        // The oldest was pruned: the two newest timestamps survive.
        assert.equal(
            snapshots[0],
            messageBackupSnapshotName(1_700_000_000_000 + 60_000, "run-2")
        );
        assert.equal(
            snapshots[1],
            messageBackupSnapshotName(1_700_000_000_000 + 120_000, "run-3")
        );
    } finally {
        f.cleanup();
    }
});

test("two runs accepted in the same second retain distinct snapshots", async () => {
    const f = makeFixture();
    try {
        const nowMs = 1_700_000_000_000;
        const { service, runStore } = makeService(f, {
            settings: { retainSnapshots: 2 },
            now: () => nowMs
        });

        await completeManualBackup(service);
        await completeManualBackup(service);

        const snapshots = readdirSync(path.join(f.dest, BACKUP_DIR_NAME, "snapshots")).sort();
        const runs = await runStore.list();
        assert.equal(snapshots.length, 2);
        assert.notEqual(snapshots[0], snapshots[1]);
        assert.deepEqual(
            runs.map(run => run.snapshotName).sort(),
            snapshots
        );
        assert.ok(snapshots.every(name => existsSync(path.join(f.dest, BACKUP_DIR_NAME, "snapshots", name))));
    } finally {
        f.cleanup();
    }
});

test("same-millisecond retention keeps the most recently accepted snapshot", async () => {
    const f = makeFixture();
    try {
        const nowMs = 1_700_000_000_000;
        const { service, runStore } = makeService(f, {
            settings: { retainSnapshots: 1 },
            now: () => nowMs
        });

        await completeManualBackup(service);
        await completeManualBackup(service);
        await completeManualBackup(service);

        const snapshots = readdirSync(path.join(f.dest, BACKUP_DIR_NAME, "snapshots"));
        const runs = await runStore.list();
        assert.deepEqual(snapshots, [messageBackupSnapshotName(nowMs + 2, "run-3")]);
        assert.equal(runs.find(run => run.id === "run-3")?.snapshotName, snapshots[0]);
    } finally {
        f.cleanup();
    }
});

test("interrupted runs are marked failed on start()", async () => {
    const f = makeFixture();
    try {
        const capture = makeLogCapture();
        const { service, runStore } = makeService(f, { logger: capture.logger });
        const orphaned = await runStore.create("scheduled", 111); // orphaned `running` row from a "crash"
        await service.start();
        await service.stop();
        const [run] = await runStore.list();
        assert.equal(run!.status, "failed");
        assert.match(run!.error!, /interrupted/);
        assertReviewedLogs(
            capture,
            [
                {
                    level: "info",
                    message: "message-backup: startup recovery complete; interruptedRuns=1"
                }
            ],
            [orphaned.id, f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("startup scrubs historical backup failures while preserving run statistics", async () => {
    const f = makeFixture();
    try {
        const runStore = new InMemoryBackupRunStore();
        const historical = await runStore.create("manual", 100);
        await runStore.finish(
            historical.id,
            {
                status: "failed",
                error: PRIVATE_LOG_CANARIES.join(" | "),
                chatsExported: 3,
                attachmentsCopied: 4,
                bytesCopied: 5,
                snapshotName: "chat-safe.db"
            },
            200
        );
        const { service } = makeService(f, { runStore, now: () => 300 });

        await service.start();
        await service.stop();

        const [run] = await runStore.list();
        assert.deepEqual(run, {
            id: historical.id,
            trigger: "manual",
            status: "failed",
            startedAt: 100,
            finishedAt: 200,
            error: BACKUP_FAILURE_MESSAGE,
            chatsExported: 3,
            attachmentsCopied: 4,
            bytesCopied: 5,
            snapshotName: "chat-safe.db"
        });
        for (const canary of PRIVATE_LOG_CANARIES) assert.equal(JSON.stringify(run).includes(canary), false);
    } finally {
        f.cleanup();
    }
});

test("status stays redacted when the historical scrub cannot persist", async () => {
    const f = makeFixture();
    try {
        const backing = new InMemoryBackupRunStore();
        const historical = await backing.create("manual", 100);
        const rawError = PRIVATE_LOG_CANARIES.join(" | ");
        await backing.finish(historical.id, { status: "failed", error: rawError }, 200);
        const scrubFailure = makePrivateError("historical scrub persistence failure");
        const runStore = overrideStore(backing, {
            finish: async () => {
                throw scrubFailure;
            }
        });
        const capture = makeLogCapture();
        const { service } = makeService(f, { runStore, logger: capture.logger, now: () => 300 });

        await service.start();
        const status = await service.status();
        await service.stop();

        assert.equal((await backing.list())[0]!.error, rawError, "the fixture proves the rewrite failed");
        assert.equal(status.runs[0]!.error, BACKUP_FAILURE_MESSAGE);
        for (const canary of PRIVATE_LOG_CANARIES) {
            assert.equal(JSON.stringify(status).includes(canary), false);
        }
        assertReviewedLogs(
            capture,
            [{ level: "error", message: "message-backup: historical error scrub failed; errno=5" }],
            [rawError, f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("logging security: startup recovery and scheduled tick omit arbitrary failure details", async () => {
    const f = makeFixture();
    try {
        const recoveryCapture = makeLogCapture();
        const recoveryError = makePrivateError("startup recovery private failure");
        const recoveryStore = overrideStore(new InMemoryBackupRunStore(), {
            markInterrupted: async () => {
                throw recoveryError;
            }
        });
        const recovery = makeService(f, {
            runStore: recoveryStore,
            logger: recoveryCapture.logger
        });
        await recovery.service.start();
        await recovery.service.stop();
        assertReviewedLogs(
            recoveryCapture,
            [
                {
                    level: "error",
                    message: "message-backup: startup recovery failed; errno=5"
                }
            ],
            [f.root, f.chatDbPath, f.attRoot, f.dest]
        );

        const tickCapture = makeLogCapture();
        const tickError = makePrivateError("scheduled tick private failure");
        const tickStore = overrideStore(new InMemoryBackupRunStore(), {
            latest: async () => {
                throw tickError;
            }
        });
        const scheduled = makeService(f, {
            runStore: tickStore,
            logger: tickCapture.logger
        });
        assert.equal(await scheduled.service.tick(), false);
        assertReviewedLogs(
            tickCapture,
            [
                {
                    level: "error",
                    message: "message-backup: scheduled tick failed; errno=5"
                }
            ],
            [f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("logging security: pipeline failures publish and persist only fixed product guidance", async () => {
    const f = makeFixture();
    try {
        const capture = makeLogCapture();
        const pipelineError = makePrivateError("normal pipeline private failure");
        const { service, runStore, events } = makeService(f, {
            logger: capture.logger,
            makeMounter: () => ({
                prepare: async () => {
                    throw pipelineError;
                }
            })
        });

        const accepted = await service.runNow("manual");
        await accepted.completion;
        const [run] = await runStore.list();
        assert.equal(run!.error, BACKUP_FAILURE_MESSAGE);
        assertPlainDataEqual(events.at(-1), {
            event: STATUS_EVENT,
            data: {
                state: "failed",
                runId: accepted.runId,
                trigger: "manual",
                error: BACKUP_FAILURE_MESSAGE
            }
        });
        const publicState = JSON.stringify({ run, event: events.at(-1), status: await service.status() });
        for (const canary of PRIVATE_LOG_CANARIES) assert.equal(publicState.includes(canary), false);
        assertReviewedLogs(
            capture,
            [
                {
                    level: "error",
                    message: "message-backup: pipeline failed; trigger=manual; step=mount; errno=5"
                }
            ],
            [accepted.runId!, f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("logging security: the outer pipeline boundary omits private error and run details", async () => {
    const f = makeFixture();
    try {
        const capture = makeLogCapture();
        const pipelineError = makePrivateError("guarded pipeline private failure");
        const outerError = makePrivateError("outer pipeline private failure", "EIO");
        let nowCalls = 0;
        const { service, runStore, events } = makeService(f, {
            logger: capture.logger,
            now: () => {
                nowCalls += 1;
                if (nowCalls === 2) throw outerError;
                return 1_700_000_000_000 + nowCalls;
            },
            makeMounter: () => ({
                prepare: async () => {
                    throw pipelineError;
                }
            })
        });

        const accepted = await service.runNow("manual");
        await accepted.completion;
        const [run] = await runStore.list();
        assert.equal(run!.error, BACKUP_FAILURE_MESSAGE);
        assertPlainDataEqual(events.at(-1), {
            event: STATUS_EVENT,
            data: {
                state: "failed",
                runId: accepted.runId,
                trigger: "manual",
                error: BACKUP_FAILURE_MESSAGE
            }
        });
        const publicState = JSON.stringify({ run, event: events.at(-1), status: await service.status() });
        for (const canary of PRIVATE_LOG_CANARIES) assert.equal(publicState.includes(canary), false);
        assertReviewedLogs(
            capture,
            [
                {
                    level: "error",
                    message: "message-backup: pipeline failed; trigger=manual; step=mount; errno=5"
                },
                {
                    level: "error",
                    message: "message-backup: outer pipeline failed; trigger=manual; code=EIO errno=5"
                }
            ],
            [accepted.runId!, f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("a run that cannot open the Messages database logs its step and the Full Disk Access reason", async () => {
    const f = makeFixture();
    try {
        rmSync(f.chatDbPath);
        const capture = makeLogCapture();
        const { service, runStore, events } = makeService(f, { logger: capture.logger });

        await completeManualBackup(service);

        const [run] = await runStore.list();
        assert.equal(run?.status, "failed");
        assert.equal(run?.error, BACKUP_FAILURE_MESSAGE);
        assert.equal(events.at(-1)?.data.error, BACKUP_FAILURE_MESSAGE);
        assertReviewedLogs(
            capture,
            [
                {
                    level: "error",
                    message:
                        "message-backup: pipeline failed; trigger=manual; step=snapshot; reason=messages-database-unreadable"
                }
            ],
            [f.root, f.chatDbPath, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("a missing backup folder logs the mount step and its safe error code", async () => {
    const f = makeFixture();
    try {
        const missingFolder = path.join(f.root, "missing-backup-folder");
        const capture = makeLogCapture();
        const { service, runStore, events } = makeService(f, {
            logger: capture.logger,
            settings: { folderPath: missingFolder }
        });

        await completeManualBackup(service);

        const [run] = await runStore.list();
        assert.equal(run?.status, "failed");
        assert.equal(run?.error, BACKUP_FAILURE_MESSAGE);
        assert.equal(events.at(-1)?.data.error, BACKUP_FAILURE_MESSAGE);
        assertReviewedLogs(
            capture,
            [{ level: "error", message: "message-backup: pipeline failed; trigger=manual; step=mount; code=ENOENT" }],
            [f.root, missingFolder]
        );
    } finally {
        f.cleanup();
    }
});

test("logging security: read connection close failures expose only safe metadata", async () => {
    const f = makeFixture();
    const capture = makeLogCapture();
    const closeError = makePrivateError("read connection close private failure");
    const originalClose = Database.prototype.close;
    let closeCalls = 0;
    Database.prototype.close = function (this: InstanceType<typeof Database>) {
        const result = originalClose.call(this);
        closeCalls += 1;
        if (closeCalls === 2) throw closeError;
        return result;
    };

    try {
        const { service, runStore, events } = makeService(f, {
            logger: capture.logger
        });
        const accepted = await service.runNow("manual");
        await accepted.completion;
        const [run] = await runStore.list();
        assert.equal(closeCalls, 2, "the injected failure targets the service's dedicated read connection");
        assert.equal(run!.status, "success", "a post-read close failure does not rewrite the completed outcome");
        assert.equal(events.at(-1)?.data.state, "success");
        assertReviewedLogs(
            capture,
            [
                {
                    level: "info",
                    message:
                        "message-backup: pipeline complete; trigger=manual; chatsExported=1; attachmentsCopied=1; bytesCopied=9"
                },
                {
                    level: "error",
                    message: "message-backup: read connection close failed; errno=5"
                }
            ],
            [accepted.runId!, run!.snapshotName!, f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        Database.prototype.close = originalClose;
        f.cleanup();
    }
});

test("logging security: terminal persistence failures and retries omit store prose and backup identifiers", async () => {
    const f = makeFixture();
    try {
        const capture = makeLogCapture();
        const backing = new InMemoryBackupRunStore();
        const storeError = makePrivateError("terminal store private failure");
        const runStore = overrideStore(backing, {
            finish: async () => {
                throw storeError;
            }
        });
        const { service, events } = makeService(f, {
            runStore,
            logger: capture.logger
        });

        const accepted = await service.runNow("manual");
        await accepted.completion;
        const status = await service.status();
        assert.equal(status.runs[0]?.status, "success", "the pending terminal outcome remains user-visible");
        assert.equal(events.at(-1)?.data.state, "success", "the terminal socket contract survives the store failure");
        assertReviewedLogs(
            capture,
            [
                {
                    level: "info",
                    message:
                        "message-backup: pipeline complete; trigger=manual; chatsExported=1; attachmentsCopied=1; bytesCopied=9"
                },
                {
                    level: "error",
                    message: "message-backup: terminal persistence failed; errno=5"
                },
                {
                    level: "debug",
                    message: "message-backup: terminal persistence retry pending; errno=5"
                }
            ],
            [accepted.runId!, status.runs[0]!.snapshotName!, f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("logging security: emit failures omit callback prose without changing attempted socket payloads", async () => {
    const f = makeFixture();
    try {
        const capture = makeLogCapture();
        const emitError = makePrivateError("status emitter private failure");
        const attempted: { event: string; data: Record<string, unknown> }[] = [];
        const { service, runStore } = makeService(f, {
            logger: capture.logger,
            now: () => 1_700_000_000_000,
            emit: (event, data) => {
                attempted.push({ event, data: data as Record<string, unknown> });
                throw emitError;
            }
        });

        const accepted = await service.runNow("manual");
        await accepted.completion;
        const [run] = await runStore.list();
        assert.ok(attempted.length >= 5, "all normal pipeline phases attempted their existing socket events");
        assert.ok(attempted.every(entry => entry.event === STATUS_EVENT));
        assertPlainDataEqual(attempted[0]?.data, {
            state: "running",
            phase: "mounting",
            runId: accepted.runId,
            trigger: "manual"
        });
        const terminal = attempted.at(-1)!.data;
        assert.equal(terminal.state, "success");
        assert.equal(terminal.runId, accepted.runId);
        assert.equal(terminal.trigger, "manual");
        assert.equal(terminal.snapshotName, run!.snapshotName);
        assert.equal(terminal.chatsExported, 1);
        assert.equal(terminal.attachmentsCopied, 1);
        assert.equal(terminal.bytesCopied, 9);

        const emitLog = {
            level: "error" as const,
            message: "message-backup: status emit failed; errno=5"
        };
        assertReviewedLogs(
            capture,
            [
                ...Array.from({ length: attempted.length - 1 }, () => emitLog),
                {
                    level: "info",
                    message:
                        "message-backup: pipeline complete; trigger=manual; chatsExported=1; attachmentsCopied=1; bytesCopied=9"
                },
                emitLog
            ],
            [accepted.runId!, run!.snapshotName!, f.root, f.chatDbPath, f.attRoot, f.dest]
        );
    } finally {
        f.cleanup();
    }
});

test("operations spread the shared Message Backup contracts and reject junk before service effects", async () => {
    const effects = { run: 0, status: 0, test: 0 };
    const service = {
        async runNow() {
            effects.run += 1;
            return MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE;
        },
        async status() {
            effects.status += 1;
            return MESSAGE_BACKUP_STATUS_FIXTURE;
        },
        async testConnection() {
            effects.test += 1;
            return MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE;
        }
    } as unknown as MessageBackupService;
    const operations = buildMessageBackupOperations({ service });
    const cases = [
        {
            operation: operations.find(candidate => candidate.name === "message-backup-run-now")!,
            shared: AdminDashboardOperations.runMessageBackupNow,
            effect: "run" as const,
            output: MESSAGE_BACKUP_RUN_NOW_STARTED_FIXTURE
        },
        {
            operation: operations.find(candidate => candidate.name === "message-backup-status")!,
            shared: AdminDashboardOperations.getMessageBackupStatus,
            effect: "status" as const,
            output: MESSAGE_BACKUP_STATUS_FIXTURE
        },
        {
            operation: operations.find(candidate => candidate.name === "message-backup-test-connection")!,
            shared: AdminDashboardOperations.testMessageBackupConnection,
            effect: "test" as const,
            output: MESSAGE_BACKUP_TEST_CONNECTION_SUCCESS_FIXTURE
        }
    ];
    assert.equal(operations.length, 3);
    for (const { operation, shared, output } of cases) {
        assert.deepEqual(
            { name: operation.name, method: operation.method, path: operation.path },
            { name: shared.name, method: shared.method, path: shared.path }
        );
        assert.equal(operation.input, shared.inputSchema);
        assert.equal(operation.outputSchema, shared.outputSchema);
        assert.deepEqual(operation.examples?.[0]?.output, output);
        assert.equal(operation.auth, true);
        assert.equal(operation.adminOnly, true);
    }

    const ctx = { logger: silent };
    const auth = { password: "pw" };
    for (const { operation } of cases) {
        const denied = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
        assert.equal(denied.status, 403);
    }
    assert.deepEqual(effects, { run: 0, status: 0, test: 0 });

    for (const { operation } of cases) {
        const invalid = await executeOperation(
            operation,
            { input: { privateCanary: "PRIVATE_MESSAGE_BACKUP_INPUT" }, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(invalid.status, 400);
        assert.equal(JSON.stringify(invalid).includes("PRIVATE_MESSAGE_BACKUP_INPUT"), false);
    }
    assert.deepEqual(effects, { run: 0, status: 0, test: 0 });

    for (const { operation, effect, output } of cases) {
        const result = await executeOperation(operation, { input: {}, credential: "pw", trusted: true }, ctx, auth);
        assert.equal(result.status, 200);
        assert.deepEqual(result.data, output);
        assert.equal(effects[effect], 1);
    }
});

test("operations: run-now + status round-trip; adminOnly rejects non-trusted callers", async () => {
    const f = makeFixture();
    try {
        const { service } = makeService(f);
        const ops = buildMessageBackupOperations({ service });
        const by = (name: string) => ops.find(o => o.name === name)!;
        assert.ok(
            ops.every(op => op.outputSchema),
            "every message-backup result is runtime validated"
        );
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
        const data = status.data as {
            running: boolean;
            runs: { status: string }[];
            nextDueAt: number;
        };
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

test("REST controls conceal unexpected service failures behind correlated internal errors", async () => {
    const f = makeFixture();
    const baseStore = new InMemoryBackupRunStore();
    const runStore = overrideStore(baseStore, {
        create: async () => {
            throw new Error("start persistence unavailable");
        }
    });
    const { service } = makeService(f, {
        runStore,
        makeMounter: () => ({
            prepare: async () => {
                throw new Error("backup mount unavailable");
            }
        })
    });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(buildMessageBackupOperations({ service })), {
        logger: silent,
        auth: { password: "pw", localToken: "local-token" },
        allowLocalAdmin: true
    });

    try {
        const run = await app.inject({
            method: "POST",
            url: "/api/v1/message-backup/run",
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(run.statusCode, 500);
        const runError = run.json().error;
        assert.deepEqual(
            {
                type: runError.type,
                message: runError.message,
                retryable: runError.retryable
            },
            {
                type: "internal_error",
                message: "an internal server error occurred",
                retryable: false
            }
        );
        assert.match(runError.requestId, REQUEST_ID_RE);
        assert.equal(JSON.stringify(runError).includes("start persistence unavailable"), false);
        assert.equal((await service.status()).running, false, "a rejected start releases the service guard");

        const probe = await app.inject({
            method: "POST",
            url: "/api/v1/message-backup/test-connection",
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(probe.statusCode, 500);
        const probeError = probe.json().error;
        assert.deepEqual(
            {
                type: probeError.type,
                message: probeError.message,
                retryable: probeError.retryable
            },
            {
                type: "internal_error",
                message: "an internal server error occurred",
                retryable: false
            }
        );
        assert.match(probeError.requestId, REQUEST_ID_RE);
        assert.equal(JSON.stringify(probeError).includes("backup mount unavailable"), false);
        assert.equal((await service.status()).testing, false, "a failed probe releases the service guard");
    } finally {
        await app.close();
        f.cleanup();
    }
});

test("REST connection test returns the declared safe error for an unconfigured destination", async () => {
    const f = makeFixture();
    const { service, settings } = makeService(f, { settings: { folderPath: "" } });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(buildMessageBackupOperations({ service })), {
        logger: silent,
        auth: { password: "pw", localToken: "local-token" },
        allowLocalAdmin: true
    });

    try {
        const probe = await app.inject({
            method: "POST",
            url: "/api/v1/message-backup/test-connection",
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(probe.statusCode, 400);
        assert.deepEqual(probe.json().error, {
            type: "message_backup_destination_not_configured",
            retryable: false,
            message: "No backup folder is configured."
        });

        settings.destinationType = "smb";
        const smbProbe = await app.inject({
            method: "POST",
            url: "/api/v1/message-backup/test-connection",
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(smbProbe.statusCode, 400);
        assert.deepEqual(smbProbe.json().error, {
            type: "message_backup_destination_not_configured",
            retryable: false,
            message: "No SMB share address is configured."
        });
        assert.equal((await service.status()).testing, false, "a rejected probe releases the service guard");
    } finally {
        await app.close();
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
        await assert.rejects(
            () => service.testConnection(),
            error => error instanceof Error && error.message === CONNECTION_PROBE_SAVE_ERROR
        );
        assert.equal(cleaned, true, "cleanup must run even when the write-probe fails");
    } finally {
        f.cleanup();
    }
});

test("testConnection leaves planted predictable probe links and FIFOs inert", async t => {
    for (const kind of ["symlink", "hardlink", "fifo"] as const) {
        await t.test(kind, async () => {
            const f = makeFixture();
            const backupRoot = backupRootOf(f);
            const legacyProbe = path.join(backupRoot, LEGACY_CONNECTION_PROBE_NAME);
            const outside = path.join(f.root, `connection-probe-${kind}-outside`);
            const canary = `PRIVATE_CONNECTION_PROBE_${kind.toUpperCase()}_CANARY`;
            let fifoReader: Awaited<ReturnType<typeof fsp.open>> | undefined;
            try {
                mkdirSync(backupRoot, { recursive: true });
                writeFileSync(outside, canary, { mode: 0o600 });
                if (kind === "symlink") {
                    symlinkSync(outside, legacyProbe);
                } else if (kind === "hardlink") {
                    linkSync(outside, legacyProbe);
                } else {
                    const made = spawnSync("mkfifo", [legacyProbe]);
                    assert.equal(made.status, 0, made.stderr.toString());
                    fifoReader = await fsp.open(legacyProbe, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
                }
                const { service } = makeService(f);

                assert.deepEqual(await service.testConnection(), { ok: true, root: f.dest });

                assert.equal(readFileSync(outside, "utf8"), canary);
                if (kind === "symlink") assert.equal(lstatSync(legacyProbe).isSymbolicLink(), true);
                if (kind === "hardlink") assert.equal(lstatSync(legacyProbe).nlink, 2);
                if (kind === "fifo") assert.equal(lstatSync(legacyProbe).isFIFO(), true);
                assert.deepEqual(randomConnectionProbes(f), []);
            } finally {
                if (fifoReader) await fifoReader.close();
                f.cleanup();
            }
        });
    }
});

test("testConnection uses one random private descriptor, completes short writes, syncs, and removes it", async () => {
    const f = makeFixture();
    const backupRoot = backupRootOf(f);
    const originalOpen = fsp.open;
    const originalUnlink = fsp.unlink;
    const mutableFsp = fsp as { open: typeof fsp.open; unlink: typeof fsp.unlink };
    const openedProbePaths: string[] = [];
    let probeFlags = 0;
    let probeMode: unknown;
    let probeWriteCalls = 0;
    let probeSyncCalls = 0;
    let probeCloseCalls = 0;
    let rootSyncCalls = 0;
    let rootCloseCalls = 0;
    let unlinkCalls = 0;
    try {
        mkdirSync(backupRoot, { recursive: true });
        const canonicalRoot = fs.realpathSync(backupRoot);
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
            if (isRandomConnectionProbe(openedPath)) {
                openedProbePaths.push(openedPath);
                probeFlags = Number(args[1]);
                probeMode = args[2];
                const originalWrite = handle.write.bind(handle);
                const originalSync = handle.sync.bind(handle);
                const originalClose = handle.close.bind(handle);
                Object.defineProperties(handle, {
                    write: {
                        configurable: true,
                        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                            probeWriteCalls += 1;
                            const bounded = probeWriteCalls === 1 ? Math.max(1, Math.floor(length / 2)) : length;
                            return originalWrite(buffer, offset, bounded, position);
                        }
                    },
                    sync: {
                        configurable: true,
                        value: async () => {
                            probeSyncCalls += 1;
                            await originalSync();
                        }
                    },
                    close: {
                        configurable: true,
                        value: async () => {
                            probeCloseCalls += 1;
                            await originalClose();
                        }
                    }
                });
            } else if (openedPath === canonicalRoot) {
                const originalSync = handle.sync.bind(handle);
                const originalClose = handle.close.bind(handle);
                Object.defineProperties(handle, {
                    sync: {
                        configurable: true,
                        value: async () => {
                            rootSyncCalls += 1;
                            await originalSync();
                        }
                    },
                    close: {
                        configurable: true,
                        value: async () => {
                            rootCloseCalls += 1;
                            await originalClose();
                        }
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;
        mutableFsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
            if (isRandomConnectionProbe(String(args[0]))) unlinkCalls += 1;
            return Reflect.apply(originalUnlink, fsp, args);
        }) as typeof fsp.unlink;
        const { service } = makeService(f);

        assert.deepEqual(await service.testConnection(), { ok: true, root: f.dest });

        assert.equal(openedProbePaths.length, 1);
        assert.equal(path.dirname(openedProbePaths[0]!), canonicalRoot);
        assert.equal((probeFlags & fs.constants.O_WRONLY) !== 0, true);
        assert.equal((probeFlags & fs.constants.O_CREAT) !== 0, true);
        assert.equal((probeFlags & fs.constants.O_EXCL) !== 0, true);
        assert.equal((probeFlags & fs.constants.O_NONBLOCK) !== 0, true);
        const expectedNoFollow = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;
        assert.equal((probeFlags & expectedNoFollow) !== 0, true);
        assert.equal(probeMode, 0o600);
        assert.ok(probeWriteCalls >= 2);
        assert.equal(probeSyncCalls, 1);
        assert.equal(probeCloseCalls, 1);
        assert.equal(unlinkCalls, 1);
        assert.equal(rootSyncCalls, 1);
        assert.equal(rootCloseCalls, 1);
        assert.deepEqual(randomConnectionProbes(f), []);
    } finally {
        mutableFsp.open = originalOpen;
        mutableFsp.unlink = originalUnlink;
        f.cleanup();
    }
});

test("testConnection staging failures are fixed, clean the exact random probe, and release the mount", async t => {
    for (const kind of ["zero-write", "file-sync", "file-close"] as const) {
        await t.test(kind, async () => {
            const f = makeFixture();
            const backupRoot = backupRootOf(f);
            const privateCanary = `PRIVATE_CONNECTION_PROBE_${kind.toUpperCase()}_CANARY`;
            const originalOpen = fsp.open;
            const mutableFsp = fsp as { open: typeof fsp.open };
            let probeCloseCalls = 0;
            let cleanupCalls = 0;
            try {
                mkdirSync(backupRoot, { recursive: true });
                mutableFsp.open = (async (...args: unknown[]) => {
                    const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<
                        ReturnType<typeof fsp.open>
                    >;
                    if (isRandomConnectionProbe(args[0])) {
                        const originalClose = handle.close.bind(handle);
                        Object.defineProperties(handle, {
                            ...(kind === "zero-write"
                                ? {
                                      write: {
                                          configurable: true,
                                          value: async (buffer: Uint8Array) => ({ bytesWritten: 0, buffer })
                                      }
                                  }
                                : kind === "file-sync"
                                  ? {
                                        sync: {
                                            configurable: true,
                                            value: async () => {
                                                throw new Error(privateCanary);
                                            }
                                        }
                                    }
                                  : {}),
                            close: {
                                configurable: true,
                                value: async () => {
                                    probeCloseCalls += 1;
                                    await originalClose();
                                    if (kind === "file-close") throw new Error(privateCanary);
                                }
                            }
                        });
                    }
                    return handle;
                }) as typeof fsp.open;
                const { service } = makeService(f, {
                    makeMounter: () => ({
                        prepare: async () => ({
                            root: f.dest,
                            cleanup: async () => {
                                cleanupCalls += 1;
                            }
                        })
                    })
                });

                await assert.rejects(
                    () => service.testConnection(),
                    error =>
                        error instanceof Error &&
                        error.message === CONNECTION_PROBE_SAVE_ERROR &&
                        !error.message.includes(privateCanary)
                );

                assert.equal(probeCloseCalls, 1);
                assert.equal(cleanupCalls, 1);
                assert.equal((await service.status()).testing, false);
                assert.deepEqual(randomConnectionProbes(f), []);
            } finally {
                mutableFsp.open = originalOpen;
                f.cleanup();
            }
        });
    }
});

test("testConnection rejects a same-size random-probe path swap without deleting either inode", async () => {
    const f = makeFixture();
    const backupRoot = backupRootOf(f);
    const privateCanary = "PRIVATE_PROBE_SWAP_CANARY";
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    let probePath = "";
    let heldPath = "";
    let swapped = false;
    let probeCloseCalls = 0;
    try {
        mkdirSync(backupRoot, { recursive: true });
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            if (isRandomConnectionProbe(args[0])) {
                probePath = String(args[0]);
                heldPath = `${probePath}.held`;
                const originalSync = handle.sync.bind(handle);
                const originalClose = handle.close.bind(handle);
                Object.defineProperties(handle, {
                    sync: {
                        configurable: true,
                        value: async () => {
                            await originalSync();
                            if (swapped) return;
                            swapped = true;
                            fs.renameSync(probePath, heldPath);
                            const size = lstatSync(heldPath).size;
                            const decoy = Buffer.alloc(size, 0x70);
                            decoy.write(privateCanary, 0, "utf8");
                            writeFileSync(probePath, decoy, { mode: 0o640 });
                        }
                    },
                    close: {
                        configurable: true,
                        value: async () => {
                            probeCloseCalls += 1;
                            await originalClose();
                        }
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;
        const { service } = makeService(f);

        await assert.rejects(
            () => service.testConnection(),
            error =>
                error instanceof Error &&
                error.message === CONNECTION_PROBE_SAVE_ERROR &&
                !error.message.includes(privateCanary)
        );

        assert.equal(swapped, true);
        assert.equal(probeCloseCalls, 1);
        assert.equal(readFileSync(probePath).subarray(0, privateCanary.length).toString(), privateCanary);
        assert.equal(lstatSync(probePath).mode & 0o777, 0o640);
        assert.equal(lstatSync(heldPath).isFile(), true);
    } finally {
        mutableFsp.open = originalOpen;
        f.cleanup();
    }
});

test("testConnection reports deletion outcome unknown after unlink acknowledgement or directory sync failure", async t => {
    for (const kind of ["unlink-committed", "directory-sync"] as const) {
        await t.test(kind, async () => {
            const f = makeFixture();
            const backupRoot = backupRootOf(f);
            const privateCanary = `PRIVATE_CONNECTION_PROBE_${kind.toUpperCase()}_CANARY`;
            const originalOpen = fsp.open;
            const originalUnlink = fsp.unlink;
            const mutableFsp = fsp as { open: typeof fsp.open; unlink: typeof fsp.unlink };
            let unlinkCalls = 0;
            let cleanupCalls = 0;
            try {
                mkdirSync(backupRoot, { recursive: true });
                const canonicalRoot = fs.realpathSync(backupRoot);
                if (kind === "unlink-committed") {
                    mutableFsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
                        if (!isRandomConnectionProbe(String(args[0]))) {
                            return Reflect.apply(originalUnlink, fsp, args);
                        }
                        unlinkCalls += 1;
                        await Reflect.apply(originalUnlink, fsp, args);
                        throw new Error(privateCanary);
                    }) as typeof fsp.unlink;
                } else {
                    mutableFsp.open = (async (...args: unknown[]) => {
                        const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<
                            ReturnType<typeof fsp.open>
                        >;
                        const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
                        if (openedPath === canonicalRoot) {
                            Object.defineProperty(handle, "sync", {
                                configurable: true,
                                value: async () => {
                                    throw new Error(privateCanary);
                                }
                            });
                        }
                        return handle;
                    }) as typeof fsp.open;
                }
                const { service } = makeService(f, {
                    makeMounter: () => ({
                        prepare: async () => ({
                            root: f.dest,
                            cleanup: async () => {
                                cleanupCalls += 1;
                            }
                        })
                    })
                });

                await assert.rejects(
                    () => service.testConnection(),
                    error =>
                        error instanceof Error &&
                        error.message === CONNECTION_PROBE_OUTCOME_UNKNOWN_ERROR &&
                        !error.message.includes(privateCanary)
                );

                if (kind === "unlink-committed") assert.equal(unlinkCalls, 1);
                assert.equal(cleanupCalls, 1);
                assert.equal((await service.status()).testing, false);
                assert.deepEqual(randomConnectionProbes(f), []);
            } finally {
                mutableFsp.open = originalOpen;
                mutableFsp.unlink = originalUnlink;
                f.cleanup();
            }
        });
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
