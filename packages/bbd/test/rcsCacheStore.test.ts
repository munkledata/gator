// These tests pin the short tmp id shape (`tmp_` and 12 digits), which stays supported; the UUID
// shape that new sends mint by default since 2.0.51 has its own tests ("uuid tmp id" below).
process.env.BBD_RCS_SHORT_TMP_ID = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { getTableColumns, getTableName } from "drizzle-orm";
import { mintRcsOwnTmpId, rcsTmpIdShape } from "../src/rcs/rcsAttemptCorrelation";
import { RcsCacheStore, reportSkippedClearTables, type RcsSweepResult } from "../src/rcs/RcsCacheStore";
import {
    createRcsAttemptCorrelation,
    isRcsShortTmpId,
    rcsContentKey,
    type RcsSendContent
} from "../src/rcs/rcsAttemptCorrelation";
import {
    rcsAttachmentsTable,
    rcsConversationsTable,
    rcsCursorTable,
    rcsMessagesTable,
    rcsReactionsTable,
    rcsSyncStateTable
} from "../src/rcs/rcsTables";
import type { RcsSidecarAttachment, RcsSidecarConversation, RcsSidecarMessage } from "../src/rcs/rcsTypes";
import { mapRcsMessageToMessageV1 } from "../src/rcs/rcsMapping";

interface NativeDatabasePrototype {
    prepare: Database.Database["prepare"];
    pragma: Database.Database["pragma"];
    transaction: Database.Database["transaction"];
    close: Database.Database["close"];
}

const WAL_SETUP_MAX_ATTEMPTS = 20;
const WAL_SETUP_BUSY_TIMEOUT_MS = 100;
const WAL_SETUP_RETRY_DELAY_MS = 10;

const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const REPLACEMENT_PROVIDER_EPOCH = `gpe1_${"B".repeat(42)}A`;

const RCS_CACHE_STORE_WORKER_SOURCE = [
    `import { RcsCacheStore } from ${JSON.stringify(new URL("../src/rcs/RcsCacheStore.ts", import.meta.url).href)};`,
    "process.stdout.write('ready\\n');",
    "await new Promise(resolve => process.stdin.once('data', resolve));",
    "const store = new RcsCacheStore(process.argv[1], { now: () => 42_000 });",
    "store.start();",
    "const retention = store.runRetention();",
    "if (retention.failed) throw new Error('RCS retention failed during concurrent startup');",
    "process.stdout.write('started\\n');",
    "await new Promise(resolve => process.stdin.once('data', resolve));",
    "store.close();"
].join("\n");

interface PreparedRcsCacheStoreChild {
    ready: Promise<void>;
    start(): Promise<void>;
    close(): Promise<void>;
    terminate(): Promise<void>;
}

const SQLITE_WRITE_PROBE_SOURCE = [
    'import Database from "better-sqlite3";',
    "const database = new Database(process.argv[1], { timeout: 0 });",
    "try {",
    "  database.exec('BEGIN IMMEDIATE');",
    "  database.exec('ROLLBACK');",
    "  process.stdout.write('acquired');",
    "} catch (error) {",
    "  if (error instanceof Database.SqliteError && error.code.startsWith('SQLITE_BUSY')) {",
    "    process.stdout.write('locked');",
    "  } else {",
    "    process.stderr.write(error instanceof Error ? error.name + ': ' + error.message : 'unknown error');",
    "    process.exitCode = 2;",
    "  }",
    "} finally {",
    "  database.close();",
    "}"
].join("\n");

function nativeDatabasePrototype(): NativeDatabasePrototype {
    const probe = new Database(":memory:");
    try {
        return Object.getPrototypeOf(probe) as NativeDatabasePrototype;
    } finally {
        probe.close();
    }
}

function canonicalDatabasePath(dbPath: string): string {
    return path.join(fs.realpathSync(path.dirname(dbPath)), path.basename(dbPath));
}

type TransactionMode = "default" | "deferred" | "immediate" | "exclusive";
type UntypedTransaction = ((...args: unknown[]) => unknown) & Record<TransactionMode, (...args: unknown[]) => unknown>;

function wrapTransaction(
    transaction: (...args: unknown[]) => unknown,
    observe: (mode: TransactionMode, invoke: () => unknown) => unknown
): UntypedTransaction {
    const invoke = (mode: TransactionMode, args: unknown[]): unknown => {
        const target =
            mode === "default" ? transaction : (Reflect.get(transaction, mode) as (...args: unknown[]) => unknown);
        return observe(mode, () => Reflect.apply(target, transaction, args));
    };
    return Object.assign((...args: unknown[]) => invoke("default", args), {
        default: (...args: unknown[]) => invoke("default", args),
        deferred: (...args: unknown[]) => invoke("deferred", args),
        immediate: (...args: unknown[]) => invoke("immediate", args),
        exclusive: (...args: unknown[]) => invoke("exclusive", args)
    });
}

function mode(filePath: string): number {
    return fs.statSync(filePath).mode & 0o777;
}

function probeExternalWriteLock(dbPath: string): "acquired" | "locked" {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", SQLITE_WRITE_PROBE_SOURCE, dbPath], {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 5_000
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^(acquired|locked)$/);
    return result.stdout as "acquired" | "locked";
}

function prepareRcsCacheStoreChild(dbPath: string): PreparedRcsCacheStoreChild {
    const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", RCS_CACHE_STORE_WORKER_SOURCE, dbPath],
        { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] }
    );
    let stderr = "";
    let stdout = "";
    let startRequested = false;
    let closeRequested = false;
    let readySettled = false;
    let startedSettled = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let resolveStarted!: () => void;
    let rejectStarted!: (error: Error) => void;
    let resolveCompletion!: () => void;
    let rejectCompletion!: (error: Error) => void;
    let actionTimer: NodeJS.Timeout | undefined;
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    const started = new Promise<void>((resolve, reject) => {
        resolveStarted = resolve;
        rejectStarted = reject;
    });
    const completion = new Promise<void>((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
    });
    void started.catch(() => undefined);
    void completion.catch(() => undefined);

    const startupTimer = setTimeout(() => {
        child.kill("SIGKILL");
        if (!readySettled) {
            readySettled = true;
            rejectReady(new Error("concurrent RCS cache worker did not become ready"));
        }
    }, 10_000);

    child.stdout.on("data", chunk => {
        if (stdout.length < 128) stdout += String(chunk).slice(0, 128 - stdout.length);
        if (!readySettled && stdout.includes("ready\n")) {
            readySettled = true;
            clearTimeout(startupTimer);
            resolveReady();
        }
        if (!startedSettled && stdout.includes("started\n")) {
            startedSettled = true;
            if (actionTimer) clearTimeout(actionTimer);
            resolveStarted();
        }
    });
    child.stderr.on("data", chunk => {
        if (stderr.length < 4_096) stderr += String(chunk).slice(0, 4_096 - stderr.length);
    });
    child.once("error", error => {
        clearTimeout(startupTimer);
        if (actionTimer) clearTimeout(actionTimer);
        if (!readySettled) {
            readySettled = true;
            rejectReady(error);
        }
        if (!startedSettled) {
            startedSettled = true;
            rejectStarted(error);
        }
        rejectCompletion(error);
    });
    child.once("exit", (code, signal) => {
        clearTimeout(startupTimer);
        if (actionTimer) clearTimeout(actionTimer);
        const failure = new Error(
            `concurrent RCS cache worker exited code=${String(code)} signal=${String(signal)}: ${stderr}`
        );
        if (!readySettled) {
            readySettled = true;
            rejectReady(failure);
        }
        if (!startedSettled) {
            startedSettled = true;
            rejectStarted(failure);
        }
        if (code === 0) resolveCompletion();
        else rejectCompletion(failure);
    });

    return {
        ready,
        start: () => {
            if (!startRequested) {
                startRequested = true;
                actionTimer = setTimeout(() => {
                    child.kill("SIGKILL");
                    rejectStarted(new Error("concurrent RCS cache worker startup timed out"));
                }, 10_000);
                child.stdin.write("go\n");
            }
            return started;
        },
        close: () => {
            if (!closeRequested) {
                closeRequested = true;
                actionTimer = setTimeout(() => {
                    child.kill("SIGKILL");
                    rejectCompletion(new Error("concurrent RCS cache worker close timed out"));
                }, 10_000);
                child.stdin.end("close\n");
            }
            return completion;
        },
        terminate: async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await closed;
        }
    };
}

function withStore(fn: (store: RcsCacheStore) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-"));
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(path.join(dir, "rcs.db"));
        fn(store);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** Like {@link withStore}, but also hands the callback the raw db path so a test can reach past
 * the store's typed API and corrupt a column directly (to exercise defensive read-path branches). */
function withStorePath(fn: (store: RcsCacheStore, dbPath: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-"));
    const dbPath = path.join(dir, "rcs.db");
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath);
        fn(store, dbPath);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// A rollback runs Gator 2.0.27 (tag production/2026-10-20-2.0.27) on the rcs.db this build wrote. The
// next three helpers copy or check what that build reads and writes, so these checks stay fixed
// whatever this build's own code does.

/** A frozen copy of the rule a 'seq' row must pass in Gator 2.0.27: RcsCacheStore.ts:338-346 at its tag. */
function isOlderBuildSeqText(value: unknown): boolean {
    if (typeof value !== "string" || value.length === 0) return false;
    if (value === "0") return true;
    const firstCharacter = value.charAt(0);
    if (firstCharacter < "1" || firstCharacter > "9" || /[^0-9]/.test(value)) return false;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && String(parsed) === value;
}

/**
 * Number one message the way Gator 2.0.27 does, on a connection of its own: a frozen copy of the
 * journal write in Gator 2.0.27, RcsCacheStore.ts:1647-1694 at its tag. It stands for a row an older
 * build wrote, and returns the number it gave the message.
 */
function journalLikeOlderBuild(dbPath: string, msgId: string): number {
    const raw = new Database(dbPath);
    try {
        return raw.transaction((): number => {
            const seqText = raw.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").pluck().get();
            // Gator 2.0.27 throws here, which fails the journal write and any sweep that stores a message.
            assert.ok(isOlderBuildSeqText(seqText), "Gator 2.0.27 can read the 'seq' row");
            const journalHead = raw
                .prepare(
                    `SELECT MAX(seq) FROM rcs_ingest_log
                     WHERE typeof(seq) = 'integer' AND seq >= 1 AND seq <= ?`
                )
                .pluck()
                .get(Number.MAX_SAFE_INTEGER);
            const next = Math.max(Number(seqText), typeof journalHead === "number" ? journalHead : 0) + 1;
            raw.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('seq', ?)").run(String(next));
            raw.prepare(
                `INSERT INTO rcs_ingest_log (msg_id, seq) VALUES (?, ?)
                 ON CONFLICT(msg_id) DO UPDATE SET seq = excluded.seq`
            ).run(msgId, next);
            return next;
        })();
    } finally {
        raw.close();
    }
}

/**
 * Everything Gator 2.0.27 needs to open rcs.db without changing it and to number its next message
 * (rcsCacheSchema.ts:229-236, 271-320 and 394-474, and RcsCacheStore.ts:338-346 and 1647-1694, at its
 * tag). Without the 'seeded' marker it would run its one-time watermark seed again, and without a
 * valid 'seq' row every journal write fails.
 */
function assertOlderBuildsCanOpen(dbPath: string): void {
    const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        const meta = (k: string): unknown => raw.prepare("SELECT v FROM rcs_meta WHERE k = ?").pluck().get(k);
        assert.ok(isOlderBuildSeqText(meta("seq")), "'seq' is a whole number stored as text");
        for (const k of ["generation", "seeded"]) {
            const value = meta(k);
            assert.ok(typeof value === "string" && value.length > 0, `'${k}' is non-empty text`);
        }
        assert.equal(meta("legacy_walks_reset"), "1");
        assert.deepEqual(raw.pragma("table_info(rcs_ingest_log)"), [
            { cid: 0, name: "msg_id", type: "TEXT", notnull: 0, dflt_value: null, pk: 1 },
            { cid: 1, name: "seq", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 }
        ]);
        const indexes = raw.pragma("index_list(rcs_ingest_log)") as Array<Record<string, unknown>>;
        assert.deepEqual(
            indexes
                .filter(index => index.name === "idx_rcs_ingest_seq")
                .map(({ unique, origin, partial }) => ({ unique, origin, partial })),
            [{ unique: 1, origin: "c", partial: 0 }]
        );
        const columns = raw.pragma("index_info(idx_rcs_ingest_seq)") as Array<Record<string, unknown>>;
        assert.deepEqual(
            columns.map(column => column.name),
            ["seq"]
        );
    } finally {
        raw.close();
    }
}

/**
 * What later rollback targets need from the tables they added: Gator 2.0.31 creates the
 * created_at_ms index of rcs_outbound_tmp_ids at startup and writes its five columns, and the
 * attachment-by-part build writes the five columns of rcs_attachment_parts. A later build that
 * renamed or dropped one of them would leave that build unable to open rcs.db or keep its rows. Their
 * own statements run here, in a transaction that is then undone.
 */
function assertRollbackTargetsCanUseTheirTables(dbPath: string): void {
    const raw = new Database(dbPath, { fileMustExist: true });
    try {
        raw.exec("BEGIN");
        try {
            raw.exec(
                "CREATE INDEX IF NOT EXISTS idx_rcs_outbound_tmp_ids_created ON rcs_outbound_tmp_ids (created_at_ms)"
            );
            raw.prepare(
                `INSERT OR IGNORE INTO rcs_outbound_tmp_ids
                     (tmp_id, provider_epoch, conv_id, correlation, created_at_ms)
                 VALUES (?, ?, ?, ?, ?)`
            ).run("tmp_000000000001", PROVIDER_EPOCH, "conv-pin", "correlation-pin", 1);
            raw.prepare(
                `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (message_id, media_id) DO UPDATE SET
                     part_id = excluded.part_id,
                     provider_epoch = excluded.provider_epoch,
                     first_seen = excluded.first_seen
                 WHERE provider_epoch IS NOT excluded.provider_epoch`
            ).run("message-pin", "media-pin", "part-pin", PROVIDER_EPOCH, 1);
        } finally {
            raw.exec("ROLLBACK");
        }
    } finally {
        raw.close();
    }
}

/** The journal rows and the 'seq' and 'generation' rows, read straight from the file. */
function readJournalState(dbPath: string): { rows: unknown[]; seq: unknown; generation: unknown } {
    const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        return {
            rows: raw.prepare("SELECT msg_id AS msgId, seq FROM rcs_ingest_log ORDER BY seq").all(),
            seq: raw.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").pluck().get(),
            generation: raw.prepare("SELECT v FROM rcs_meta WHERE k = 'generation'").pluck().get()
        };
    } finally {
        raw.close();
    }
}

test("RCS cache close is idempotent and rejects later database work", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-close-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    try {
        store.start();
        store.upsertMessage(msg());
        store.stop();
        store.stop();
        assert.throws(() => store.countMessages("conv1"), /not open|closed/i);
        assert.throws(() => store.start(), /closed/i);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const msg = (over: Partial<RcsSidecarMessage> = {}): RcsSidecarMessage => ({
    messageID: "m1",
    conversationID: "conv1",
    sender: "+1555",
    senderIsMe: true,
    text: "hi",
    timestampMs: 1000,
    type: "RCS",
    status: "sending",
    statusRaw: "OUTGOING_SENDING",
    isOld: false,
    attachments: [],
    ...over
});

test("RCS SQLite storage migrates to owner-only modes and creates private WAL/SHM companions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-security-"));
    const dbPath = path.join(dir, "rcs.db");
    let store: RcsCacheStore | undefined;
    try {
        fs.chmodSync(dir, 0o755);
        const legacy = new Database(dbPath);
        legacy.exec("CREATE TABLE legacy_canary (value TEXT)");
        legacy.close();
        fs.chmodSync(dbPath, 0o644);

        store = new RcsCacheStore(dbPath);
        store.upsertMessage(msg());

        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
        for (const name of ["rcs.db", "rcs.db-wal", "rcs.db-shm"]) {
            assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, `${name} is private`);
        }
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "RCS cache retries transient WAL setup contention and restores the normal busy timeout",
    { concurrency: false },
    () => {
        for (const code of [
            "SQLITE_BUSY",
            "SQLITE_BUSY_RECOVERY",
            "SQLITE_BUSY_SNAPSHOT",
            "SQLITE_BUSY_TIMEOUT"
        ] as const) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-wal-retry-"));
            const dbPath = path.join(dir, "rcs.db");
            const canonicalDbPath = canonicalDatabasePath(dbPath);
            const nativePrototype = nativeDatabasePrototype();
            const originalPragma = nativePrototype.pragma;
            const originalAtomicsWait = Atomics.wait;
            let store: RcsCacheStore | undefined;
            let walAttempts = 0;
            let normalTimeoutRestores = 0;
            const observedBusyTimeouts: unknown[] = [];
            const retryTimeouts: Array<number | undefined> = [];
            nativePrototype.pragma = function (
                this: Database.Database,
                source: string,
                options?: Database.PragmaOptions
            ): unknown {
                if (this.name === canonicalDbPath && source === "journal_mode = WAL") {
                    walAttempts += 1;
                    observedBusyTimeouts.push(originalPragma.call(this, "busy_timeout", { simple: true }));
                    if (walAttempts <= 3) throw new Database.SqliteError("database is locked", code);
                }
                if (this.name === canonicalDbPath && source === "busy_timeout = 5000") normalTimeoutRestores += 1;
                return originalPragma.call(this, source, options);
            };
            Atomics.wait = ((...args: Parameters<typeof Atomics.wait>) => {
                retryTimeouts.push(args[3]);
                return "timed-out";
            }) as typeof Atomics.wait;

            try {
                store = new RcsCacheStore(dbPath);
                assert.equal(walAttempts, 4, code);
                assert.deepEqual(
                    observedBusyTimeouts,
                    Array.from({ length: 4 }, () => WAL_SETUP_BUSY_TIMEOUT_MS),
                    code
                );
                assert.deepEqual(
                    retryTimeouts,
                    Array.from({ length: 3 }, () => WAL_SETUP_RETRY_DELAY_MS),
                    code
                );
                assert.equal(normalTimeoutRestores, 1, code);
                store.close();
                store = undefined;
                const inspected = new Database(dbPath, { readonly: true, fileMustExist: true });
                try {
                    assert.equal(inspected.pragma("journal_mode", { simple: true }), "wal", code);
                } finally {
                    inspected.close();
                }
            } finally {
                nativePrototype.pragma = originalPragma;
                Atomics.wait = originalAtomicsWait;
                store?.close();
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    }
);

test(
    "RCS cache bounds persistent WAL setup contention and closes the failed connection",
    { concurrency: false },
    () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-wal-busy-"));
        const dbPath = path.join(dir, "rcs.db");
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        const nativePrototype = nativeDatabasePrototype();
        const originalPragma = nativePrototype.pragma;
        const originalClose = nativePrototype.close;
        const busyError = new Database.SqliteError("database is locked", "SQLITE_BUSY");
        let walAttempts = 0;
        let closeCalls = 0;
        nativePrototype.pragma = function (
            this: Database.Database,
            source: string,
            options?: Database.PragmaOptions
        ): unknown {
            if (this.name === canonicalDbPath && source === "journal_mode = WAL") {
                walAttempts += 1;
                throw busyError;
            }
            return originalPragma.call(this, source, options);
        };
        nativePrototype.close = function (this: Database.Database): Database.Database {
            if (this.name === canonicalDbPath) closeCalls += 1;
            return originalClose.call(this);
        };

        try {
            assert.throws(
                () => new RcsCacheStore(dbPath),
                error => error === busyError,
                "the original BUSY error remains actionable after the bounded retry window"
            );
            assert.equal(walAttempts, WAL_SETUP_MAX_ATTEMPTS);
            assert.equal(closeCalls, 1);
        } finally {
            nativePrototype.pragma = originalPragma;
            nativePrototype.close = originalClose;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("RCS cache preserves a non-BUSY WAL setup error without retrying and closes once", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-wal-ioerr-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = canonicalDatabasePath(dbPath);
    const nativePrototype = nativeDatabasePrototype();
    const originalPragma = nativePrototype.pragma;
    const originalClose = nativePrototype.close;
    const ioError = new Database.SqliteError("disk input/output error", "SQLITE_IOERR");
    let walAttempts = 0;
    let closeCalls = 0;
    nativePrototype.pragma = function (
        this: Database.Database,
        source: string,
        options?: Database.PragmaOptions
    ): unknown {
        if (this.name === canonicalDbPath && source === "journal_mode = WAL") {
            walAttempts += 1;
            throw ioError;
        }
        return originalPragma.call(this, source, options);
    };
    nativePrototype.close = function (this: Database.Database): Database.Database {
        if (this.name === canonicalDbPath) closeCalls += 1;
        return originalClose.call(this);
    };

    try {
        assert.throws(
            () => new RcsCacheStore(dbPath),
            error => error === ioError,
            "non-lock SQLite failures must retain their original classification"
        );
        assert.equal(walAttempts, 1);
        assert.equal(closeCalls, 1);
    } finally {
        nativePrototype.pragma = originalPragma;
        nativePrototype.close = originalClose;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS cache fails closed when SQLite does not enter WAL mode", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-wal-mode-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = canonicalDatabasePath(dbPath);
    const nativePrototype = nativeDatabasePrototype();
    const originalPragma = nativePrototype.pragma;
    const originalClose = nativePrototype.close;
    let closeCalls = 0;
    nativePrototype.pragma = function (
        this: Database.Database,
        source: string,
        options?: Database.PragmaOptions
    ): unknown {
        if (this.name === canonicalDbPath && source === "journal_mode = WAL") return "delete";
        return originalPragma.call(this, source, options);
    };
    nativePrototype.close = function (this: Database.Database): Database.Database {
        if (this.name === canonicalDbPath) closeCalls += 1;
        return originalClose.call(this);
    };

    try {
        assert.throws(() => new RcsCacheStore(dbPath), /did not enter WAL mode/);
        assert.equal(closeCalls, 1);
    } finally {
        nativePrototype.pragma = originalPragma;
        nativePrototype.close = originalClose;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS live initialization opens, closes, and chmods no database-family descriptor", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-live-fd-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = canonicalDatabasePath(dbPath);
    const nativePrototype = nativeDatabasePrototype();
    const originalPragma = nativePrototype.pragma;
    const originalOpenSync = fs.openSync;
    const originalCloseSync = fs.closeSync;
    const originalFchmodSync = fs.fchmodSync;
    const trackedDescriptors = new Map<number, string>();
    const observed = { opened: [] as string[], closed: [] as string[], chmodded: [] as string[] };
    let sqliteLive = false;
    let store: RcsCacheStore | undefined;

    nativePrototype.pragma = function (
        this: Database.Database,
        source: string,
        options?: Database.PragmaOptions
    ): unknown {
        const result = originalPragma.call(this, source, options);
        if (this.name === canonicalDbPath && source === "journal_mode = WAL") sqliteLive = true;
        return result;
    };
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        const descriptor = Reflect.apply(originalOpenSync, fs, args) as number;
        const openedPath = path.resolve(String(args[0]));
        if (sqliteLive && (openedPath === canonicalDbPath || openedPath.startsWith(`${canonicalDbPath}-`))) {
            trackedDescriptors.set(descriptor, openedPath);
            observed.opened.push(openedPath);
        }
        return descriptor;
    }) as typeof fs.openSync;
    fs.closeSync = ((descriptor: number) => {
        const openedPath = trackedDescriptors.get(descriptor);
        if (openedPath) {
            observed.closed.push(openedPath);
            trackedDescriptors.delete(descriptor);
        }
        originalCloseSync(descriptor);
    }) as typeof fs.closeSync;
    fs.fchmodSync = ((descriptor: number, modeValue: fs.Mode) => {
        const openedPath = trackedDescriptors.get(descriptor);
        if (openedPath) observed.chmodded.push(openedPath);
        originalFchmodSync(descriptor, modeValue);
    }) as typeof fs.fchmodSync;

    try {
        store = new RcsCacheStore(dbPath);
        assert.deepEqual(observed, { opened: [], closed: [], chmodded: [] });
    } finally {
        nativePrototype.pragma = originalPragma;
        fs.openSync = originalOpenSync;
        fs.closeSync = originalCloseSync;
        fs.fchmodSync = originalFchmodSync;
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "RCS startup schema, retention migration, and seed share one immediate transaction",
    { concurrency: false },
    () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-startup-transaction-"));
        const dbPath = path.join(dir, "rcs.db");
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        const nativePrototype = nativeDatabasePrototype();
        const originalTransaction = nativePrototype.transaction;
        const modes: string[] = [];
        let store: RcsCacheStore | undefined;

        nativePrototype.transaction = function (this: Database.Database, fn: (...args: unknown[]) => unknown) {
            const transaction = Reflect.apply(originalTransaction, this, [fn]) as (...args: unknown[]) => unknown;
            if (this.name !== canonicalDbPath) return transaction as never;
            return wrapTransaction(transaction, (mode, invoke) => {
                modes.push(mode);
                return invoke();
            }) as never;
        } as Database.Database["transaction"];

        try {
            store = new RcsCacheStore(dbPath);
            assert.deepEqual(modes, ["immediate"]);
        } finally {
            nativePrototype.transaction = originalTransaction;
            store?.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("rcs.db has the columns rcsTables.ts describes, in a new file and in an upgraded older one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-columns-"));
    const newPath = path.join(dir, "new.db");
    const upgradedPath = path.join(dir, "upgraded.db");
    try {
        // An older file: no cached_at_ms columns and no outbound-correlation columns yet.
        const legacy = new Database(upgradedPath);
        legacy.exec(
            `CREATE TABLE rcs_conversations (
                 id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, participants_json TEXT NOT NULL,
                 is_group INTEGER NOT NULL, snippet TEXT, last_ts_ms INTEGER NOT NULL, unread INTEGER NOT NULL
             );
             CREATE TABLE rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );`
        );
        legacy.close();
        new RcsCacheStore(newPath).close();
        new RcsCacheStore(upgradedPath).close();

        const drizzleTables = [
            rcsConversationsTable,
            rcsMessagesTable,
            rcsAttachmentsTable,
            rcsReactionsTable,
            rcsCursorTable,
            rcsSyncStateTable
        ];
        for (const dbPath of [newPath, upgradedPath]) {
            const inspected = new Database(dbPath, { readonly: true, fileMustExist: true });
            try {
                for (const table of drizzleTables) {
                    const tableName = getTableName(table);
                    // Each column as "name type", sorted, because an upgrade adds its columns at the end.
                    const tableInfo = inspected.pragma(`table_info(${tableName})`) as { name: string; type: string }[];
                    const onDisk = tableInfo.map(column => `${column.name} ${column.type.toLowerCase()}`).sort();
                    const inCode = Object.values(getTableColumns(table))
                        .map(column => `${column.name} ${column.getSQLType()}`)
                        .sort();
                    assert.deepEqual(onDisk, inCode, `${tableName} in ${path.basename(dbPath)}`);
                }
            } finally {
                inspected.close();
            }
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS live initialization preserves its SQLite write lock", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-live-lock-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = canonicalDatabasePath(dbPath);
    const nativePrototype = nativeDatabasePrototype();
    const originalTransaction = nativePrototype.transaction;
    let heldSqlite: Database.Database | undefined;
    let store: RcsCacheStore | undefined;

    nativePrototype.transaction = function (this: Database.Database, fn: (...args: unknown[]) => unknown) {
        const transaction = Reflect.apply(originalTransaction, this, [fn]) as (...args: unknown[]) => unknown;
        if (this.name !== canonicalDbPath) return transaction as never;
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- The fixture callback needs the intercepted database receiver.
        const sqlite = this;
        return wrapTransaction(transaction, (_mode, invoke) => {
            const result = invoke();
            if (!heldSqlite) {
                sqlite.exec("BEGIN IMMEDIATE");
                heldSqlite = sqlite;
            }
            return result;
        }) as never;
    } as Database.Database["transaction"];

    try {
        store = new RcsCacheStore(dbPath);
        nativePrototype.transaction = originalTransaction;
        assert.equal(heldSqlite?.inTransaction, true);
        assert.equal(probeExternalWriteLock(dbPath), "locked");
    } finally {
        nativePrototype.transaction = originalTransaction;
        if (heldSqlite?.open && heldSqlite.inTransaction) {
            try {
                heldSqlite.exec("ROLLBACK");
            } catch {
                // The behavioral assertion above owns the result; cleanup must not replace it.
            }
        }
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS live mode drift fails without mutation and a closed reopen repairs it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-live-mode-"));
    const dbPath = path.join(dir, "rcs.db");
    const databaseFamily = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
    let store: RcsCacheStore | undefined;
    let reopened: RcsCacheStore | undefined;
    let liveError: unknown;
    try {
        store = new RcsCacheStore(dbPath);
        for (const filePath of databaseFamily) fs.chmodSync(filePath, 0o644);

        try {
            store.start();
        } catch (error) {
            liveError = error;
        }
        for (const filePath of databaseFamily) assert.equal(mode(filePath), 0o644);

        store.close();
        store = undefined;
        reopened = new RcsCacheStore(dbPath);
        reopened.start();
        for (const filePath of databaseFamily) assert.equal(mode(filePath), 0o600);

        assert.ok(liveError instanceof Error);
        assert.match(liveError.message, /owner-only mode 0600/);
    } finally {
        reopened?.close();
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS SQLite rejects database and companion symlinks without touching their targets", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-security-"));
    const targetRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-security-target-"));
    try {
        const targetDb = path.join(targetRoot, "target.db");
        const target = new Database(targetDb);
        target.exec("CREATE TABLE canary (value TEXT); INSERT INTO canary VALUES ('untouched')");
        target.close();
        fs.chmodSync(targetDb, 0o644);
        fs.symlinkSync(targetDb, path.join(root, "linked.db"));

        assert.throws(() => new RcsCacheStore(path.join(root, "linked.db")));
        assert.equal(fs.statSync(targetDb).mode & 0o777, 0o644, "the symlink target was not chmodded");
        const check = new Database(targetDb, { readonly: true });
        assert.equal((check.prepare("SELECT value FROM canary").get() as { value: string }).value, "untouched");
        check.close();

        for (const [index, suffix] of ["-wal", "-shm", "-journal"].entries()) {
            const canary = path.join(targetRoot, `companion-canary-${index}`);
            fs.writeFileSync(canary, "untouched", { mode: 0o644 });
            const dbPath = path.join(root, `companion-${index}.db`);
            fs.symlinkSync(canary, `${dbPath}${suffix}`);

            assert.throws(() => new RcsCacheStore(dbPath));
            assert.equal(fs.readFileSync(canary, "utf8"), "untouched", `${suffix} target contents survived`);
            assert.equal(fs.statSync(canary).mode & 0o777, 0o644, `${suffix} target was not chmodded`);
            assert.equal(fs.existsSync(dbPath), false, "SQLite never opened when a companion was unsafe");
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(targetRoot, { recursive: true, force: true });
    }
});

test("RCS SQLite rejects a database reported as owned by another local user", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-security-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = path.join(fs.realpathSync(dir), "rcs.db");
    fs.writeFileSync(dbPath, "", { mode: 0o600 });
    const originalLstatSync = fs.lstatSync;
    const originalLstatDescriptor = Object.getOwnPropertyDescriptor(fs, "lstatSync");
    assert.ok(originalLstatDescriptor);
    try {
        Object.defineProperty(fs, "lstatSync", {
            ...originalLstatDescriptor,
            value: ((...args: Parameters<typeof fs.lstatSync>) => {
                const stats = Reflect.apply(originalLstatSync, fs, args) as fs.Stats | fs.BigIntStats;
                if (path.resolve(String(args[0])) === canonicalDbPath && typeof stats.uid === "bigint") {
                    stats.uid += 1n;
                }
                return stats;
            }) as typeof fs.lstatSync
        });

        assert.throws(() => new RcsCacheStore(dbPath), /not owned by the current user/);
        assert.equal(fs.statSync(dbPath).size, 0, "SQLite never opened or initialized the foreign-owned path");
    } finally {
        Object.defineProperty(fs, "lstatSync", originalLstatDescriptor);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("upsertMessage is idempotent by messageID: same id twice → one row, status/text advance", () => {
    withStore(store => {
        const first = store.upsertMessage(msg({ status: "sending", text: "hi" }));
        assert.equal(first.isNew, true, "first sight of the id is a new insert");

        const second = store.upsertMessage(msg({ status: "delivered", text: "hi (edited)" }));
        assert.equal(second.isNew, false, "a re-delivery of the same id is an update");

        assert.equal(store.countMessages("conv1"), 1, "still exactly one row");
        const got = store.getMessage("m1");
        assert.equal(got?.status, "delivered", "status advanced in place");
        assert.equal(got?.text, "hi (edited)", "text updated in place");
    });
});

test("outbound attempt correlation is sticky within a phone epoch and cannot cross a re-pair", () => {
    withStorePath((store, dbPath) => {
        const first = createRcsAttemptCorrelation(
            "temp-first",
            "11111111-1111-4111-8111-111111111111",
            1
        );
        const inconsistent = createRcsAttemptCorrelation(
            "temp-later",
            "22222222-2222-4222-8222-222222222222",
            2
        );

        store.upsertMessage(msg({ tmpID: first.wireTmpId, phoneID: "phone-A" }));
        store.upsertMessage(
            msg({
                status: "sent",
                statusRaw: "OUTGOING_COMPLETE",
                tmpID: inconsistent.wireTmpId,
                phoneID: "phone-A"
            })
        );
        assert.deepEqual(store.getOutboundAttempt("m1", "phone-A"), {
            tempGuid: first.tempGuid,
            attemptGuid: first.attemptGuid,
            clientAttemptGeneration: 1
        });
        assert.deepEqual(store.getMessage("m1")?.outboundAttempt, {
            tempGuid: first.tempGuid,
            attemptGuid: first.attemptGuid,
            clientAttemptGeneration: 1
        });
        assert.equal(Object.hasOwn(store.getMessage("m1") ?? {}, "tmpID"), false);

        store.upsertMessage(
            msg({
                status: "failed",
                statusRaw: "OUTGOING_FAILED_GENERIC",
                phoneID: "phone-B"
            })
        );
        assert.equal(store.getOutboundAttempt("m1", "phone-A"), undefined);
        assert.equal(store.getOutboundAttempt("m1", "phone-B"), undefined);

        store.upsertMessage(msg({ tmpID: inconsistent.wireTmpId, phoneID: "phone-B" }));
        assert.deepEqual(store.getOutboundAttempt("m1", "phone-B"), {
            tempGuid: inconsistent.tempGuid,
            attemptGuid: inconsistent.attemptGuid,
            clientAttemptGeneration: 2
        });

        store.close();
        const reopened = new RcsCacheStore(dbPath);
        try {
            assert.deepEqual(reopened.getOutboundAttempt("m1", "phone-B"), {
                tempGuid: inconsistent.tempGuid,
                attemptGuid: inconsistent.attemptGuid,
                clientAttemptGeneration: 2
            });
            assert.deepEqual(reopened.listMessages("conv1")[0]?.outboundAttempt, {
                tempGuid: inconsistent.tempGuid,
                attemptGuid: inconsistent.attemptGuid,
                clientAttemptGeneration: 2
            });
        } finally {
            reopened.close();
        }
    });
});

test("cache reads expose no modern ownership fields for a legacy temp-only correlation", () => {
    withStore(store => {
        store.upsertMessage(msg({ tmpID: "legacy-temp", phoneID: "phone-A" }));
        assert.deepEqual(store.getOutboundAttempt("m1", "phone-A"), { tempGuid: "legacy-temp" });
        const cached = store.getMessage("m1");
        assert.equal(Object.hasOwn(cached ?? {}, "outboundAttempt"), false);
        assert.equal(Object.hasOwn(cached ?? {}, "tmpID"), false);
    });
});

test("attachment MERGE: a keyless re-send of the same mediaID keeps the learned decryptionKey", () => {
    withStore(store => {
        // Frame 1: media is known WITH its decryption key.
        store.upsertMessage(
            msg({ attachments: [{ mediaID: "a1", mimeType: "image/png", fileName: "a.png", decryptionKey: "a2V5" }] })
        );
        assert.equal(store.getAttachment("m1", "a1")?.decryptionKey, "a2V5");

        // Frame 2: a status re-delivery re-sends the SAME mediaID WITHOUT the key. The old wholesale
        // delete+reinsert wiped it here → the media route 404'd and the picture never loaded.
        store.upsertMessage(
            msg({ status: "delivered", attachments: [{ mediaID: "a1", mimeType: "image/png", fileName: "a.png" }] })
        );
        assert.equal(store.getAttachment("m1", "a1")?.decryptionKey, "a2V5", "key preserved (COALESCE)");

        // Frame 3: a text-only frame omits attachments entirely → media must NOT be dropped.
        store.upsertMessage(msg({ status: "read", text: "seen", attachments: [] }));
        assert.equal(store.getAttachment("m1", "a1")?.decryptionKey, "a2V5", "key survived a text-only re-delivery");
    });
});

test("attachment MERGE: learns a late key, adds newly-downloaded media, keeps earlier media", () => {
    withStore(store => {
        // Frame 1: mediaID a1 arrives BEFORE its key is downloaded (async sidecar decrypt).
        store.upsertMessage(msg({ attachments: [{ mediaID: "a1", mimeType: "image/png", fileName: "a.png" }] }));
        assert.equal(store.getAttachment("m1", "a1")?.decryptionKey, undefined, "no key yet");

        // Frame 2: a1's key arrives AND a second media b1 has now downloaded.
        store.upsertMessage(
            msg({
                status: "delivered",
                attachments: [
                    { mediaID: "a1", mimeType: "image/png", fileName: "a.png", decryptionKey: "k1" },
                    { mediaID: "b1", mimeType: "image/jpeg", fileName: "b.jpg", sizeBytes: 42, decryptionKey: "k2" }
                ]
            })
        );
        assert.equal(store.getAttachments("m1").length, 2, "both media present (mediaIDs are stable per message)");
        assert.equal(store.getAttachment("m1", "a1")?.decryptionKey, "k1", "a1 key learned");
        assert.equal(store.getAttachment("m1", "b1")?.decryptionKey, "k2", "b1 added with key");
    });
});

test("conversations upsert + list most-recent-first; cursor round-trips", () => {
    withStore(store => {
        store.upsertConversation({
            conversationID: "c1",
            type: "RCS",
            name: "A",
            participants: ["+1"],
            isGroup: false,
            lastMessageSnippet: "hey",
            lastMessageTimestampMs: 100,
            unread: true
        });
        store.upsertConversation({
            conversationID: "c2",
            type: "SMS",
            name: "B",
            participants: ["+2", "+3"],
            isGroup: true,
            lastMessageSnippet: "yo",
            lastMessageTimestampMs: 200,
            unread: false
        });
        const list = store.listConversations();
        assert.deepEqual(
            list.map(c => c.conversationID),
            ["c2", "c1"],
            "ordered by lastTsMs desc"
        );
        assert.equal(list[0]?.isGroup, true);
        assert.deepEqual(list[0]?.participants, ["+2", "+3"]);

        assert.equal(store.getCursor("c1"), undefined, "no cursor before backfill");
        store.setCursor("c1", "opaque-cursor", false);
        assert.deepEqual(store.getCursor("c1"), { cursor: "opaque-cursor", backfilledComplete: false });
        store.setCursor("c1", null, true);
        assert.deepEqual(store.getCursor("c1"), { cursor: null, backfilledComplete: true });
    });
});

test("RcsCacheStore rolls back a bulk conversation snapshot when a later SQLite write fails", () => {
    withStorePath((store, dbPath) => {
        const conversation = (
            conversationID: string,
            name: string,
            lastMessageTimestampMs: number
        ): RcsSidecarConversation => ({
            conversationID,
            type: "RCS",
            name,
            participants: [`+1555${lastMessageTimestampMs}`],
            isGroup: false,
            lastMessageSnippet: `${name} snippet`,
            lastMessageTimestampMs,
            unread: false
        });
        store.upsertConversation(conversation("existing-bulk", "Original", 100));

        const snapshot = [
            conversation("existing-bulk", "Updated", 200),
            conversation("inserted-first", "Inserted", 300),
            conversation("reject-later", "Rejected", 400)
        ];
        const raw = new Database(dbPath);
        const readRaw = (id: string): unknown => raw.prepare("SELECT * FROM rcs_conversations WHERE id = ?").get(id);
        const originalRow = readRaw("existing-bulk");

        try {
            raw.exec(`
                CREATE TRIGGER reject_bulk_conversation
                BEFORE INSERT ON rcs_conversations
                WHEN NEW.id = 'reject-later'
                BEGIN
                    SELECT RAISE(ABORT, 'forced bulk conversation failure');
                END
            `);

            assert.throws(() => store.upsertConversations(snapshot), /forced bulk conversation failure/);
            assert.deepEqual(
                readRaw("existing-bulk"),
                originalRow,
                "the earlier update rolls back while first-cache metadata remains unchanged"
            );
            assert.equal(readRaw("inserted-first"), undefined, "the earlier insert is rolled back");
            assert.equal(readRaw("reject-later"), undefined, "the rejected row is absent");

            raw.exec("DROP TRIGGER reject_bulk_conversation");
            store.upsertConversations(snapshot);

            assert.equal(store.getConversation("existing-bulk")?.name, "Updated");
            assert.equal(store.getConversation("inserted-first")?.name, "Inserted");
            assert.equal(store.getConversation("reject-later")?.name, "Rejected");
            assert.deepEqual(
                store.listConversations().map(item => item.conversationID),
                ["reject-later", "inserted-first", "existing-bulk"]
            );
        } finally {
            raw.close();
        }
    });
});

test("conversation read rejects non-string persisted participants without coercion", () => {
    withStorePath((store, dbPath) => {
        const privateCanary = "PRIVATE_PERSISTED_PARTICIPANT_28be";
        store.upsertConversation({
            conversationID: "c1",
            type: "RCS",
            name: "A",
            participants: ["+1", "+2"],
            isGroup: true,
            lastMessageSnippet: "hey",
            lastMessageTimestampMs: 100,
            unread: false
        });
        assert.deepEqual(store.getConversation("c1")?.participants, ["+1", "+2"], "sanity: well-formed round-trips");

        // Corrupt the column past the typed API. Every malformed representation must exclude the
        // whole row instead of inventing identities through string coercion.
        const malformedMembersJson = JSON.stringify([7, null, { privateCanary }, [privateCanary]]);
        const raw = new Database(dbPath);
        raw.prepare("UPDATE rcs_conversations SET participants_json = ? WHERE id = ?").run("{not json", "c1");
        raw.prepare(
            "INSERT INTO rcs_conversations (id, type, name, participants_json, is_group, last_ts_ms, unread) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run("c2", "RCS", "B", '{"a":1}', 0, 200, 0);
        raw.prepare(
            "INSERT INTO rcs_conversations (id, type, name, participants_json, is_group, last_ts_ms, unread) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run("c3", "RCS", "C", malformedMembersJson, 1, 300, 0);
        raw.prepare(
            "INSERT INTO rcs_conversations (id, type, name, participants_json, is_group, last_ts_ms, unread) VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).run("c4", "RCS", "D", Buffer.from('[\"+15550004\"]'), 0, 400, 0);
        raw.close();

        assert.equal(store.getConversation("c1"), undefined, "unparseable participants_json excludes the row");
        assert.equal(store.getConversation("c2"), undefined, "valid-but-non-array JSON excludes the row");
        assert.equal(store.getConversation("c3"), undefined, "malformed members are not coerced");
        assert.equal(store.getConversation("c4"), undefined, "a SQLite BLOB cannot gain text authority");
        // listConversations shares the same classifier — it must skip malformed rows without throwing.
        const list = store.listConversations();
        assert.equal(
            list.some(c => c.conversationID === "c1"),
            false
        );
        assert.equal(
            list.some(c => c.conversationID === "c2"),
            false
        );
        assert.equal(
            list.some(c => c.conversationID === "c3"),
            false
        );
        assert.equal(
            list.some(c => c.conversationID === "c4"),
            false
        );

        const correction = new Database(dbPath);
        const retained = correction
            .prepare("SELECT participants_json FROM rcs_conversations WHERE id = ?")
            .pluck()
            .get("c3");
        assert.equal(retained, malformedMembersJson, "classification does not rewrite recoverable storage");
        correction
            .prepare("UPDATE rcs_conversations SET participants_json = ? WHERE id = ?")
            .run('[\"+15550003\"]', "c3");
        correction.close();
        assert.deepEqual(store.getConversation("c3")?.participants, ["+15550003"]);
    });
});

test("RcsCacheStore validates attachment members before message persistence authority", () => {
    withStore(store => {
        const privateCanary = "PRIVATE_RCS_ATTACHMENT_CANARY_42d8";
        const validAttachment = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
            mediaID: "media-valid",
            mimeType: "image/png",
            fileName: "valid.png",
            ...overrides
        });
        const asMessage = (value: unknown): RcsSidecarMessage => value as RcsSidecarMessage;
        store.upsertMessage(
            msg({
                messageID: "kept",
                text: "original",
                attachments: [{ mediaID: "seed", mimeType: "image/jpeg", fileName: "seed.jpg", decryptionKey: "SEED" }]
            })
        );

        const assertInvalid = (attachment: unknown): void => {
            const candidate = asMessage({
                ...msg({ messageID: "kept", text: "mutated" }),
                attachments: [validAttachment({ mediaID: "would-write" }), attachment]
            });
            for (const apply of [
                (message: RcsSidecarMessage) => store.upsertMessage(message),
                (message: RcsSidecarMessage) => store.upsertMessageFromSweep(message)
            ]) {
                assert.throws(
                    () => apply(candidate),
                    error =>
                        error instanceof Error &&
                        error.message === "invalid RCS message snapshot" &&
                        !error.message.includes(privateCanary)
                );
                assert.equal(store.getMessage("kept")?.text, "original", "the message row was not updated");
                assert.deepEqual(
                    store.getAttachments("kept").map(item => item.mediaID),
                    ["seed"],
                    "no earlier attachment from the rejected snapshot was written"
                );
            }
        };

        for (const malformed of [
            null,
            [],
            validAttachment({ mediaID: "" }),
            validAttachment({ mediaID: 7 }),
            validAttachment({ mimeType: 7 }),
            validAttachment({ fileName: 7 }),
            validAttachment({ sizeBytes: -1 }),
            validAttachment({ sizeBytes: 1.5 }),
            validAttachment({ sizeBytes: Number.MAX_SAFE_INTEGER + 1 }),
            validAttachment({ decryptionKey: 7 })
        ]) {
            assertInvalid(malformed);
        }

        assertInvalid(Object.create(validAttachment()));

        let knownAccessorReads = 0;
        const knownAccessor = validAttachment();
        Object.defineProperty(knownAccessor, "mediaID", {
            enumerable: true,
            get: () => {
                knownAccessorReads++;
                throw new Error(privateCanary);
            }
        });
        assertInvalid(knownAccessor);
        assert.equal(knownAccessorReads, 0, "known accessors are rejected without evaluation");

        let proxyReads = 0;
        const proxy = new Proxy(validAttachment(), {
            get: () => {
                proxyReads++;
                throw new Error(privateCanary);
            },
            getPrototypeOf: () => {
                proxyReads++;
                throw new Error(privateCanary);
            },
            getOwnPropertyDescriptor: () => {
                proxyReads++;
                throw new Error(privateCanary);
            }
        });
        assertInvalid(proxy);
        assert.equal(proxyReads, 0, "Proxies are rejected before their traps can run");

        let additiveReads = 0;
        const additive = validAttachment({ mediaID: "accepted", sizeBytes: 0, decryptionKey: "KEY" });
        Object.defineProperty(additive, "unrelated", {
            enumerable: true,
            get: () => {
                additiveReads++;
                throw new Error(privateCanary);
            }
        });
        store.upsertMessage(asMessage({ ...msg({ messageID: "accepted-message" }), attachments: [additive] }));
        assert.equal(additiveReads, 0, "unrelated additive fields are ignored without evaluation");
        assert.deepEqual(store.getAttachments("accepted-message"), [
            { mediaID: "accepted", mimeType: "image/png", fileName: "valid.png", sizeBytes: 0, decryptionKey: "KEY" }
        ]);

        store.upsertMessage(
            msg({
                messageID: "accepted-message",
                attachments: [{ mediaID: "accepted", mimeType: "image/png", fileName: "valid.png" }]
            })
        );
        assert.equal(
            store.getAttachment("accepted-message", "accepted")?.decryptionKey,
            "KEY",
            "a keyless update preserves the learned key"
        );
    });
});

test("RcsCacheStore rolls back the message and every attachment when a later attachment write fails", () => {
    withStorePath((store, dbPath) => {
        store.upsertMessage(
            msg({
                messageID: "existing-atomic",
                text: "original",
                attachments: [
                    {
                        mediaID: "seed",
                        mimeType: "image/png",
                        fileName: "seed.png",
                        decryptionKey: "KEPT-KEY"
                    }
                ]
            })
        );
        const originalMessage = store.getMessage("existing-atomic");
        const originalAttachments = store.getAttachments("existing-atomic");
        const newSnapshot = msg({
            messageID: "new-atomic",
            attachments: [
                { mediaID: "new-first", mimeType: "image/png", fileName: "first.png" },
                { mediaID: "reject-write", mimeType: "image/jpeg", fileName: "reject.jpg" }
            ]
        });
        const updatedSnapshot = msg({
            messageID: "existing-atomic",
            status: "delivered",
            text: "mutated",
            attachments: [
                { mediaID: "seed", mimeType: "image/jpeg", fileName: "updated.jpg" },
                { mediaID: "existing-first", mimeType: "image/png", fileName: "first.png" },
                { mediaID: "reject-write", mimeType: "image/jpeg", fileName: "reject.jpg" }
            ]
        });

        const raw = new Database(dbPath);
        try {
            raw.exec(`
                CREATE TRIGGER reject_atomic_attachment
                BEFORE INSERT ON rcs_attachments
                WHEN NEW.media_id = 'reject-write'
                BEGIN
                    SELECT RAISE(ABORT, 'forced attachment insert failure');
                END
            `);

            assert.throws(() => store.upsertMessage(newSnapshot), /forced attachment insert failure/);
            assert.equal(store.getMessage("new-atomic"), undefined, "a failed new snapshot leaves no message row");
            assert.deepEqual(store.getAttachments("new-atomic"), [], "no earlier attachment remains committed");

            assert.throws(() => store.upsertMessage(updatedSnapshot), /forced attachment insert failure/);
            assert.deepEqual(store.getMessage("existing-atomic"), originalMessage, "the prior message is unchanged");
            assert.deepEqual(
                store.getAttachments("existing-atomic"),
                originalAttachments,
                "the prior attachment snapshot and key are unchanged"
            );

            raw.exec("DROP TRIGGER reject_atomic_attachment");
        } finally {
            raw.close();
        }

        assert.deepEqual(store.upsertMessage(newSnapshot), { isNew: true, changed: false });
        assert.deepEqual(
            store
                .getAttachments("new-atomic")
                .map(item => item.mediaID)
                .sort(),
            ["new-first", "reject-write"]
        );

        assert.deepEqual(store.upsertMessage(updatedSnapshot), { isNew: false, changed: true });
        assert.equal(store.getMessage("existing-atomic")?.text, "mutated");
        assert.deepEqual(
            store
                .getAttachments("existing-atomic")
                .map(item => item.mediaID)
                .sort(),
            ["existing-first", "reject-write", "seed"]
        );
        assert.equal(
            store.getAttachment("existing-atomic", "seed")?.decryptionKey,
            "KEPT-KEY",
            "a successful keyless retry preserves the learned key"
        );
    });
});

test("replaceReactions swaps the whole snapshot in one transaction and stores a repeated pair once", () => {
    withStorePath((store, dbPath) => {
        const snapshot = (): string[] =>
            store
                .getReactions("kept")
                .map(item => `${item.sender}:${item.emoji}`)
                .sort();
        const original = ["+1555:👍", "me:❤️"].sort();
        store.replaceReactions("kept", [
            { sender: "+1555", emoji: "👍" },
            { sender: "me", emoji: "❤️" }
        ]);

        const repeated = { sender: "me", emoji: "😂" };
        store.replaceReactions("kept", [repeated, repeated]);
        assert.deepEqual(snapshot(), ["me:😂"], "valid duplicate pairs retain the established collapse behavior");

        store.replaceReactions("kept", []);
        assert.deepEqual(snapshot(), [], "an empty complete snapshot still clears prior reactions");
        store.replaceReactions("kept", [
            { sender: "+1555", emoji: "👍" },
            { sender: "me", emoji: "❤️" }
        ]);

        const raw = new Database(dbPath);
        try {
            raw.exec(`
                CREATE TRIGGER reject_second_reaction
                BEFORE INSERT ON rcs_reactions
                WHEN NEW.emoji = '💥'
                BEGIN
                    SELECT RAISE(ABORT, 'forced reaction insert failure');
                END
            `);
        } finally {
            raw.close();
        }
        assert.throws(
            () =>
                store.replaceReactions("kept", [
                    { sender: "+1666", emoji: "✅" },
                    { sender: "+1777", emoji: "💥" }
                ]),
            /forced reaction insert failure/
        );
        assert.deepEqual(snapshot(), original, "SQLite failure rolls back both the delete and earlier insert");
    });
});

test("listMessages returns the most-recent N oldest→newest", () => {
    withStore(store => {
        for (let i = 1; i <= 5; i++) {
            store.upsertMessage(msg({ messageID: `m${i}`, timestampMs: i * 100 }));
        }
        const recent = store.listMessages("conv1", 3);
        assert.deepEqual(
            recent.map(m => m.messageID),
            ["m3", "m4", "m5"],
            "3 most recent, ascending"
        );
    });
});

test("listMessages leaves hidden statuses out before the limit and keeps a row without a raw status", () => {
    withStorePath((store, dbPath) => {
        const hidden = ["TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"];
        store.upsertMessage(msg({ messageID: "m1", timestampMs: 100 }));
        store.upsertMessage(msg({ messageID: "m2", timestampMs: 200 }));
        store.upsertMessage(
            msg({
                messageID: "notice",
                timestampMs: 300,
                text: "Texting with Example (SMS/MMS)",
                status: "received",
                statusRaw: "TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT"
            })
        );
        store.upsertMessage(msg({ messageID: "m4", timestampMs: 400 }));
        const ids = (list: readonly RcsSidecarMessage[]) => list.map(m => m.messageID);

        assert.deepEqual(ids(store.listMessages("conv1")), ["m1", "m2", "notice", "m4"], "the notice is still stored");
        assert.deepEqual(ids(store.listMessages("conv1", 3, hidden)), ["m1", "m2", "m4"], "the limit counts shown rows");
        assert.deepEqual(ids(store.listMessages("conv1", 1, hidden)), ["m4"]);
        assert.deepEqual(ids(store.listMessages("conv1", 4, [])), ["m1", "m2", "notice", "m4"], "an empty list hides none");

        const raw = new Database(dbPath);
        try {
            raw.prepare("UPDATE rcs_messages SET status_raw = NULL WHERE id = 'm2'").run();
        } finally {
            raw.close();
        }
        assert.deepEqual(ids(store.listMessages("conv1", undefined, hidden)), ["m1", "m2", "m4"], "NULL raw status is kept");
    });
});

// ---- message-first conversations (the "visible in Google Messages, missing in the app" bug) ----
//
// `get-chats` serves from listConversations(), so a thread whose conversation row was never
// written is invisible no matter how many messages it has. Confirmed in production on
// 2026-07-27: conversations 221, 822 and 94 each had messages and no row — 822 being a
// first-ever text from a new number, which is exactly the reported symptom.

test("repairOrphanedConversations rebuilds a chat row for a thread that only has messages", () => {
    withStore(store => {
        // Reproduce the prod shape: messages exist, no conversation was ever upserted.
        store.upsertMessage(
            msg({
                messageID: "o1",
                conversationID: "822",
                sender: "+15550100001",
                senderIsMe: false,
                text: "Hello there",
                timestampMs: 5000,
                status: "received",
                statusRaw: "INCOMING_COMPLETE"
            })
        );
        store.upsertMessage(
            msg({
                messageID: "o2",
                conversationID: "822",
                sender: "me",
                senderIsMe: true,
                text: "Who are you?",
                timestampMs: 6000
            })
        );
        assert.equal(store.getConversation("822"), undefined, "precondition: no chat row");
        assert.equal(store.listConversations().length, 0, "so the thread is invisible to get-chats");

        const repaired = store.repairOrphanedConversations();
        assert.deepEqual(repaired, ["822"], "the repaired ids are returned so they can be logged");

        const conv = store.getConversation("822");
        assert.ok(conv, "the chat row now exists");
        assert.equal(conv?.conversationID, "822");
        // Rebuilt from the thread's own newest message...
        assert.equal(conv?.lastMessageTimestampMs, 6000);
        assert.equal(conv?.lastMessageSnippet, "Who are you?");
        // ...but the PARTICIPANT must be the counterparty, never us — otherwise the thread
        // titles itself with our own address and is useless in the inbox.
        assert.deepEqual(conv?.participants, ["+15550100001"]);
        assert.equal(store.listConversations().length, 1, "and get-chats can now see it");
    });
});

test("repairOrphanedConversations is a no-op when every thread already has a chat row", () => {
    withStore(store => {
        store.upsertConversation({
            conversationID: "conv1",
            type: "RCS",
            name: "Real",
            participants: ["+1555"],
            isGroup: false,
            lastMessageSnippet: "real snippet",
            lastMessageTimestampMs: 9999,
            unread: false
        });
        store.upsertMessage(msg({ conversationID: "conv1" }));
        assert.deepEqual(store.repairOrphanedConversations(), [], "nothing to repair");
        // And it must NOT clobber the real snapshot with a synthesized one.
        const conv = store.getConversation("conv1");
        assert.equal(conv?.name, "Real");
        assert.equal(conv?.lastMessageSnippet, "real snippet");
        assert.equal(conv?.lastMessageTimestampMs, 9999);
    });
});

test("repairOrphanedConversations handles a thread where every message is outbound", () => {
    withStore(store => {
        store.upsertMessage(
            msg({ messageID: "s1", conversationID: "94", senderIsMe: true, text: "anyone?", timestampMs: 7000 })
        );
        assert.deepEqual(store.repairOrphanedConversations(), ["94"]);
        const conv = store.getConversation("94");
        assert.ok(conv, "still gets a row — an unanswered thread must not vanish");
        assert.deepEqual(conv?.participants, [], "no counterparty known yet, so no bogus participant");
    });
});

// ---- Phase 2: forward-currency tables (watermarks; the ingest journal is retired) ----

test("seeding migrates an EXISTING pre-Phase-2 rcs.db exactly once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-seed-"));
    const dbPath = path.join(dir, "rcs.db");
    let first: RcsCacheStore | undefined;
    let second: RcsCacheStore | undefined;
    let other: RcsCacheStore | undefined;
    try {
        // Build a database the way the PRE-Phase-2 server left prod: messages and a backfill
        // cursor, and none of the forward-currency tables. This is the actual upgrade moment —
        // constructing a fresh RcsCacheStore first would mark an empty file "seeded" and test
        // nothing.
        const legacy = new Database(dbPath);
        legacy.exec(
            `CREATE TABLE rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );
             CREATE TABLE rcs_cursor (conv_id TEXT PRIMARY KEY, cursor TEXT, backfilled_complete INTEGER NOT NULL);
             INSERT INTO rcs_cursor VALUES ('a', 'legacy-cursor', 0);`
        );
        const ins = legacy.prepare("INSERT INTO rcs_messages VALUES (?,?,'+1555',1,'hi',?,'RCS','sent',NULL,0)");
        ins.run("100", "a", 10);
        ins.run("101", "a", 20);
        ins.run("50", "b", 5);
        legacy.close();

        const readAll = (): { journal: number; seq: string | undefined; gen: string; wm: Record<string, number> } => {
            const raw = new Database(dbPath, { readonly: true });
            const journal = (raw.prepare("SELECT COUNT(*) c FROM rcs_ingest_log").get() as { c: number }).c;
            const seqRow = raw.prepare("SELECT v FROM rcs_meta WHERE k='seq'").get() as { v: string } | undefined;
            const genRow = raw.prepare("SELECT v FROM rcs_meta WHERE k='generation'").get() as
                { v: string } | undefined;
            const wm: Record<string, number> = {};
            for (const r of raw.prepare("SELECT conv_id, hw_msg_id FROM rcs_sync_state").all() as {
                conv_id: string;
                hw_msg_id: number;
            }[]) {
                wm[r.conv_id] = r.hw_msg_id;
            }
            raw.close();
            return { journal, seq: seqRow?.v, gen: genRow?.v ?? "", wm };
        };

        // THE UPGRADE: new code opens the old file.
        first = new RcsCacheStore(dbPath);
        const seeded = readAll();
        assert.equal(seeded.journal, 0, "the retired journal is not seeded");
        assert.equal(seeded.seq, "0", "the 'seq' row older builds read exists");
        assert.ok(seeded.gen.length > 0, "a generation uuid is minted");
        assert.deepEqual(seeded.wm, { a: 101, b: 50 }, "watermark per conversation = max numeric id");
        // The pre-existing backfill cursor must survive untouched — two tables, two jobs.
        assert.deepEqual(first.getCursor("a"), { cursor: "legacy-cursor", backfilledComplete: false });

        // Re-opening must change absolutely nothing. The `seeded` marker keeps the watermark seed to
        // the first open.
        first.close();
        first = undefined;
        second = new RcsCacheStore(dbPath);
        assert.deepEqual(readAll(), seeded, "re-opening must not re-seed, renumber, or re-mint");
        second.close();
        second = undefined;

        // A different file mints a different generation.
        other = new RcsCacheStore(path.join(dir, "other.db"));
        assert.notEqual(readJournalState(path.join(dir, "other.db")).generation, seeded.gen);
    } finally {
        other?.close();
        second?.close();
        first?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("overlapping headless starts serialize legacy retention migration and forward-state seeding", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-concurrent-start-"));
    const dbPath = path.join(dir, "rcs.db");
    const legacy = new Database(dbPath);
    try {
        legacy.exec(
            `CREATE TABLE rcs_conversations (
                 id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, participants_json TEXT NOT NULL,
                 is_group INTEGER NOT NULL, snippet TEXT, last_ts_ms INTEGER NOT NULL, unread INTEGER NOT NULL
             );
             CREATE TABLE rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );
             INSERT INTO rcs_conversations VALUES
                 ('legacy-conv','RCS','Legacy','["+1555"]',0,'hello',10,1);
             INSERT INTO rcs_messages VALUES
                 ('100','legacy-conv','+1555',0,'hello',10,'RCS','received',NULL,0);`
        );
    } finally {
        legacy.close();
    }

    const workers = Array.from({ length: 8 }, () => prepareRcsCacheStoreChild(dbPath));
    try {
        await Promise.all(workers.map(worker => worker.ready));
        await Promise.all(workers.map(worker => worker.start()));
        await Promise.all(workers.map(worker => worker.close()));

        const inspected = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
            const columns = (table: string): string[] =>
                (inspected.pragma(`table_info(${table})`) as Array<{ name: string }>).map(row => row.name);
            assert.equal(columns("rcs_conversations").filter(name => name === "cached_at_ms").length, 1);
            assert.equal(columns("rcs_messages").filter(name => name === "cached_at_ms").length, 1);
            assert.equal(
                columns("rcs_messages").filter(name => name === "outbound_correlation").length,
                1
            );
            assert.equal(
                columns("rcs_messages").filter(name => name === "outbound_correlation_phone_id").length,
                1
            );
            assert.deepEqual(
                inspected.prepare("SELECT id, cached_at_ms FROM rcs_conversations WHERE id = 'legacy-conv'").get(),
                { id: "legacy-conv", cached_at_ms: 42_000 }
            );
            assert.deepEqual(inspected.prepare("SELECT id, cached_at_ms FROM rcs_messages WHERE id = '100'").get(), {
                id: "100",
                cached_at_ms: 42_000
            });
            assert.equal(
                (inspected.prepare("SELECT COUNT(*) AS count FROM rcs_ingest_log").get() as { count: number }).count,
                0
            );
            assert.equal((inspected.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").get() as { v: string }).v, "0");
            assert.ok(
                (inspected.prepare("SELECT v FROM rcs_meta WHERE k = 'generation'").get() as { v: string }).v.length > 0
            );
            assert.equal(
                (
                    inspected.prepare("SELECT COUNT(*) AS count FROM rcs_meta WHERE k = 'seeded'").get() as {
                        count: number;
                    }
                ).count,
                1
            );
            assert.equal(inspected.pragma("integrity_check", { simple: true }), "ok");
            assert.equal(inspected.pragma("journal_mode", { simple: true }), "wal");
        } finally {
            inspected.close();
        }
    } finally {
        await Promise.all(workers.map(worker => worker.terminate()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a walk an older Gator left unfinished goes back to watermark 0, once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-legacy-walk-"));
    const dbPath = path.join(dir, "rcs.db");
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath);
        // c1 is part-way through a walk (it has a saved cursor); c2 finished its walk.
        store.recordSweep("c1", { outcome: "clean", newMax: 200, newMaxTsMs: 2000, now: 1 });
        store.recordSweep("c1", { outcome: "capped", now: 2, gapCursor: "older" });
        store.recordSweep("c2", { outcome: "clean", newMax: 50, newMaxTsMs: 500, now: 1 });

        // A restart keeps the watermark of a walk this build left unfinished.
        store.close();
        store = new RcsCacheStore(dbPath);
        assert.equal(store.getSyncState("c1")?.hwMsgId, 200);

        // A file an older Gator left has no marker yet. Its first start on this build sends only the
        // unfinished walk back to 0, so it reads on from its cursor to the end of the history.
        store.close();
        const raw = new Database(dbPath);
        try {
            raw.prepare("DELETE FROM rcs_meta WHERE k = 'legacy_walks_reset'").run();
        } finally {
            raw.close();
        }
        store = new RcsCacheStore(dbPath);
        const c1 = store.getSyncState("c1");
        assert.equal(c1?.hwMsgId, 0);
        assert.equal(c1?.hwTsMs, 0);
        assert.equal(c1?.gapCursor, "older", "the walk resumes where it stopped");
        assert.equal(store.getSyncState("c2")?.hwMsgId, 50, "a finished walk is untouched");
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rcs.db keeps the rows older Gator builds read: new file, reopen, retention, unpair and phone change", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-rollback-rows-"));
    const dbPath = path.join(dir, "rcs.db");
    let now = 1_000;
    const options = { now: () => now, retentionMs: 100 };
    const snapshot = (): unknown => {
        const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
            return {
                meta: raw.prepare("SELECT k, v FROM rcs_meta ORDER BY k").all(),
                journal: raw.prepare("SELECT msg_id, seq FROM rcs_ingest_log ORDER BY seq").all()
            };
        } finally {
            raw.close();
        }
    };
    let store: RcsCacheStore | undefined;
    try {
        // 1. A new file.
        store = new RcsCacheStore(dbPath, options);
        store.upsertMessage(msg({ messageID: "1" }));
        store.close();
        assertOlderBuildsCanOpen(dbPath);
        assert.deepEqual(readJournalState(dbPath).rows, [], "this build writes no journal rows");

        // 2. Roll back: Gator 2.0.27 numbers its first message on this file.
        assert.equal(journalLikeOlderBuild(dbPath, "1"), 1);

        // 3. Roll forward again. Opening the file changes nothing, and retention removes the older
        // build's journal row together with its message.
        const before = snapshot();
        store = new RcsCacheStore(dbPath, options);
        store.close();
        assert.deepEqual(snapshot(), before, "opening a file an older build wrote changes nothing");
        const generationBefore = readJournalState(dbPath).generation;
        store = new RcsCacheStore(dbPath, options);
        now = 2_000;
        assert.equal(store.runRetention().messagesRemoved, 1);
        store.close();
        assertOlderBuildsCanOpen(dbPath);
        const afterRetention = readJournalState(dbPath);
        assert.deepEqual(afterRetention.rows, [], "the journal row went with its message");
        assert.equal(afterRetention.generation, generationBefore, "retention keeps the generation");

        // 4. Unpair, then a message from the next pairing.
        store = new RcsCacheStore(dbPath, options);
        store.clearForUnpair();
        store.upsertMessage(msg({ messageID: "2" }));
        store.close();
        assertOlderBuildsCanOpen(dbPath);
        assert.equal(journalLikeOlderBuild(dbPath, "2"), 1, "an older build starts numbering again");

        // 5. A phone change.
        store = new RcsCacheStore(dbPath, options);
        store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
        store.close();
        assertOlderBuildsCanOpen(dbPath);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a missing 'seq' row is put back when the file is opened", () => {
    withStorePath((store, dbPath) => {
        store.close();
        const raw = new Database(dbPath);
        try {
            raw.prepare("DELETE FROM rcs_meta WHERE k = 'seq'").run();
        } finally {
            raw.close();
        }
        new RcsCacheStore(dbPath).close();
        assertOlderBuildsCanOpen(dbPath);
    });
});

test("advanceWatermark only ever moves forward, and ignores non-numeric ids", () => {
    withStore(store => {
        store.advanceWatermark("conv1", "100", 1000);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 100);

        // An older message arriving late (a backfill page, a re-delivery) must NOT lower it —
        // a watermark that can regress silently re-opens a gap the sweep already closed.
        store.advanceWatermark("conv1", "50", 500);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 100, "watermark must not regress");
        assert.equal(store.getSyncState("conv1")?.hwTsMs, 1000, "and neither must its timestamp");

        store.advanceWatermark("conv1", "101", 2000);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 101, "a newer id advances it");

        // A non-numeric id cannot participate in an ordering, so it must be skipped rather than
        // coerced into NaN and compared.
        store.advanceWatermark("conv1", "not-a-number", 9999);
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 101, "a non-numeric id changes nothing");
        assert.equal(store.getSyncState("conv1")?.hwTsMs, 2000);
    });
});

/**
 * THE ARGUMENT-ORDER TRAP. `advanceWatermark(convId, msgId, ...)` takes two strings in a row, so
 * swapping them typechecks perfectly and fails silently — I made exactly this mistake writing the
 * listener call. This pins the contract: the watermark is keyed by CONVERSATION and valued by
 * MESSAGE id, never the reverse.
 */
test("advanceWatermark keys by conversation and values by message id", () => {
    withStore(store => {
        store.advanceWatermark("conv-A", "500", 1000);
        assert.equal(store.getSyncState("conv-A")?.hwMsgId, 500, "keyed by conversation");
        assert.equal(store.getSyncState("500"), undefined, "the message id must NOT become a row key");
    });
});

test("a different phoneId resets the watermark instead of comparing incomparable ids", () => {
    withStore(store => {
        store.advanceWatermark("conv1", "9000", 1000, "phone-A");
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 9000);

        // A re-pair means a whole new id space. A LOWER id under a new phone must take effect —
        // the alternative is suppressing sweeps forever under a stale, meaningless high number.
        store.advanceWatermark("conv1", "12", 2000, "phone-B");
        const st = store.getSyncState("conv1");
        assert.equal(st?.hwMsgId, 12, "a new pairing resets rather than keeping the old high-water");
        assert.equal(st?.phoneId, "phone-B");

        // …and within the new phone, monotonicity resumes.
        store.advanceWatermark("conv1", "11", 3000, "phone-B");
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 12);
    });
});

test("a provider epoch reset clears every conversation's watermark", () => {
    withStore(store => {
        store.advanceWatermark("a", "10", 1, "p1");
        store.advanceWatermark("b", "20", 2, "p1");
        assert.equal(store.clearForProviderEpoch("p2", PROVIDER_EPOCH).syncStatesRemoved, 2);
        assert.deepEqual(store.listSyncStates(), [], "no watermark from the old pairing survives");
    });
});

test("Phase 2 does not touch rcs_cursor — the two tables stay independent", () => {
    withStore(store => {
        // The original bug was conflating "how far back have we walked" with "are we current".
        store.setCursor("conv1", "opaque-cursor", false);
        store.advanceWatermark("conv1", "999", 1000);

        const cur = store.getCursor("conv1");
        assert.equal(cur?.cursor, "opaque-cursor", "forward bookkeeping must not disturb the backfill cursor");
        assert.equal(cur?.backfilledComplete, false, "…including its completion flag");
        assert.equal(store.getSyncState("conv1")?.hwMsgId, 999);
    });
});

/**
 * PIN FOR PHASE 3, from real prod data. Seeding derives watermarks from `rcs_messages`, so a
 * conversation with a live snippet and ZERO stored messages gets NO row at all — not a row with
 * `hw_msg_id = 0`. On the prod copy that is conversations 39 and 208, which are precisely the two
 * the reconciler must repair.
 *
 * So the sweep's "never swept" test must treat a MISSING row and `hw_msg_id === 0` identically.
 * If it only checks `state.hwMsgId === 0` it will read `undefined`, skip, and the two
 * conversations this whole plan exists to recover stay empty forever.
 */
test("a conversation with no stored messages has NO sync_state row (Phase 3 must treat that as never-swept)", () => {
    withStore(store => {
        store.upsertConversation({
            conversationID: "empty-conv",
            type: "RCS",
            name: "Ghost",
            participants: ["+1555"],
            isGroup: false,
            lastMessageSnippet: "a live snippet with nothing stored",
            lastMessageTimestampMs: 5000,
            unread: false
        });
        assert.equal(store.countMessages("empty-conv"), 0);
        assert.equal(
            store.getSyncState("empty-conv"),
            undefined,
            "no row — NOT a row with hwMsgId 0. `state?.hwMsgId === 0` would be false here."
        );
        // The safe predicate Phase 3 must use:
        const st = store.getSyncState("empty-conv");
        assert.equal(!st || st.hwMsgId === 0, true, "missing-or-zero is the never-swept test");
    });
});

test("RcsCacheStore validates core message snapshots before persistence authority", () => {
    withStore(store => {
        const privateCanary = "PRIVATE_RCS_MESSAGE_CANARY_6e7b";
        const valid = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
            ...msg({ messageID: "kept", text: "original", status: "sending" }),
            ...overrides
        });
        const asMessage = (value: unknown): RcsSidecarMessage => value as RcsSidecarMessage;
        const original = asMessage(valid());
        store.upsertMessage(original);

        const assertOriginalUnchanged = (): void => {
            const kept = store.getMessage("kept");
            assert.equal(store.countMessages(), 1);
            assert.equal(kept?.text, "original");
            assert.equal(kept?.status, "sending");
            assert.equal(kept?.senderIsMe, true);
            assert.equal(kept?.timestampMs, 1000);
        };
        const assertInvalid = (value: unknown): void => {
            for (const apply of [
                (candidate: RcsSidecarMessage) => store.upsertMessage(candidate),
                (candidate: RcsSidecarMessage) => store.upsertMessageFromSweep(candidate)
            ]) {
                assert.throws(
                    () => apply(asMessage(value)),
                    error =>
                        error instanceof Error &&
                        error.message === "invalid RCS message snapshot" &&
                        !error.message.includes(privateCanary)
                );
                assertOriginalUnchanged();
            }
        };

        for (const malformed of [
            null,
            [],
            valid({ messageID: "" }),
            valid({ conversationID: "" }),
            valid({ sender: 7 }),
            valid({ senderIsMe: "true" }),
            valid({ text: { privateCanary } }),
            valid({ timestampMs: -1 }),
            valid({ timestampMs: 1.5 }),
            valid({ timestampMs: Number.MAX_SAFE_INTEGER + 1 }),
            valid({ type: "UNKNOWN" }),
            valid({ status: "unknown" }),
            valid({ statusRaw: 7 }),
            valid({ tmpID: 7 }),
            valid({ isOld: 0 }),
            valid({ attachments: {} }),
            valid({ attachments: new Proxy([], {}) })
        ]) {
            assertInvalid(malformed);
        }

        const inherited = Object.create(valid()) as Record<string, unknown>;
        assertInvalid(inherited);

        let knownAccessorReads = 0;
        const knownAccessor = valid();
        Object.defineProperty(knownAccessor, "text", {
            enumerable: true,
            get: () => {
                knownAccessorReads++;
                throw new Error(privateCanary);
            }
        });
        assertInvalid(knownAccessor);
        assert.equal(knownAccessorReads, 0, "known accessors are rejected without evaluation");

        let proxyReads = 0;
        const proxy = new Proxy(valid(), {
            get: () => {
                proxyReads++;
                throw new Error(privateCanary);
            },
            getPrototypeOf: () => {
                proxyReads++;
                throw new Error(privateCanary);
            },
            getOwnPropertyDescriptor: () => {
                proxyReads++;
                throw new Error(privateCanary);
            }
        });
        assertInvalid(proxy);
        assert.equal(proxyReads, 0, "Proxies are rejected before their traps can run");

        let additiveReads = 0;
        const additive = valid({
            messageID: "additive",
            text: "accepted",
            status: "delivered",
            statusRaw: "OUTGOING_DELIVERED"
        });
        Object.defineProperty(additive, "unrelated", {
            enumerable: true,
            get: () => {
                additiveReads++;
                throw new Error(privateCanary);
            }
        });
        store.upsertMessage(asMessage(additive));
        assert.equal(additiveReads, 0, "unrelated additive fields are ignored without evaluation");
        assert.equal(store.getMessage("additive")?.text, "accepted");

        store.upsertMessageFromSweep(asMessage(valid({ status: "delivered", statusRaw: "OUTGOING_DELIVERED" })));
        assert.equal(store.getMessage("kept")?.status, "delivered", "a valid sweep can still advance status");
    });
});

// ---- Phase 3: sweep-side store methods ----

test("upsertMessageFromSweep can never move a message backward", () => {
    withStore(store => {
        // The live stream got there first and we know this message was READ.
        store.upsertMessage(msg({ messageID: "m1", status: "read", statusRaw: "OUTGOING_DISPLAYED", text: "hello" }));

        // A sweep page hands back a staler view — the phone's own history often lags. Applied
        // raw, the user would watch a read receipt disappear during a recovery.
        store.upsertMessageFromSweep(
            msg({ messageID: "m1", status: "sent", statusRaw: "OUTGOING_COMPLETE", text: "hello" })
        );
        const after = store.getMessage("m1");
        assert.equal(after?.status, "read", "status must not regress");
        assert.equal(after?.statusRaw, "OUTGOING_DISPLAYED", "statusRaw must travel WITH status, or the two disagree");

        // Forward movement still works.
        store.upsertMessageFromSweep(
            msg({ messageID: "m1", status: "failed", statusRaw: "OUTGOING_FAILED_GENERIC", text: "hello" })
        );
        assert.equal(store.getMessage("m1")?.status, "failed", "a genuine advance still applies");
    });
});

test("upsertMessageFromSweep never blanks stored text", () => {
    withStore(store => {
        store.upsertMessage(msg({ messageID: "m1", text: "the real content" }));
        store.upsertMessageFromSweep(msg({ messageID: "m1", text: "" }));
        assert.equal(store.getMessage("m1")?.text, "the real content", "empty incoming text must not erase it");

        // But a genuine edit does apply.
        store.upsertMessageFromSweep(msg({ messageID: "m1", text: "edited" }));
        assert.equal(store.getMessage("m1")?.text, "edited");
    });
});

test("upsertMessageFromSweep inserts a brand-new message unchanged", () => {
    withStore(store => {
        const r = store.upsertMessageFromSweep(msg({ messageID: "new1", status: "received", text: "recovered" }));
        assert.equal(r.isNew, true, "a message we never had is the whole point of a sweep");
        assert.equal(store.getMessage("new1")?.text, "recovered");
        assert.equal(store.getMessage("new1")?.status, "received");
    });
});

test("upsertMessageFromSweep keeps the attachment key-merge (a keyless page can't erase a key)", () => {
    withStore(store => {
        store.upsertMessage(
            msg({
                messageID: "m1",
                attachments: [{ mediaID: "a1", mimeType: "image/jpeg", fileName: "p.jpg", decryptionKey: "KEY" }]
            })
        );
        // A sweep page re-reports the attachment with no key — the common case, since media
        // decrypts asynchronously. Delegating to upsertMessage is what preserves the COALESCE.
        store.upsertMessageFromSweep(
            msg({ messageID: "m1", attachments: [{ mediaID: "a1", mimeType: "image/jpeg", fileName: "p.jpg" }] })
        );
        assert.equal(store.getAttachments("m1")[0]?.decryptionKey, "KEY", "the learned key must survive a sweep");
    });
});

test("recordProbe records what the PHONE claims without touching what we HAVE", () => {
    withStore(store => {
        store.advanceWatermark("c1", "100", 1000, "p1");
        store.recordProbe("c1", "500", 9999, "p1");
        const st = store.getSyncState("c1");
        assert.equal(st?.convLatestId, "500", "the phone's claim is recorded");
        assert.equal(st?.convTsMs, 9999);
        assert.equal(
            st?.hwMsgId,
            100,
            "but the watermark is untouched — conflating the two would claim coverage we don't have"
        );
    });
});

test("recordProbe creates a row for a conversation we have never stored a message for", () => {
    withStore(store => {
        // Prod's conversations 39 and 208. Discovery must be able to register them.
        store.recordProbe("39", "750", 1234, "p1");
        const st = store.getSyncState("39");
        assert.equal(st?.convLatestId, "750");
        assert.equal(st?.hwMsgId, 0, "still never swept");
    });
});

test("recordSweep advances the watermark ONLY on a clean outcome", () => {
    withStore(store => {
        store.advanceWatermark("c1", "100", 1000);

        // capped: read a lot, proved nothing about contiguity → watermark frozen.
        store.recordSweep("c1", { outcome: "capped", newMax: 900, now: 5000 });
        assert.equal(store.getSyncState("c1")?.hwMsgId, 100, "capped must not advance the watermark");
        assert.equal(store.getSyncState("c1")?.outcome, "capped");

        // error: same.
        store.recordSweep("c1", {
            outcome: "error",
            newMax: 900,
            now: 6000,
            attempts: 1,
            nextAttemptAt: 6000 + 30_000,
            error: "boom"
        });
        assert.equal(store.getSyncState("c1")?.hwMsgId, 100, "error must not advance the watermark");
        assert.equal(store.getSyncState("c1")?.attempts, 1);
        assert.equal(store.getSyncState("c1")?.lastError, "boom");
        assert.equal(store.getSyncState("c1")?.nextAttemptAt, 36_000);

        // clean: now it may move.
        store.recordSweep("c1", { outcome: "clean", newMax: 900, now: 7000 });
        const st = store.getSyncState("c1");
        assert.equal(st?.hwMsgId, 900, "only a sweep that proved contiguity moves it");
        assert.equal(st?.attempts, 0, "a clean sweep clears the failure ladder");
        assert.equal(st?.lastError, null);
        assert.equal(st?.sweptAt, 7000);
    });
});

test("recordSweep never lowers the watermark, even on a clean sweep of an old page", () => {
    withStore(store => {
        store.advanceWatermark("c1", "900", 1000);
        store.recordSweep("c1", { outcome: "clean", newMax: 100, now: 5000 });
        assert.equal(store.getSyncState("c1")?.hwMsgId, 900, "monotonic in the SQL, not in the caller");
    });
});

test("recordSweep stamps deep_swept_at only for a deep sweep", () => {
    withStore(store => {
        store.recordSweep("c1", { outcome: "clean", newMax: 10, now: 1000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 0, "a shallow sweep must not reset the 24h backstop");

        store.recordSweep("c1", { outcome: "clean", newMax: 20, now: 2000, deep: true });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 2000, "a deep sweep does");

        // …and a later shallow sweep must not clear it.
        store.recordSweep("c1", { outcome: "clean", newMax: 30, now: 3000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 2000, "and it survives later shallow sweeps");
    });
});

test("recordSweep rejects impossible results", () => {
    withStorePath((store, dbPath) => {
        const asResult = (value: unknown): RcsSweepResult => value as RcsSweepResult;
        const refused = { name: "Error", message: "invalid RCS sweep result" };
        store.recordSweep("c1", { outcome: "clean", newMax: 10, newMaxTsMs: 100, deep: true, now: 1000 });
        const before = store.getSyncState("c1");

        // Each result breaks exactly one rule.
        const impossible: unknown[] = [
            // Only a clean sweep may be deep.
            { outcome: "capped", deep: true, now: 2000 },
            { outcome: "error", deep: true, attempts: 1, now: 2000 },
            // A clean sweep leaves nothing to resume and no backoff time.
            { outcome: "clean", gapCursor: "older", now: 2000 },
            { outcome: "clean", nextAttemptAt: 5000, now: 2000 },
            // Clean and capped sweeps carry no failure count and no error.
            { outcome: "clean", attempts: 1, now: 2000 },
            { outcome: "clean", error: "boom", now: 2000 },
            { outcome: "capped", attempts: 1, now: 2000 },
            { outcome: "capped", error: "boom", now: 2000 },
            // A gap cursor is never empty.
            { outcome: "capped", gapCursor: "", now: 2000 },
            // Times, message ids and counts are whole numbers from 0 to Number.MAX_SAFE_INTEGER.
            { outcome: "clean", now: -1 },
            { outcome: "clean", now: 1.5 },
            { outcome: "clean", newMax: -1, now: 2000 },
            { outcome: "clean", newMax: 20, newMaxTsMs: Number.MAX_SAFE_INTEGER + 1, now: 2000 },
            { outcome: "error", attempts: 1, nextAttemptAt: -5, now: 2000 },
            { outcome: "error", attempts: 0.5, now: 2000 },
            // Values the TypeScript types already refuse.
            { outcome: "done", now: 2000 },
            { outcome: "clean" },
            { outcome: "clean", deep: "yes", now: 2000 },
            { outcome: "error", attempts: 1, error: 7, now: 2000 },
            { outcome: "capped", gapCursor: 7, now: 2000 },
            null
        ];
        for (const result of impossible) {
            assert.throws(() => store.recordSweep("c1", asResult(result)), refused, JSON.stringify(result));
        }
        for (const convId of ["", "bad\nid"]) {
            assert.throws(() => store.recordSweep(convId, { outcome: "clean", now: 2000 }), refused);
        }

        assert.deepEqual(store.getSyncState("c1"), before, "a refused result writes nothing");
        // Read the table itself: listSyncStates() leaves out a row whose conv_id is empty.
        const raw = new Database(dbPath, { readonly: true });
        try {
            assert.deepEqual(
                raw.prepare("SELECT conv_id FROM rcs_sync_state").pluck().all(),
                ["c1"],
                "a refused conversation id gets no row"
            );
        } finally {
            raw.close();
        }
    });
});

test("a sweep that may not raise the watermark stores 0 for it on a new row", () => {
    withStore(store => {
        // Only a clean sweep with a newMax above 0 may raise it. On a new row there is no stored
        // watermark to compare with, so the zeros must come from the values recordSweep passes.
        const results: RcsSweepResult[] = [
            { outcome: "capped", newMax: 900, newMaxTsMs: 9000, now: 1000 },
            { outcome: "error", newMax: 900, newMaxTsMs: 9000, attempts: 1, now: 1000 },
            { outcome: "cooldown", newMax: 900, newMaxTsMs: 9000, attempts: 7, now: 1000 },
            { outcome: "clean", newMax: 0, newMaxTsMs: 9000, now: 1000 }
        ];
        results.forEach((result, index) => {
            store.recordSweep(`new-${index}`, result);
            const state = store.getSyncState(`new-${index}`);
            assert.equal(state?.hwMsgId, 0, `${result.outcome}: watermark id`);
            assert.equal(state?.hwTsMs, 0, `${result.outcome}: watermark time`);
        });
    });
});

test("setCursor rejects impossible backfill cursor states", () => {
    withStore(store => {
        const refused = { name: "Error", message: "invalid RCS backfill cursor state" };
        store.setCursor("c1", "resume-here", false);

        // A finished backfill has nothing left to resume.
        assert.throws(() => store.setCursor("c1", "older", true), refused);
        // A cursor is never empty.
        assert.throws(() => store.setCursor("c1", "", false), refused);
        // The id must be one that can name a conversation.
        assert.throws(() => store.setCursor("", null, true), refused);
        assert.throws(() => store.setCursor("bad\nid", null, true), refused);
        // Values the TypeScript types already refuse.
        assert.throws(() => store.setCursor("c1", 7 as unknown as string, false), refused);
        assert.throws(() => store.setCursor("c1", null, "yes" as unknown as boolean), refused);

        assert.deepEqual(
            store.getCursor("c1"),
            { cursor: "resume-here", backfilledComplete: false },
            "a refused state writes nothing"
        );
    });
});

test("legacy RCS metadata receives a full server-time grace window before retention", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-migration-"));
    const dbPath = path.join(dir, "rcs.db");
    let now = 10_000;
    let store: RcsCacheStore | undefined;
    try {
        const legacy = new Database(dbPath);
        legacy.exec(
            `CREATE TABLE rcs_conversations (
                 id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, participants_json TEXT NOT NULL,
                 is_group INTEGER NOT NULL, snippet TEXT, last_ts_ms INTEGER NOT NULL, unread INTEGER NOT NULL
             );
             CREATE TABLE rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );
             INSERT INTO rcs_conversations VALUES ('legacy-conv','RCS','Legacy','[]',0,'old snippet',1,0);
             INSERT INTO rcs_messages VALUES ('legacy-msg','legacy-conv','+1555',0,'old text',1,'RCS','received',NULL,0);`
        );
        legacy.close();

        store = new RcsCacheStore(dbPath, {
            now: () => now,
            retentionMs: 100,
            maxMessages: 10
        });
        const migrated = new Database(dbPath, { readonly: true });
        assert.equal(
            (migrated.prepare("SELECT cached_at_ms value FROM rcs_messages").get() as { value: number }).value,
            10_000
        );
        assert.equal(
            (migrated.prepare("SELECT cached_at_ms value FROM rcs_conversations").get() as { value: number }).value,
            10_000
        );
        migrated.close();

        assert.equal(store.runRetention().messagesRemoved, 0, "migration does not treat DEFAULT 0 as ancient");
        assert.equal(store.getMessage("legacy-msg")?.text, "old text");
        now = 10_101;
        assert.equal(store.runRetention().ageRemoved, 1, "the row expires only after its full grace window");
        assert.equal(store.getMessage("legacy-msg"), undefined);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS unpair cleanup clears every local metadata table and removes canaries from SQLite files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-unpair-clear-"));
    const dbPath = path.join(dir, "rcs.db");
    const unrelatedPath = path.join(dir, "config.db");
    let store: RcsCacheStore | undefined;
    const heldFiles: Array<{ name: string; fd: number; dev: bigint; ino: bigint }> = [];
    const canaries = [
        "UNPAIR_CONVERSATION_CANARY",
        "UNPAIR_MESSAGE_TEXT_CANARY",
        "UNPAIR_ATTACHMENT_KEY_CANARY",
        "UNPAIR_REACTION_CANARY",
        "UNPAIR_CURSOR_CANARY",
        "UNPAIR_PHONE_ID_CANARY"
    ];
    const sqliteFiles = (): string[] =>
        fs.readdirSync(dir).filter(name => name === "rcs.db" || name === "rcs.db-wal" || name === "rcs.db-shm");
    try {
        fs.writeFileSync(unrelatedPath, "UNRELATED_CONFIG_CANARY", { mode: 0o600 });
        store = new RcsCacheStore(dbPath);
        store.upsertConversation({
            conversationID: "unpair-conv",
            type: "RCS",
            name: "UNPAIR_CONVERSATION_CANARY",
            participants: ["+1555"],
            isGroup: false,
            lastMessageSnippet: "UNPAIR_MESSAGE_TEXT_CANARY",
            lastMessageTimestampMs: 1,
            unread: false
        });
        store.upsertMessage(
            msg({
                messageID: "unpair-message",
                conversationID: "unpair-conv",
                text: "UNPAIR_MESSAGE_TEXT_CANARY",
                attachments: [
                    {
                        mediaID: "unpair-media",
                        mimeType: "image/jpeg",
                        fileName: "unpair.jpg",
                        decryptionKey: "UNPAIR_ATTACHMENT_KEY_CANARY"
                    }
                ]
            })
        );
        store.replaceReactions("unpair-message", [{ sender: "+1555", emoji: "UNPAIR_REACTION_CANARY" }]);
        store.setCursor("unpair-conv", "UNPAIR_CURSOR_CANARY", false);
        store.advanceWatermark("unpair-conv", "123", 1, "UNPAIR_PHONE_ID_CANARY");
        journalLikeOlderBuild(dbPath, "unpair-message");

        const before = Buffer.concat(sqliteFiles().map(name => fs.readFileSync(path.join(dir, name))));
        assert.ok(
            canaries.every(canary => before.includes(Buffer.from(canary))),
            "every scanned canary must be persisted before cleanup so the absence check is meaningful"
        );
        for (const name of sqliteFiles()) {
            const fd = fs.openSync(path.join(dir, name), "r");
            const stats = fs.fstatSync(fd, { bigint: true });
            heldFiles.push({ name, fd, dev: stats.dev, ino: stats.ino });
        }
        assert.deepEqual(
            heldFiles.map(file => file.name).sort(),
            ["rcs.db", "rcs.db-shm", "rcs.db-wal"],
            "the test must hold every old live SQLite inode"
        );
        const oldMain = heldFiles.find(file => file.name === "rcs.db");
        assert.ok(oldMain);

        assert.deepEqual(store.clearForUnpair(), {
            conversationsRemoved: 1,
            messagesRemoved: 1,
            attachmentsRemoved: 1,
            reactionsRemoved: 1,
            journalRowsRemoved: 1,
            cursorsRemoved: 1,
            syncStatesRemoved: 1,
            optionalTablesSkipped: 0
        });
        assert.equal(store.getConversation("unpair-conv"), undefined);
        assert.equal(store.getMessage("unpair-message"), undefined);
        assert.equal(store.getAttachment("unpair-message", "unpair-media"), undefined);
        assert.deepEqual(store.getReactions("unpair-message"), []);
        assert.equal(store.getCursor("unpair-conv"), undefined);
        assert.equal(store.getSyncState("unpair-conv"), undefined);
        assert.deepEqual(readJournalState(dbPath).rows, []);
        assertOlderBuildsCanOpen(dbPath);
        assert.equal(fs.readFileSync(unrelatedPath, "utf8"), "UNRELATED_CONFIG_CANARY");

        for (const file of heldFiles) {
            assert.equal(
                fs.fstatSync(file.fd, { bigint: true }).nlink,
                0n,
                `${file.name}'s old inode must be unlinked`
            );
        }
        const scrubbedOldBytes = Buffer.concat(heldFiles.map(file => fs.readFileSync(file.fd)));
        for (const canary of canaries) {
            assert.equal(
                scrubbedOldBytes.includes(Buffer.from(canary)),
                false,
                `${canary} remained in an unlinked old SQLite inode`
            );
        }
        const newMain = fs.statSync(dbPath, { bigint: true });
        assert.notDeepEqual(
            { dev: newMain.dev, ino: newMain.ino },
            { dev: oldMain.dev, ino: oldMain.ino },
            "the canonical database must name a fresh inode"
        );

        for (const name of sqliteFiles()) {
            const bytes = fs.readFileSync(path.join(dir, name));
            for (const canary of canaries) {
                assert.equal(bytes.includes(Buffer.from(canary)), false, `${canary} remained in ${name}`);
            }
        }
        assert.equal(fs.statSync(`${dbPath}-wal`).size, 0, "explicit cleanup truncates the WAL");
        assert.deepEqual(
            fs.readdirSync(dir).filter(name => name.startsWith(".rcs.db-reset-")),
            [],
            "successful rotation leaves no replacement files"
        );
        for (const name of sqliteFiles()) {
            assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, `${name} remains private`);
        }

        store.upsertMessage(msg({ messageID: "post-unpair-message", text: "fresh pairing" }));
        assert.equal(store.getMessage("post-unpair-message")?.text, "fresh pairing");
    } finally {
        for (const { fd } of heldFiles) fs.closeSync(fd);
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS phone epoch reset cannot merge a new phone into retained identifier-scoped data", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-phone-epoch-"));
    const dbPath = path.join(dir, "rcs.db");
    let now = 1_000;
    let store: RcsCacheStore | undefined;
    const oldAttempt = createRcsAttemptCorrelation("old-temp-guid", "11111111-1111-4111-8111-111111111111", 1);
    try {
        store = new RcsCacheStore(dbPath, { now: () => now, retentionMs: 100 });
        // There is no "unbound" answer: a cache without markers, even an empty one, is "reset-required",
        // so the caller clears the decrypted-media cache before the reset binds it to a pairing.
        assert.equal(store.providerEpochDisposition("phone-A", PROVIDER_EPOCH), "reset-required");
        assert.equal(
            store.providerEpochDisposition("phone-A", PROVIDER_EPOCH),
            "reset-required",
            "observing an empty cache does not bind it before the external media cache is cleared"
        );
        store.upsertConversation({
            conversationID: "shared-conversation",
            type: "RCS",
            name: "Old phone conversation",
            participants: ["old-phone-participant"],
            isGroup: false,
            lastMessageSnippet: "old phone text",
            lastMessageTimestampMs: 1,
            unread: true
        });
        store.upsertMessage(
            msg({
                messageID: "700",
                conversationID: "shared-conversation",
                text: "old phone text",
                tmpID: oldAttempt.wireTmpId,
                phoneID: "phone-A",
                attachments: [
                    {
                        mediaID: "shared-media",
                        mimeType: "image/jpeg",
                        fileName: "old.jpg",
                        decryptionKey: "old-phone-decryption-key"
                    }
                ]
            })
        );
        store.replaceReactions("700", [{ sender: "old-phone-participant", emoji: "old-phone-reaction" }]);
        store.setCursor("shared-conversation", "old-phone-cursor", false);
        store.advanceWatermark("shared-conversation", "700", 1, "phone-A");
        journalLikeOlderBuild(dbPath, "700");

        assert.equal(
            store.providerEpochDisposition("phone-B", PROVIDER_EPOCH),
            "reset-required",
            "an unbound legacy cache with rows cannot be guessed to belong to the observed phone"
        );
        assert.deepEqual(store.getOutboundAttempt("700", "phone-A"), {
            tempGuid: oldAttempt.tempGuid,
            attemptGuid: oldAttempt.attemptGuid,
            clientAttemptGeneration: 1
        });

        assert.deepEqual(store.clearForProviderEpoch("phone-B", PROVIDER_EPOCH), {
            conversationsRemoved: 1,
            messagesRemoved: 1,
            attachmentsRemoved: 1,
            reactionsRemoved: 1,
            journalRowsRemoved: 1,
            cursorsRemoved: 1,
            syncStatesRemoved: 1,
            optionalTablesSkipped: 0
        });
        assert.equal(store.providerEpochDisposition("phone-B", PROVIDER_EPOCH), "current");
        assert.equal(store.providerEpochDisposition("phone-C", PROVIDER_EPOCH), "reset-required");
        assert.equal(store.providerEpochDisposition("phone-B", REPLACEMENT_PROVIDER_EPOCH), "reset-required");
        assert.equal(store.getConversation("shared-conversation"), undefined);
        assert.equal(store.getMessage("700"), undefined);
        assert.equal(store.getAttachment("700", "shared-media"), undefined);
        assert.deepEqual(store.getReactions("700"), []);
        assert.equal(store.getCursor("shared-conversation"), undefined);
        assert.equal(store.getSyncState("shared-conversation"), undefined);
        assert.deepEqual(readJournalState(dbPath).rows, []);
        assertOlderBuildsCanOpen(dbPath);

        now = 10_000;
        store.upsertConversation({
            conversationID: "shared-conversation",
            type: "RCS",
            name: "New phone conversation",
            participants: ["new-phone-participant"],
            isGroup: false,
            lastMessageSnippet: "new phone text",
            lastMessageTimestampMs: 10_000,
            unread: false
        });
        store.upsertMessage(
            msg({
                messageID: "700",
                conversationID: "shared-conversation",
                sender: "new-phone-participant",
                senderIsMe: false,
                text: "new phone text",
                timestampMs: 10_000,
                status: "received",
                statusRaw: "INCOMING_COMPLETE",
                attachments: [
                    {
                        mediaID: "shared-media",
                        mimeType: "image/png",
                        fileName: "new.png"
                    }
                ]
            })
        );
        const replacement = store.getMessage("700");
        assert.equal(replacement?.text, "new phone text");
        assert.equal(replacement?.sender, "new-phone-participant");
        assert.equal(Object.hasOwn(replacement ?? {}, "outboundAttempt"), false);
        assert.deepEqual(store.getReactions("700"), []);
        assert.deepEqual(replacement?.attachments, [
            { mediaID: "shared-media", mimeType: "image/png", fileName: "new.png" }
        ]);

        store.close();
        store = new RcsCacheStore(dbPath, { now: () => now, retentionMs: 100 });
        assert.equal(
            store.providerEpochDisposition("phone-B", PROVIDER_EPOCH),
            "current",
            "the phone epoch survives reopening"
        );
        now = 10_050;
        assert.equal(store.runRetention().messagesRemoved, 0, "the reused id received a fresh retention age");
        assert.equal(store.getMessage("700")?.text, "new phone text");

        store.clearForUnpair();
        assert.equal(
            store.providerEpochDisposition("phone-B", PROVIDER_EPOCH),
            "reset-required",
            "explicit unpair removes the old phone marker without silently binding an empty cache"
        );
        assert.equal(
            store.providerEpochDisposition("phone-B", PROVIDER_EPOCH),
            "reset-required",
            "the disposition check is read-only"
        );
        store.upsertMessage(msg({ messageID: "malformed-epoch-row" }));
        store.close();
        store = undefined;
        const corrupted = new Database(dbPath);
        try {
            assert.deepEqual(
                corrupted.prepare("SELECT k FROM rcs_meta WHERE k IN ('phone_epoch', 'provider_epoch')").all(),
                [],
                "unpair leaves the cache bound to no phone and no pairing"
            );
            corrupted
                .prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('phone_epoch', ?)")
                .run(Buffer.from([0]));
            // A valid provider marker, so only the malformed phone marker can make the answer "reset-required".
            corrupted
                .prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('provider_epoch', ?)")
                .run(PROVIDER_EPOCH);
        } finally {
            corrupted.close();
        }
        store = new RcsCacheStore(dbPath);
        assert.equal(
            store.providerEpochDisposition("phone-D", PROVIDER_EPOCH),
            "reset-required",
            "a malformed marker cannot claim retained logical rows"
        );
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS provider epoch check rejects a malformed or missing provider_epoch marker", () => {
    withStorePath((store, dbPath) => {
        store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
        store.upsertMessage(msg({ messageID: "retained-row" }));
        assert.equal(store.providerEpochDisposition("phone-A", PROVIDER_EPOCH), "current");

        const raw = new Database(dbPath);
        try {
            // The right epoch's bytes, but stored as a BLOB instead of text.
            raw.prepare("UPDATE rcs_meta SET v = ? WHERE k = 'provider_epoch'").run(Buffer.from(PROVIDER_EPOCH));
            assert.equal(
                store.providerEpochDisposition("phone-A", PROVIDER_EPOCH),
                "reset-required",
                "a malformed provider marker cannot claim retained rows"
            );

            // A cache from before provider epochs existed has only the phone marker.
            raw.prepare("DELETE FROM rcs_meta WHERE k = 'provider_epoch'").run();
            assert.equal(
                store.providerEpochDisposition("phone-A", PROVIDER_EPOCH),
                "reset-required",
                "a phone marker without a provider marker cannot claim retained rows"
            );
        } finally {
            raw.close();
        }
    });
});

test("RCS unpair database cleanup rolls every table and cursor back when one delete fails", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-unpair-rollback-"));
    const dbPath = path.join(dir, "rcs.db");
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath);
        store.clearForProviderEpoch("rollback-phone", PROVIDER_EPOCH);
        store.upsertConversation({
            conversationID: "rollback-conv",
            type: "RCS",
            name: "Rollback",
            participants: ["+1555"],
            isGroup: false,
            lastMessageSnippet: "keep",
            lastMessageTimestampMs: 1,
            unread: false
        });
        store.upsertMessage(
            msg({
                messageID: "rollback-message",
                conversationID: "rollback-conv",
                attachments: [
                    {
                        mediaID: "rollback-media",
                        mimeType: "image/jpeg",
                        fileName: "rollback.jpg",
                        decryptionKey: "ROLLBACK_KEY"
                    }
                ]
            })
        );
        store.replaceReactions("rollback-message", [{ sender: "+1555", emoji: "👍" }]);
        store.setCursor("rollback-conv", "rollback-cursor", false);
        store.advanceWatermark("rollback-conv", "123", 1, "rollback-phone");
        journalLikeOlderBuild(dbPath, "rollback-message");
        assert.equal(store.providerEpochDisposition("rollback-phone", PROVIDER_EPOCH), "current");
        store.requirePhoneEpochCleanup();
        assert.equal(store.providerEpochDisposition("rollback-phone", PROVIDER_EPOCH), "reset-required");
        const generationBefore = readJournalState(dbPath).generation;
        const identityBefore = fs.statSync(dbPath, { bigint: true });
        const raw = new Database(dbPath);
        raw.exec(
            `CREATE TRIGGER reject_rcs_unpair_clear
             BEFORE DELETE ON rcs_messages
             BEGIN SELECT RAISE(ABORT, 'unpair cleanup blocked'); END;`
        );
        raw.close();

        const activeStore = store;
        assert.throws(() => activeStore.clearForUnpair(), /unpair cleanup blocked/);
        assert.ok(store.getConversation("rollback-conv"));
        assert.ok(store.getMessage("rollback-message"));
        assert.ok(store.getAttachment("rollback-message", "rollback-media"));
        assert.deepEqual(store.getReactions("rollback-message"), [{ sender: "+1555", emoji: "👍" }]);
        assert.deepEqual(store.getCursor("rollback-conv"), {
            cursor: "rollback-cursor",
            backfilledComplete: false
        });
        assert.equal(store.getSyncState("rollback-conv")?.phoneId, "rollback-phone");
        assert.deepEqual(readJournalState(dbPath), {
            rows: [{ msgId: "rollback-message", seq: 1 }],
            seq: "1",
            generation: generationBefore
        });
        assert.equal(
            store.providerEpochDisposition("rollback-phone", PROVIDER_EPOCH),
            "reset-required",
            "a failed local erase cannot forget the durable cleanup requirement"
        );
        const identityAfter = fs.statSync(dbPath, { bigint: true });
        assert.deepEqual(
            { dev: identityAfter.dev, ino: identityAfter.ino, nlink: identityAfter.nlink },
            { dev: identityBefore.dev, ino: identityBefore.ino, nlink: 1n },
            "logical rollback must happen before any physical file rotation"
        );

        store.upsertMessage(msg({ messageID: "rollback-store-still-open" }));
        assert.ok(store.getMessage("rollback-store-still-open"));
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS unpair cleanup recovers the same store when the atomic database swap fails", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-unpair-rename-failure-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = path.join(fs.realpathSync(dir), "rcs.db");
    const originalRenameSync = fs.renameSync;
    const originalRenameDescriptor = Object.getOwnPropertyDescriptor(fs, "renameSync");
    assert.ok(originalRenameDescriptor);
    let store: RcsCacheStore | undefined;

    try {
        store = new RcsCacheStore(dbPath);
        store.upsertMessage(msg({ messageID: "rename-failure-message", text: "RENAME_FAILURE_SECRET_CANARY" }));
        journalLikeOlderBuild(dbPath, "rename-failure-message");
        const identityBefore = fs.statSync(dbPath, { bigint: true });

        Object.defineProperty(fs, "renameSync", {
            ...originalRenameDescriptor,
            value: ((...args: Parameters<typeof fs.renameSync>) => {
                const source = path.basename(String(args[0]));
                const destination = path.resolve(String(args[1]));
                if (source.startsWith(".rcs.db-reset-") && destination === canonicalDbPath) {
                    throw new Error("injected database rotation failure");
                }
                return Reflect.apply(originalRenameSync, fs, args);
            }) as typeof fs.renameSync
        });

        assert.throws(() => store?.clearForUnpair(), /injected database rotation failure/);
        const identityAfter = fs.statSync(dbPath, { bigint: true });
        assert.deepEqual(
            { dev: identityAfter.dev, ino: identityAfter.ino },
            { dev: identityBefore.dev, ino: identityBefore.ino },
            "a pre-rename failure must retain the scrubbed canonical database"
        );
        assert.equal(store.countMessages(), 0, "the committed logical cleanup remains explicit");
        assert.deepEqual(readJournalState(dbPath).rows, []);
        assertOlderBuildsCanOpen(dbPath);
        const persisted = Buffer.concat(
            fs
                .readdirSync(dir)
                .filter(name => name === "rcs.db" || name === "rcs.db-wal" || name === "rcs.db-shm")
                .map(name => fs.readFileSync(path.join(dir, name)))
        );
        assert.equal(
            persisted.includes(Buffer.from("RENAME_FAILURE_SECRET_CANARY")),
            false,
            "the retained old inode is scrubbed before a pre-rename failure"
        );
        assert.deepEqual(
            fs.readdirSync(dir).filter(name => name.startsWith(".rcs.db-reset-")),
            [],
            "failed replacement files are removed by exact name"
        );

        store.upsertMessage(msg({ messageID: "rename-recovery-message", text: "store recovered" }));
        assert.equal(store.getMessage("rename-recovery-message")?.text, "store recovered");
    } finally {
        Object.defineProperty(fs, "renameSync", originalRenameDescriptor);
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS unpair cleanup recovers when an error follows the completed atomic swap", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-unpair-post-rename-failure-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = path.join(fs.realpathSync(dir), "rcs.db");
    const originalRenameSync = fs.renameSync;
    const originalRenameDescriptor = Object.getOwnPropertyDescriptor(fs, "renameSync");
    assert.ok(originalRenameDescriptor);
    let store: RcsCacheStore | undefined;
    let renameCompleted = false;

    try {
        store = new RcsCacheStore(dbPath);
        store.upsertMessage(msg({ messageID: "post-rename-failure-message", text: "POST_RENAME_SECRET_CANARY" }));
        journalLikeOlderBuild(dbPath, "post-rename-failure-message");
        const identityBefore = fs.statSync(dbPath, { bigint: true });

        Object.defineProperty(fs, "renameSync", {
            ...originalRenameDescriptor,
            value: ((...args: Parameters<typeof fs.renameSync>) => {
                const source = path.basename(String(args[0]));
                const destination = path.resolve(String(args[1]));
                const result = Reflect.apply(originalRenameSync, fs, args);
                if (source.startsWith(".rcs.db-reset-") && destination === canonicalDbPath) {
                    renameCompleted = true;
                    throw new Error("injected post-rename verification failure");
                }
                return result;
            }) as typeof fs.renameSync
        });

        assert.throws(() => store?.clearForUnpair(), /injected post-rename verification failure/);
        assert.equal(renameCompleted, true, "the injected error occurs only after the real rename");
        const identityAfter = fs.statSync(dbPath, { bigint: true });
        assert.notDeepEqual(
            { dev: identityAfter.dev, ino: identityAfter.ino },
            { dev: identityBefore.dev, ino: identityBefore.ino },
            "recovery must reopen the fresh canonical database after an ambiguous rename result"
        );
        assert.equal(store.countMessages(), 0);
        assert.deepEqual(readJournalState(dbPath).rows, []);
        assertOlderBuildsCanOpen(dbPath);
        assert.deepEqual(
            fs.readdirSync(dir).filter(name => name.startsWith(".rcs.db-reset-")),
            []
        );
        const persisted = Buffer.concat(
            fs
                .readdirSync(dir)
                .filter(name => name === "rcs.db" || name === "rcs.db-wal" || name === "rcs.db-shm")
                .map(name => fs.readFileSync(path.join(dir, name)))
        );
        assert.equal(persisted.includes(Buffer.from("POST_RENAME_SECRET_CANARY")), false);

        store.upsertMessage(msg({ messageID: "post-rename-recovery", text: "store recovered" }));
        assert.equal(store.getMessage("post-rename-recovery")?.text, "store recovered");
    } finally {
        Object.defineProperty(fs, "renameSync", originalRenameDescriptor);
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "RCS retention reports persistent immediate-write contention as a contained failure",
    { concurrency: false },
    () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-busy-"));
        const dbPath = path.join(dir, "rcs.db");
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        const nativePrototype = nativeDatabasePrototype();
        const originalTransaction = nativePrototype.transaction;
        const busyError = new Database.SqliteError("database is locked", "SQLITE_BUSY");
        let immediateCalls = 0;
        let store: RcsCacheStore | undefined;

        nativePrototype.transaction = function (this: Database.Database, fn: (...args: unknown[]) => unknown) {
            const transaction = Reflect.apply(originalTransaction, this, [fn]) as (...args: unknown[]) => unknown;
            if (this.name !== canonicalDbPath) return transaction as never;
            return wrapTransaction(transaction, (mode, invoke) => {
                if (mode === "immediate") {
                    immediateCalls += 1;
                    if (immediateCalls > 1) throw busyError;
                }
                return invoke();
            }) as never;
        } as Database.Database["transaction"];

        try {
            store = new RcsCacheStore(dbPath);
            assert.deepEqual(store.runRetention(), {
                ageRemoved: 0,
                countRemoved: 0,
                messagesRemoved: 0,
                dependentRowsRemoved: 0,
                conversationsRemoved: 0,
                remainingMessages: 0,
                failed: true,
                optionalTablesSkipped: 0
            });
            assert.equal(immediateCalls, 2, "startup and retention each reserve the write lock up front");
        } finally {
            nativePrototype.transaction = originalTransaction;
            store?.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("RCS retention applies strict age then count limits and removes sensitive dependent rows", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-"));
    const dbPath = path.join(dir, "rcs.db");
    let now = 100;
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath, {
            now: () => now,
            retentionMs: 200,
            maxMessages: 2
        });
        const activeStore = store;
        const insert = (id: string, cachedAt: number, text: string): void => {
            now = cachedAt;
            activeStore.upsertMessage(
                msg({
                    messageID: id,
                    text,
                    timestampMs: cachedAt,
                    attachments: [
                        {
                            mediaID: `media-${id}`,
                            mimeType: "image/jpeg",
                            fileName: `${id}.jpg`,
                            decryptionKey: `KEY_${id}_RETENTION_CANARY`
                        }
                    ]
                })
            );
            activeStore.replaceReactions(id, [{ sender: "+1555", emoji: "👍" }]);
            journalLikeOlderBuild(dbPath, id);
        };
        insert("m1", 100, "DB_RETENTION_CANARY_M1");
        insert("m2", 200, "DB_RETENTION_CANARY_M2");
        insert("m3", 300, "keep three");
        insert("m4", 400, "keep four");
        store.setCursor("conv1", "opaque-backfill", false);
        store.advanceWatermark("conv1", "4", 400, "phone-1");

        now = 100;
        store.upsertConversation({
            conversationID: "old-empty",
            type: "RCS",
            name: "Old Empty",
            participants: ["+100"],
            isGroup: false,
            lastMessageSnippet: "old",
            lastMessageTimestampMs: 1,
            unread: false
        });
        now = 200;
        store.upsertConversation({
            conversationID: "cutoff-empty",
            type: "RCS",
            name: "Cutoff Empty",
            participants: ["+200"],
            isGroup: false,
            lastMessageSnippet: "boundary",
            lastMessageTimestampMs: 2,
            unread: false
        });

        // A duplicate at a much later time must not refresh first-receipt retention.
        now = 400;
        store.upsertMessage(msg({ messageID: "m1", status: "delivered", text: "DB_RETENTION_CANARY_M1" }));
        const generationBefore = readJournalState(dbPath).generation;
        const result = store.runRetention();
        assert.deepEqual(result, {
            ageRemoved: 1,
            countRemoved: 1,
            messagesRemoved: 2,
            dependentRowsRemoved: 6,
            conversationsRemoved: 1,
            remainingMessages: 2,
            failed: false,
            optionalTablesSkipped: 0
        });
        assert.deepEqual(
            store.listMessages("conv1").map(item => item.messageID),
            ["m3", "m4"],
            "m1 is older than the cutoff; m2 is exactly at it but then loses the count tie-break"
        );
        assert.equal(store.getAttachment("m1", "media-m1"), undefined);
        assert.equal(store.getAttachment("m2", "media-m2"), undefined);
        assert.deepEqual(store.getReactions("m1"), []);
        const journal = readJournalState(dbPath);
        assert.equal(journal.generation, generationBefore, "retention keeps the generation");
        assert.equal(journal.seq, "4", "the sequence head remains monotonic across retention");
        assert.deepEqual(journal.rows, [
            { msgId: "m3", seq: 3 },
            { msgId: "m4", seq: 4 }
        ]);
        assert.deepEqual(store.getCursor("conv1"), { cursor: "opaque-backfill", backfilledComplete: false });
        assert.equal(
            store.getSyncState("conv1")?.hwMsgId,
            4,
            "forward state survives to prevent re-fetching expired history"
        );
        assert.equal(store.getConversation("old-empty"), undefined);
        assert.ok(store.getConversation("cutoff-empty"), "an empty conversation exactly at the cutoff survives");

        const stableGeneration = readJournalState(dbPath).generation;
        assert.equal(store.runRetention().messagesRemoved, 0);
        assert.equal(readJournalState(dbPath).generation, stableGeneration, "a no-op pass keeps the generation");

        const persisted = fs
            .readdirSync(dir)
            .filter(name => name === "rcs.db" || name.startsWith("rcs.db-"))
            .map(name => fs.readFileSync(path.join(dir, name)))
            .reduce((all, part) => Buffer.concat([all, part]), Buffer.alloc(0))
            .toString("utf8");
        assert.doesNotMatch(persisted, /DB_RETENTION_CANARY_M[12]|KEY_m[12]_RETENTION_CANARY/);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS retention removes a NULL message identity without disabling the count cap", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-null-id-"));
    const dbPath = path.join(dir, "rcs.db");
    const store = new RcsCacheStore(dbPath, {
        now: () => 1_000,
        retentionMs: 100,
        maxMessages: 1
    });
    try {
        store.upsertMessage(msg({ messageID: "older-valid", timestampMs: 1 }));
        store.upsertMessage(msg({ messageID: "newest-valid", timestampMs: 2 }));
        const raw = new Database(dbPath);
        try {
            raw.prepare(
                `INSERT INTO rcs_messages (
                    id, conv_id, sender, sender_is_me, text, ts_ms, type, status,
                    status_raw, is_mms, cached_at_ms
                 ) VALUES (NULL, 'malformed-conv', '+1555', 0, 'malformed', 0,
                    'RCS', 'received', NULL, 0, 0)`
            ).run();
        } finally {
            raw.close();
        }

        const result = store.runRetention();

        assert.equal(result.failed, false);
        assert.equal(result.ageRemoved, 1, "the malformed identity is removed before scratch selection");
        assert.equal(result.countRemoved, 1, "the remaining valid rows still obey maxMessages");
        assert.equal(result.remainingMessages, 1);
        assert.deepEqual(store.listMessages("conv1").map(message => message.messageID), ["newest-valid"]);
        const verify = new Database(dbPath, { readonly: true });
        try {
            assert.equal(verify.prepare("SELECT COUNT(*) FROM rcs_messages").pluck().get(), 1);
        } finally {
            verify.close();
        }
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS retention truncates the WAL when only an old empty conversation is removed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-conversation-wal-"));
    const dbPath = path.join(dir, "rcs.db");
    const walPath = `${dbPath}-wal`;
    let now = 1;
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath, {
            now: () => now,
            retentionMs: 10,
            maxMessages: 10
        });
        store.upsertConversation({
            conversationID: "old-empty",
            type: "RCS",
            name: "Old Empty",
            participants: ["+100"],
            isGroup: false,
            lastMessageSnippet: "WAL_CONVERSATION_ONLY_CANARY",
            lastMessageTimestampMs: 1,
            unread: false
        });
        assert.ok(fs.statSync(walPath).size > 0, "the setup must leave committed bytes in the WAL");

        now = 12;
        assert.deepEqual(store.runRetention(), {
            ageRemoved: 0,
            countRemoved: 0,
            messagesRemoved: 0,
            dependentRowsRemoved: 0,
            conversationsRemoved: 1,
            remainingMessages: 0,
            failed: false,
            optionalTablesSkipped: 0
        });
        assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("RCS retention rolls back and reports failure when dependent deletion cannot complete", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-failure-"));
    const dbPath = path.join(dir, "rcs.db");
    let now = 1;
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath, {
            now: () => now,
            retentionMs: 10,
            maxMessages: 10
        });
        store.upsertMessage(
            msg({
                messageID: "blocked",
                attachments: [
                    {
                        mediaID: "blocked-media",
                        mimeType: "image/jpeg",
                        fileName: "blocked.jpg",
                        decryptionKey: "blocked-key"
                    }
                ]
            })
        );
        store.replaceReactions("blocked", [{ sender: "+1", emoji: "❤️" }]);
        journalLikeOlderBuild(dbPath, "blocked");
        const generationBefore = readJournalState(dbPath).generation;
        const raw = new Database(dbPath);
        raw.exec(
            `CREATE TRIGGER reject_rcs_retention
             BEFORE DELETE ON rcs_messages
             BEGIN SELECT RAISE(ABORT, 'retention blocked'); END;`
        );
        raw.close();

        now = 12;
        const result = store.runRetention();
        assert.equal(result.failed, true);
        assert.equal(result.messagesRemoved, 0);
        assert.ok(store.getMessage("blocked"), "the transaction kept the message");
        assert.ok(store.getAttachment("blocked", "blocked-media"), "the transaction kept the attachment key");
        assert.deepEqual(store.getReactions("blocked"), [{ sender: "+1", emoji: "❤️" }]);
        const journal = readJournalState(dbPath);
        assert.deepEqual(journal.rows, [{ msgId: "blocked", seq: 1 }]);
        assert.equal(journal.generation, generationBefore);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const RETENTION_DAY_MS = 24 * 60 * 60_000;

test("a message retention removed is not stored again by a sweep", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-expired-"));
    const firstCached = 1_000_000;
    let now = firstCached;
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(path.join(dir, "rcs.db"), { now: () => now });
        for (const id of ["10", "11", "12"]) store.upsertMessage(msg({ messageID: id }));
        now = firstCached + 91 * RETENTION_DAY_MS;
        assert.equal(store.runRetention().ageRemoved, 3);

        // A sweep reads the expired message from the phone again. Retention removed it on
        // purpose, so it must not come back with a fresh retention clock.
        assert.deepEqual(store.upsertMessageFromSweep(msg({ messageID: "10" })), {
            isNew: false,
            changed: false,
            expired: true
        });
        assert.equal(store.getMessage("10"), undefined);
        assert.equal(store.upsertMessageFromSweep(msg({ messageID: "13" })).isNew, true, "a new message still is");

        // Message ids only mean something within one pairing, so unpair forgets the expired ids.
        store.clearForUnpair();
        assert.equal(store.upsertMessageFromSweep(msg({ messageID: "10" })).isNew, true);
        assert.ok(store.getMessage("10"));
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a failed unpair file swap still forgets the expired ids", { concurrency: false }, () => {
    // Unpair empties every table in one transaction and then swaps in a fresh database file. If the
    // swap fails, the emptied old file stays in use, so the expired ids must be emptied in that same
    // transaction. Otherwise sweeps would skip the next pairing's messages that reuse those ids.
    // (Pins the new expired-id cleanup; before this change there were no expired ids to forget.)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-expired-swap-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = path.join(fs.realpathSync(dir), "rcs.db");
    const originalRenameSync = fs.renameSync;
    const originalRenameDescriptor = Object.getOwnPropertyDescriptor(fs, "renameSync");
    assert.ok(originalRenameDescriptor);
    const firstCached = 1_000_000;
    let now = firstCached;
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath, { now: () => now });
        store.upsertMessage(msg({ messageID: "10" }));
        now = firstCached + 91 * RETENTION_DAY_MS;
        assert.equal(store.runRetention().ageRemoved, 1);

        Object.defineProperty(fs, "renameSync", {
            ...originalRenameDescriptor,
            value: ((...args: Parameters<typeof fs.renameSync>) => {
                const source = path.basename(String(args[0]));
                const destination = path.resolve(String(args[1]));
                if (source.startsWith(".rcs.db-reset-") && destination === canonicalDbPath) {
                    throw new Error("injected database rotation failure");
                }
                return Reflect.apply(originalRenameSync, fs, args);
            }) as typeof fs.renameSync
        });
        assert.throws(() => store?.clearForUnpair(), /injected database rotation failure/);
        Object.defineProperty(fs, "renameSync", originalRenameDescriptor);

        assert.equal(store.upsertMessageFromSweep(msg({ messageID: "10" })).isNew, true);
    } finally {
        Object.defineProperty(fs, "renameSync", originalRenameDescriptor);
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the count cap keeps the newest messages by id, not by when they were stored", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-newest-"));
    const firstCached = 1_000_000;
    let now = firstCached;
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(path.join(dir, "rcs.db"), { now: () => now, maxMessages: 3 });
        // A history walk stores old messages AFTER recent ones: 901..903 arrive first, and the
        // walk reaches 1..3 a minute later.
        for (const id of ["901", "902", "903"]) store.upsertMessage(msg({ messageID: id }));
        now = firstCached + 60_000;
        for (const id of ["1", "2", "3"]) store.upsertMessage(msg({ messageID: id }));
        now = firstCached + 61_000;
        assert.equal(store.runRetention().countRemoved, 3);
        const activeStore = store;
        assert.deepEqual(
            ["1", "2", "3", "901", "902", "903"].filter(id => activeStore.getMessage(id) !== undefined),
            ["901", "902", "903"],
            "the newest messages survive the cap"
        );
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the count cap compares ids as numbers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-retention-numeric-"));
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(path.join(dir, "rcs.db"), { now: () => 1_000_000, maxMessages: 1 });
        // Same first-cache time and same timestamp: only the id can decide.
        store.upsertMessage(msg({ messageID: "9" }));
        store.upsertMessage(msg({ messageID: "10" }));
        assert.equal(store.runRetention().countRemoved, 1);
        assert.ok(store.getMessage("10"), "10 is newer than 9, even though '9' sorts after '10' as text");
        assert.equal(store.getMessage("9"), undefined);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---- regressions found by the adversarial review of Phase 3 (all previously shipping bugs) ----

/**
 * THE WATERMARK COULD MOVE BACKWARD.
 *
 * advanceWatermark's re-pair branch tested `stored <> incoming` phone id. The LIVE path passes no
 * phone id (it has none — only the reconciler polls /status), while the reconciler's recordProbe
 * stamps the real one on the same row. So `'p1' <> ''` fired the RESET branch on ordinary live
 * traffic and set the watermark unconditionally, in EITHER direction: probe stamps p1, a live
 * message id 12 arrives, and a watermark of 1600 became 12.
 *
 * An empty phone id means "the caller does not know", never "a different phone".
 */
test("an unknown phone id can never reset or lower the watermark", () => {
    withStore(store => {
        store.advanceWatermark("c1", "1600", 9000); // live path — no phone id
        store.recordProbe("c1", "1600", 9000, "p1"); // discovery stamps the real one
        assert.equal(store.getSyncState("c1")?.phoneId, "p1");

        store.advanceWatermark("c1", "12", 100); // an OLD live message
        assert.equal(store.getSyncState("c1")?.hwMsgId, 1600, "an unknown caller must not reset the watermark");
        assert.equal(store.getSyncState("c1")?.phoneId, "p1", "…nor erase the known phone id");

        // A GENUINE re-pair must still reset — the branch has to remain reachable.
        store.advanceWatermark("c1", "5", 50, "p2");
        const st = store.getSyncState("c1");
        assert.equal(st?.hwMsgId, 5, "a different KNOWN phone is a new id space and does reset");
        assert.equal(st?.phoneId, "p2");
    });
});

/**
 * `capped` WAS A FIXPOINT. The watermark deliberately does not advance on capped, so every input
 * to the gate was identical next tick and the same full-cost walk re-issued forever — and because
 * a capped conversation never leaves the never-swept ordering class, it held a sweep slot
 * indefinitely and starved every other conversation.
 */
test("a capped sweep stores a resume cursor and a backoff; a clean sweep clears them", () => {
    withStore(store => {
        store.recordSweep("c1", {
            outcome: "capped",
            newMax: 900,
            now: 2000,
            nextAttemptAt: 2000 + 300_000,
            gapCursor: "resume-here"
        });
        const capped = store.getSyncState("c1");
        assert.equal(capped?.gapCursor, "resume-here", "the walk must be able to resume, not restart");
        assert.equal(capped?.nextAttemptAt, 302_000, "…and must not be re-issued on the very next tick");
        assert.equal(capped?.hwMsgId, 0, "the watermark still does not advance on capped");

        store.recordSweep("c1", { outcome: "clean", newMax: 900, newMaxTsMs: 55, now: 3000 });
        assert.equal(store.getSyncState("c1")?.gapCursor, null, "a completed walk clears its resume point");
    });
});

/**
 * hw_ts_ms NEVER ROSE, so the DEGRADED gate (used when the sidecar sends no latestMessageID) was
 * permanently satisfied and the conversation re-swept on every single tick, forever.
 */
test("a clean sweep raises hw_ts_ms alongside the watermark", () => {
    withStore(store => {
        store.recordSweep("c1", { outcome: "clean", newMax: 900, newMaxTsMs: 77_000, now: 1000 });
        assert.equal(store.getSyncState("c1")?.hwTsMs, 77_000, "the degraded gate's only input must move");

        // …and it is monotonic like the id.
        store.recordSweep("c1", { outcome: "clean", newMax: 1000, newMaxTsMs: 5, now: 2000 });
        assert.equal(store.getSyncState("c1")?.hwTsMs, 77_000, "never lowered by a later page with an older ts");
    });
});

/**
 * A stale sweep page could blank a timestamp — re-sorting the message to 1970, which reads as data
 * loss — or blank the sender, or flip senderIsMe so a bubble changed sides.
 */
test("upsertMessageFromSweep guards every field a partial page can degrade", () => {
    withStore(store => {
        store.upsertMessage(
            msg({
                messageID: "m1",
                sender: "+15551234567",
                senderIsMe: true,
                text: "hi",
                timestampMs: 9999,
                status: "read",
                statusRaw: "OUTGOING_DISPLAYED"
            })
        );
        // A partial re-read: no text, no timestamp, no sender, senderIsMe absent, staler status. Its
        // status says neither way (an OUTGOING_ one would make it ours already, in the boundary), so
        // only the store's own guard keeps this message ours.
        store.upsertMessageFromSweep(
            msg({
                messageID: "m1",
                sender: "",
                senderIsMe: false,
                text: "",
                timestampMs: 0,
                status: "sent",
                statusRaw: "STATUS_UNKNOWN"
            })
        );
        const m = store.getMessage("m1");
        assert.equal(m?.timestampMs, 9999, "a blank timestamp must not re-sort the message to 1970");
        assert.equal(m?.sender, "+15551234567", "a blank sender must not erase the stored one");
        assert.equal(m?.senderIsMe, true, "senderIsMe must not flip a bubble to the other side");
        assert.equal(m?.status, "read", "status must not regress");
        assert.equal(m?.text, "hi", "text must not be blanked");
    });
});

test("deep_swept_at is consumed only by a deep sweep that actually completed", () => {
    withStore(store => {
        // A capped deep sweep re-read nothing conclusive; burning the 24h interval on it would
        // disable the interior-hole backstop for a full day.
        store.recordSweep("c1", { outcome: "capped", newMax: 0, deep: false, now: 1000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 0);

        store.recordSweep("c1", { outcome: "clean", newMax: 10, newMaxTsMs: 1, deep: true, now: 2000 });
        assert.equal(store.getSyncState("c1")?.deepSweptAt, 2000, "a completed deep sweep does consume it");
    });
});

test("provider source-ID bounds are enforced before persistence and on persisted attachment reads", () => {
    withStorePath((store, dbPath) => {
        const maximum = "📱".repeat(256);
        const accepted = msg({ messageID: maximum, conversationID: maximum,
            attachments: [{ mediaID: maximum, mimeType: "image/jpeg", fileName: "image.jpg" }] });
        store.upsertMessage(accepted);
        assert.equal(store.getMessage(maximum)?.messageID, maximum);
        assert.equal(store.getAttachment(maximum, maximum)?.mediaID, maximum);
        for (const invalid of ["a".repeat(1_025), "📱".repeat(257), "\ud800", "a\n", "a\0"]) {
            for (const message of [msg({ messageID: invalid }), msg({ conversationID: invalid }),
                msg({ attachments: [{ mediaID: invalid, mimeType: "image/jpeg", fileName: "image.jpg" }] })]) {
                assert.throws(() => store.upsertMessage(message), /invalid RCS message snapshot/);
            }
            assert.throws(() => store.upsertConversation({ conversationID: invalid, type: "RCS", name: "",
                participants: [], isGroup: false, lastMessageSnippet: "", lastMessageTimestampMs: 0, unread: false }),
                /invalid RCS conversation snapshot/);
        }
        const database = new Database(dbPath);
        try { database.prepare("UPDATE rcs_attachments SET media_id = ?").run("a".repeat(1_025)); }
        finally { database.close(); }
        assert.equal(store.getAttachment(maximum, "a".repeat(1_025)), undefined);
        assert.deepEqual(store.getAttachments(maximum), []);
    });
});

test("a paused store refuses conversation writes until it is resumed", () => {
    withStore(store => {
        const conversation = (conversationID: string): RcsSidecarConversation => ({
            conversationID,
            type: "RCS",
            name: "Paused",
            participants: ["+1555"],
            isGroup: false,
            lastMessageSnippet: "",
            lastMessageTimestampMs: 1,
            unread: false
        });
        const paused = /RCS conversation cache writes are paused/;
        store.pauseConversationWrites();
        assert.throws(() => store.upsertConversation(conversation("single")), paused);
        assert.throws(() => store.upsertConversations([conversation("batch")]), paused);
        store.resumeConversationWrites();
        store.upsertConversations([conversation("batch")]);
        assert.equal(store.getConversation("single"), undefined, "the refused write saved nothing");
        assert.equal(store.getConversation("batch")?.name, "Paused");
    });
});

test("upsertConversations refuses a batch with an id that isRcsSourceId refuses and saves none of it", () => {
    withStore(store => {
        const conversation = (conversationID: string, name: string): RcsSidecarConversation => ({
            conversationID,
            type: "RCS",
            name,
            participants: [],
            isGroup: false,
            lastMessageSnippet: "",
            lastMessageTimestampMs: 1,
            unread: false
        });
        // A lone surrogate reaches SQLite as U+FFFD, so without the id check this batch would also
        // overwrite the conversation saved under that look-alike id.
        const lookAlike = `chat${String.fromCharCode(0xfffd)}`;
        store.upsertConversation(conversation(lookAlike, "Saved"));
        for (const badId of ["", `chat${String.fromCharCode(0xd800)}`]) {
            assert.throws(
                () => store.upsertConversations([conversation("batch-first", "First"), conversation(badId, "Bad")]),
                /invalid RCS conversation snapshot/
            );
        }
        assert.equal(store.getConversation("batch-first"), undefined, "a refused batch saves none of its members");
        assert.equal(store.getConversation(lookAlike)?.name, "Saved", "the look-alike conversation is unchanged");
    });
});

test("replaceReactions refuses a message id that isRcsSourceId refuses and deletes no saved reaction", () => {
    withStore(store => {
        // A lone surrogate reaches SQLite as U+FFFD, so without the id check this call would delete
        // the reactions saved under that look-alike id.
        const lookAlike = `message${String.fromCharCode(0xfffd)}`;
        const saved = [{ sender: "+1555", emoji: "x" }];
        store.replaceReactions(lookAlike, saved);
        for (const badId of ["", `message${String.fromCharCode(0xd800)}`]) {
            assert.throws(() => store.replaceReactions(badId, []), /invalid RCS reaction snapshot/);
        }
        assert.deepEqual(store.getReactions(lookAlike), saved);
    });
});

// ---- short tmp ids (Google's own `tmp_` shape) minted for this server's sends ----

const SHORT_ATTEMPT = "33333333-3333-4333-8333-333333333333";
/** rcs_outbound_tmp_ids as [name, type, pk]: Gator 2.0.31's five columns, then the four send-link ones. */
const SHORT_TMP_ID_COLUMNS = [
    ["tmp_id", "TEXT", 1],
    ["provider_epoch", "TEXT", 0],
    ["conv_id", "TEXT", 0],
    ["correlation", "TEXT", 0],
    ["created_at_ms", "INTEGER", 0],
    ["content_key", "TEXT", 0],
    ["media_kind", "TEXT", 0],
    ["link_state", "TEXT", 0],
    ["handed_at_ms", "INTEGER", 0]
];

function withBoundStore(
    fn: (store: RcsCacheStore, dbPath: string) => void,
    options: ConstructorParameters<typeof RcsCacheStore>[1] = {}
): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-tmpid-"));
    const dbPath = path.join(dir, "rcs.db");
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath, options);
        store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
        fn(store, dbPath);
    } finally {
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("a short tmp id echo restores the exact attempt it was minted for", () => {
    withBoundStore(store => {
        const created = createRcsAttemptCorrelation("temp-short", SHORT_ATTEMPT, 3);
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: created.wireTmpId
        });
        assert.ok(isRcsShortTmpId(tmpId), "the wire id has Google's own shape");

        store.upsertMessage(msg({ tmpID: tmpId, phoneID: "phone-A" }));

        const exact = { tempGuid: "temp-short", attemptGuid: SHORT_ATTEMPT, clientAttemptGeneration: 3 };
        assert.deepEqual(store.getOutboundAttempt("m1", "phone-A"), exact);
        assert.deepEqual(store.getMessage("m1")?.outboundAttempt, exact);
    });
});

test("a uuid tmp id echo restores the exact attempt it was minted for, and is counted as echoed", () => {
    withBoundStore(store => {
        const created = createRcsAttemptCorrelation("temp-uuid", SHORT_ATTEMPT, 3);
        const tmpId = store.mintOutboundTmpId(
            { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: created.wireTmpId },
            () => mintRcsOwnTmpId("uuid")
        );
        assert.equal(rcsTmpIdShape(tmpId), "uuid", "the wire id has the native app's shape");
        assert.equal(store.echoedTmpIds, 0);

        store.upsertMessage(msg({ tmpID: tmpId, phoneID: "phone-A" }));

        const exact = { tempGuid: "temp-uuid", attemptGuid: SHORT_ATTEMPT, clientAttemptGeneration: 3 };
        assert.deepEqual(store.getOutboundAttempt("m1", "phone-A"), exact);
        assert.deepEqual(store.getMessage("m1")?.outboundAttempt, exact);
        assert.equal(store.echoedTmpIds, 1, "Google's copy carried the id we minted");
        assert.equal(store.lastEchoedTmpIdShape, "uuid");
        assert.equal(store.linkedCopies, 1, "an echo counts as a linked copy too");

        // A second frame of the same message is not another echo.
        store.upsertMessage(msg({ tmpID: tmpId, phoneID: "phone-A" }));
        assert.equal(store.echoedTmpIds, 1);
    });
});

test("a uuid tmp id this server never minted links nothing and counts no echo", () => {
    withBoundStore(store => {
        store.upsertMessage(msg({ tmpID: mintRcsOwnTmpId("uuid"), phoneID: "phone-A" }));
        assert.equal(store.getOutboundAttempt("m1", "phone-A"), undefined);
        assert.equal(store.echoedTmpIds, 0);
        assert.equal(store.lastEchoedTmpIdShape, undefined);
    });
});

test("a short tmp id resolves only in the conversation and pairing it was minted for", () => {
    withBoundStore((store, dbPath) => {
        const created = createRcsAttemptCorrelation("temp-scoped", SHORT_ATTEMPT, 1);
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: created.wireTmpId
        });
        assert.ok(isRcsShortTmpId(tmpId));
        store.upsertMessage(msg({ messageID: "m-other-conv", conversationID: "conv2", tmpID: tmpId, phoneID: "phone-A" }));
        assert.equal(store.getOutboundAttempt("m-other-conv", "phone-A"), undefined);
        store.upsertMessage(msg({ messageID: "m-same-conv", tmpID: tmpId, phoneID: "phone-A" }));
        assert.equal(
            store.getOutboundAttempt("m-same-conv", "phone-A")?.attemptGuid,
            SHORT_ATTEMPT,
            "it does resolve in its own conversation"
        );

        // A row an older build left behind after an unpair carries the old pairing.
        const raw = new Database(dbPath);
        try {
            raw.prepare(
                `INSERT INTO rcs_outbound_tmp_ids (tmp_id, provider_epoch, conv_id, correlation, created_at_ms)
                 VALUES ('tmp_000000000042', ?, 'conv1', ?, 1)`
            ).run(REPLACEMENT_PROVIDER_EPOCH, created.wireTmpId);
        } finally {
            raw.close();
        }
        store.upsertMessage(msg({ messageID: "m-stale", tmpID: "tmp_000000000042", phoneID: "phone-A" }));
        assert.equal(store.getOutboundAttempt("m-stale", "phone-A"), undefined);
    });
});

test("short tmp ids are minted only for the pairing the cache is bound to, and never reused", () => {
    withStore(store => {
        const created = createRcsAttemptCorrelation("temp-unbound", SHORT_ATTEMPT, 1);
        assert.equal(
            store.mintOutboundTmpId({ providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: created.wireTmpId }),
            undefined,
            "an unbound cache mints nothing"
        );
    });
    withBoundStore(store => {
        const created = createRcsAttemptCorrelation("temp-bound", SHORT_ATTEMPT, 1);
        assert.equal(
            store.mintOutboundTmpId({
                providerEpoch: REPLACEMENT_PROVIDER_EPOCH,
                conversationId: "conv1",
                correlation: created.wireTmpId
            }),
            undefined,
            "another pairing mints nothing"
        );
        assert.equal(
            store.mintOutboundTmpId({ providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: "not-an-envelope" }),
            undefined,
            "only a real attempt envelope is kept"
        );
        const ids = ["tmp_000000000001", "tmp_000000000001", "tmp_000000000002"];
        const first = store.mintOutboundTmpId(
            { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: created.wireTmpId },
            () => ids.shift()!
        );
        const second = store.mintOutboundTmpId(
            { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation: created.wireTmpId },
            () => ids.shift()!
        );
        assert.equal(first, "tmp_000000000001");
        assert.equal(second, "tmp_000000000002", "a taken id is never handed out twice");
    });
});

test("retention forgets old short tmp ids and keeps their number bounded", () => {
    const mintAt = (store: RcsCacheStore) => () =>
        store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-retained", SHORT_ATTEMPT, 1).wireTmpId
        });
    const keptIds = (dbPath: string): Set<unknown> => {
        const raw = new Database(dbPath, { readonly: true });
        try {
            return new Set(raw.prepare("SELECT tmp_id FROM rcs_outbound_tmp_ids").pluck().all());
        } finally {
            raw.close();
        }
    };
    // The age rule alone: plenty of room under the cap.
    let clock = 10_000;
    withBoundStore(
        (store, dbPath) => {
            const mint = mintAt(store);
            const tooOld = mint();
            clock = 12_000;
            const recent = mint();
            store.runRetention();
            assert.deepEqual(keptIds(dbPath), new Set([recent]), `older than the window: ${tooOld}`);
        },
        { now: () => clock, retentionMs: 1_000, maxMessages: 100 }
    );
    // The cap alone: nothing is old, and the newest by time survive.
    let tick = 10_000;
    withBoundStore(
        (store, dbPath) => {
            const mint = mintAt(store);
            const ids: Array<string | undefined> = [];
            for (let i = 0; i < 4; i++) {
                tick += 1;
                ids.push(mint());
            }
            store.runRetention();
            assert.deepEqual(keptIds(dbPath), new Set(ids.slice(2)), "the two newest ids survive");
        },
        { now: () => tick, retentionMs: 60_000, maxMessages: 2 }
    );
    // A host clock set back: a future time is pulled back to now, so the id still ages out.
    let clock2 = 100_000;
    withBoundStore(
        (store, dbPath) => {
            const tmpId = mintAt(store)();
            clock2 = 10_000;
            store.runRetention();
            assert.deepEqual(keptIds(dbPath), new Set([tmpId]), "fresh once its time is pulled back");
            clock2 = 20_000;
            store.runRetention();
            assert.deepEqual(keptIds(dbPath), new Set(), "then it ages out like any other");
        },
        { now: () => clock2, retentionMs: 1_000, maxMessages: 100 }
    );
});

test("unpair and a new pairing forget every short tmp id", () => {
    withBoundStore((store, dbPath) => {
        const rowsOnDisk = (): unknown => {
            const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
            try {
                return raw.prepare("SELECT COUNT(*) FROM rcs_outbound_tmp_ids").pluck().get();
            } finally {
                raw.close();
            }
        };
        const created = createRcsAttemptCorrelation("temp-forgotten", SHORT_ATTEMPT, 1);
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: created.wireTmpId
        });
        assert.ok(isRcsShortTmpId(tmpId));
        assert.equal(rowsOnDisk(), 1);
        // Each clear ends in a file swap that alone empties the file, so these counts cannot check the
        // DELETE; the failed-swap test below pins it.
        store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
        assert.equal(rowsOnDisk(), 0, "a new pairing forgets it");
        store.upsertMessage(msg({ tmpID: tmpId, phoneID: "phone-A" }));
        assert.equal(store.getOutboundAttempt("m1", "phone-A"), undefined);

        const again = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: created.wireTmpId
        });
        assert.ok(isRcsShortTmpId(again));
        assert.equal(rowsOnDisk(), 1);
        store.clearForUnpair();
        // No pairing is bound now, so a lookup would find nothing anyway: count the rows (see above).
        assert.equal(rowsOnDisk(), 0, "an unpair forgets it");
        store.upsertMessage(msg({ messageID: "m2", tmpID: again, phoneID: "phone-A" }));
        assert.equal(store.getOutboundAttempt("m2", "phone-A"), undefined);
    });
});

test("an unpair whose database swap fails still forgets every short tmp id", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-tmpid-swap-failure-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = path.join(fs.realpathSync(dir), "rcs.db");
    const originalRenameSync = fs.renameSync;
    const originalRenameDescriptor = Object.getOwnPropertyDescriptor(fs, "renameSync");
    assert.ok(originalRenameDescriptor);
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath);
        store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-swap", SHORT_ATTEMPT, 1).wireTmpId
        });
        assert.ok(isRcsShortTmpId(tmpId));
        Object.defineProperty(fs, "renameSync", {
            ...originalRenameDescriptor,
            value: ((...args: Parameters<typeof fs.renameSync>) => {
                const source = path.basename(String(args[0]));
                const destination = path.resolve(String(args[1]));
                if (source.startsWith(".rcs.db-reset-") && destination === canonicalDbPath) {
                    throw new Error("injected database rotation failure");
                }
                return Reflect.apply(originalRenameSync, fs, args);
            }) as typeof fs.renameSync
        });

        assert.throws(() => store?.clearForUnpair(), /injected database rotation failure/);
        const raw = new Database(dbPath, { readonly: true });
        try {
            assert.equal(
                raw.prepare("SELECT COUNT(*) FROM rcs_outbound_tmp_ids").pluck().get(),
                0,
                "the emptied file that stays in use keeps no short tmp id"
            );
        } finally {
            raw.close();
        }
    } finally {
        Object.defineProperty(fs, "renameSync", originalRenameDescriptor);
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a later exact correlation upgrades only the same send's bare temp id, and counts as a change", () => {
    withStore(store => {
        store.upsertMessage(msg({ tmpID: "temp-exact", phoneID: "phone-A" }));
        assert.deepEqual(store.getOutboundAttempt("m1", "phone-A"), { tempGuid: "temp-exact" });
        const exact = createRcsAttemptCorrelation("temp-exact", SHORT_ATTEMPT, 4);
        assert.deepEqual(
            store.upsertMessage(msg({ tmpID: exact.wireTmpId, phoneID: "phone-A" })),
            { isNew: false, changed: true },
            "the app must hear about the attempt"
        );
        assert.deepEqual(store.getOutboundAttempt("m1", "phone-A"), {
            tempGuid: "temp-exact",
            attemptGuid: SHORT_ATTEMPT,
            clientAttemptGeneration: 4
        });
        const other = createRcsAttemptCorrelation("temp-exact", "44444444-4444-4444-8444-444444444444", 5);
        assert.deepEqual(store.upsertMessage(msg({ tmpID: other.wireTmpId, phoneID: "phone-A" })), {
            isNew: false,
            changed: false
        });
        assert.equal(store.getOutboundAttempt("m1", "phone-A")?.attemptGuid, SHORT_ATTEMPT, "never another exact one");

        store.upsertMessage(msg({ messageID: "m2", tmpID: "temp-first", phoneID: "phone-A" }));
        const unrelated = createRcsAttemptCorrelation("temp-second", SHORT_ATTEMPT, 1);
        store.upsertMessage(msg({ messageID: "m2", tmpID: unrelated.wireTmpId, phoneID: "phone-A" }));
        assert.deepEqual(store.getOutboundAttempt("m2", "phone-A"), { tempGuid: "temp-first" }, "never a different send");

        const v1Attempt = "99999999-9999-4999-8999-999999999999";
        const v1 = createRcsAttemptCorrelation("temp-v1", v1Attempt);
        store.upsertMessage(msg({ messageID: "m3", tmpID: v1.wireTmpId, phoneID: "phone-A" }));
        const v2 = createRcsAttemptCorrelation("temp-v1", SHORT_ATTEMPT, 1);
        store.upsertMessage(msg({ messageID: "m3", tmpID: v2.wireTmpId, phoneID: "phone-A" }));
        assert.equal(store.getOutboundAttempt("m3", "phone-A")?.attemptGuid, v1Attempt, "an envelope with an attempt stays");
    });
});

test("a short tmp id that cannot be looked up never stops a frame from being stored", () => {
    withBoundStore((store, dbPath) => {
        const raw = new Database(dbPath);
        try {
            raw.exec("DROP TABLE rcs_outbound_tmp_ids");
        } finally {
            raw.close();
        }
        assert.doesNotThrow(() => store.upsertMessage(msg({ tmpID: "tmp_000000000055", phoneID: "phone-A" })));
        assert.equal(store.getMessage("m1")?.text, "hi");
        assert.equal(store.getOutboundAttempt("m1", "phone-A"), undefined);
        assert.equal(store.resolveOutboundTmpId("tmp_000000000055", "conv1"), undefined);
    });
});

test("a short tmp id resolves only for a frame from the pairing it was minted in", () => {
    withBoundStore(store => {
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-frame-epoch", SHORT_ATTEMPT, 1).wireTmpId
        });
        store.upsertMessage(msg({ tmpID: tmpId, phoneID: "phone-A", providerEpoch: REPLACEMENT_PROVIDER_EPOCH }));
        assert.equal(store.getOutboundAttempt("m1", "phone-A"), undefined);
        store.upsertMessage(msg({ messageID: "m2", tmpID: tmpId, phoneID: "phone-A", providerEpoch: PROVIDER_EPOCH }));
        assert.equal(store.getOutboundAttempt("m2", "phone-A")?.attemptGuid, SHORT_ATTEMPT);
    });
});

test("a short tmp id echo in a sweep page restores the exact attempt too", () => {
    withBoundStore(store => {
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-sweep", SHORT_ATTEMPT, 2).wireTmpId
        });
        store.upsertMessageFromSweep(msg({ messageID: "500", tmpID: tmpId, phoneID: "phone-A" }));
        assert.deepEqual(store.getOutboundAttempt("500", "phone-A"), {
            tempGuid: "temp-sweep",
            attemptGuid: SHORT_ATTEMPT,
            clientAttemptGeneration: 2
        });
    });
});

test("rcs.db gets the short tmp id table and its index, in a new file and in an upgraded older one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-tmpid-schema-"));
    const newPath = path.join(dir, "new.db");
    const upgradedPath = path.join(dir, "upgraded.db");
    try {
        const legacy = new Database(upgradedPath);
        legacy.exec(
            `CREATE TABLE rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );`
        );
        legacy.close();
        new RcsCacheStore(newPath).close();
        new RcsCacheStore(upgradedPath).close();
        for (const dbPath of [newPath, upgradedPath]) {
            const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
            try {
                assert.deepEqual(
                    (raw.pragma("table_info(rcs_outbound_tmp_ids)") as Array<{ name: string; type: string; pk: number }>).map(
                        column => [column.name, column.type, column.pk]
                    ),
                    SHORT_TMP_ID_COLUMNS,
                    path.basename(dbPath)
                );
                assert.equal(
                    raw
                        .prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'idx_rcs_outbound_tmp_ids_created'")
                        .pluck()
                        .get(),
                    "CREATE INDEX idx_rcs_outbound_tmp_ids_created ON rcs_outbound_tmp_ids (created_at_ms)"
                );
            } finally {
                raw.close();
            }
            assertOlderBuildsCanOpen(dbPath);
            assertRollbackTargetsCanUseTheirTables(dbPath);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---- attachments by part (Google's ActionMessageID) ----

const pic = (mediaID: string, over: Partial<RcsSidecarAttachment> = {}): RcsSidecarAttachment => ({
    mediaID,
    mimeType: "image/jpeg",
    fileName: `${mediaID}.jpg`,
    decryptionKey: `key-${mediaID}`,
    ...over
});

/** [download media id, public media id] for each listed attachment, sorted. */
const listedPictures = (store: RcsCacheStore, messageId = "m1"): Array<[string, string | null]> =>
    store
        .getAttachments(messageId)
        .map((att): [string, string | null] => [att.mediaID, att.publicMediaID ?? null])
        .sort((a, b) => a[0].localeCompare(b[0]));

function partRowCount(dbPath: string): number {
    const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        return raw.prepare("SELECT COUNT(*) FROM rcs_attachment_parts").pluck().get() as number;
    } finally {
        raw.close();
    }
}

test("a part whose media Google replaces stays one attachment, known by its first media id", () => {
    withBoundStore(store => {
        store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] }));
        store.upsertMessage(msg({ status: "sent", attachments: [pic("B", { partID: "p1", sizeBytes: 5 })] }));

        const listed = store.getAttachments("m1");
        assert.equal(listed.length, 1, "one picture, not two");
        assert.equal(listed[0]?.mediaID, "B", "the newest media is the one to download");
        assert.equal(listed[0]?.publicMediaID, "A", "clients keep knowing it by its first media id");
        assert.equal(listed[0]?.decryptionKey, "key-B");
        assert.equal(listed[0]?.sizeBytes, 5);
        assert.deepEqual(store.getMessage("m1")?.attachments, listed);

        assert.equal(store.getAttachment("m1", "A")?.mediaID, "B", "a download by the first id fetches the newest");
        assert.equal(store.getAttachment("m1", "A")?.decryptionKey, "key-B");
        assert.equal(store.getAttachment("m1", "B")?.mediaID, "B");
    });
});

test("the order media arrive in decides the name and the download, not how their ids sort", () => {
    withBoundStore(store => {
        store.upsertMessage(msg({ attachments: [pic("M", { partID: "p1" })] }));
        store.upsertMessage(msg({ attachments: [pic("D", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [["D", "M"]]);
    });
});

test("older media of a part stay hidden, and a replayed older media never takes over downloads", () => {
    withBoundStore(store => {
        for (const id of ["A", "B", "C"]) store.upsertMessage(msg({ attachments: [pic(id, { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [["C", "A"]]);
        // A reconnect replay or a sweep page can name an older media again.
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [["C", "A"]]);
        assert.equal(store.getAttachment("m1", "B")?.mediaID, "C");
    });
});

test("a newer media whose key has not arrived yet does not stop downloads", () => {
    withBoundStore(store => {
        store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] }));
        // Google can send a media id before its key.
        store.upsertMessage(
            msg({ attachments: [{ mediaID: "B", partID: "p1", mimeType: "image/jpeg", fileName: "B.jpg" }] })
        );
        assert.deepEqual(listedPictures(store), [["A", null]], "still the copy that can be downloaded");
        assert.equal(store.getAttachment("m1", "A")?.decryptionKey, "key-A");
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [["B", "A"]], "the newer copy once its key arrives");
        assert.equal(store.getAttachment("m1", "A")?.decryptionKey, "key-B");
    });
});

test("while no media of a part has a key, the newest is the one listed", () => {
    withBoundStore(store => {
        const keyless = (mediaID: string): RcsSidecarAttachment => ({
            mediaID,
            partID: "p1",
            mimeType: "image/jpeg",
            fileName: `${mediaID}.jpg`
        });
        store.upsertMessage(msg({ attachments: [keyless("A")] }));
        store.upsertMessage(msg({ attachments: [keyless("B")] }));
        assert.deepEqual(listedPictures(store), [["B", "A"]]);
    });
});

test("a picture without a part id in the same frame never joins another picture's part", () => {
    withBoundStore(store => {
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" }), pic("C")] }));
        assert.deepEqual(listedPictures(store), [
            ["B", null],
            ["C", null]
        ]);
        assert.equal(store.getAttachment("m1", "C")?.mediaID, "C");
    });
});

test("ties in the seen order resolve the same way every time", () => {
    withBoundStore((store, dbPath) => {
        store.upsertMessage(msg({ attachments: [pic("A"), pic("B")] }));
        const raw = new Database(dbPath);
        try {
            const insert = raw.prepare(
                `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                 VALUES ('m1', ?, 'p1', ?, 1)`
            );
            insert.run("A", PROVIDER_EPOCH);
            insert.run("B", PROVIDER_EPOCH);
        } finally {
            raw.close();
        }
        assert.deepEqual(listedPictures(store), [["B", "A"]], "named by the lowest id, downloaded by the highest");
    });
});

test("a failed part write leaves the parts as they were and still stores the picture", () => {
    withBoundStore((store, dbPath) => {
        store.upsertMessage(msg({ attachments: [pic("Z")] }));
        const raw = new Database(dbPath);
        try {
            raw.exec(`CREATE TRIGGER fail_part_b BEFORE INSERT ON rcs_attachment_parts WHEN NEW.media_id = 'B'
                      BEGIN SELECT RAISE(ABORT, 'injected part failure'); END`);
        } finally {
            raw.close();
        }
        // Z would join first; B's write then fails, so neither part row may stay.
        assert.doesNotThrow(() =>
            store.upsertMessage(msg({ status: "sent", attachments: [pic("B", { partID: "p1" })] }))
        );
        assert.equal(partRowCount(dbPath), 0, "no half-written parts");
        assert.equal(store.getMessage("m1")?.status, "sent", "the frame itself is stored");
        assert.deepEqual(listedPictures(store), [
            ["B", null],
            ["Z", null]
        ]);
    });
});

test("a failure that ends the whole transaction surfaces its own error and stores nothing", () => {
    withBoundStore((store, dbPath) => {
        const raw = new Database(dbPath);
        try {
            raw.exec(`CREATE TRIGGER end_transaction BEFORE INSERT ON rcs_attachment_parts
                      BEGIN SELECT RAISE(ROLLBACK, 'injected transaction failure'); END`);
        } finally {
            raw.close();
        }
        assert.throws(
            () => store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] })),
            /injected transaction failure/
        );
        assert.equal(store.getMessage("m1"), undefined, "nothing of the frame was kept");
    });
});

test("a sweep page records parts too", () => {
    withBoundStore(store => {
        store.upsertMessageFromSweep(msg({ messageID: "500", attachments: [pic("A", { partID: "p1" })] }));
        store.upsertMessageFromSweep(msg({ messageID: "500", attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store, "500"), [["B", "A"]]);
    });
});

test("attachments without a part id are listed as before", () => {
    withBoundStore(store => {
        store.upsertMessage(msg({ attachments: [pic("A"), pic("B")] }));
        assert.deepEqual(listedPictures(store), [
            ["A", null],
            ["B", null]
        ]);
        assert.equal(store.getAttachment("m1", "A")?.mediaID, "A");
    });
});

test("two parts of one message stay two attachments", () => {
    withBoundStore(store => {
        store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" }), pic("C", { partID: "p2" })] }));
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" }), pic("C", { partID: "p2" })] }));
        assert.deepEqual(listedPictures(store), [
            ["B", "A"],
            ["C", null]
        ]);
    });
});

test("a picture stored before parts were known joins the part when the message has one picture", () => {
    withBoundStore(store => {
        // An older build stored the first frame without part ids. (Its id sorts after the new one, so
        // only the seen order, not the id order, can make it the part's first media.)
        store.upsertMessage(msg({ attachments: [pic("Z")] }));
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [["B", "Z"]]);
        assert.equal(store.getAttachment("m1", "Z")?.mediaID, "B");
    });
});

test("no older picture joins a part when it could be a different picture", () => {
    withBoundStore(store => {
        // Two older pictures, one part.
        store.upsertMessage(msg({ attachments: [pic("A"), pic("X")] }));
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [
            ["A", null],
            ["B", null],
            ["X", null]
        ]);

        // One older picture of another type, one part.
        store.upsertMessage(msg({ messageID: "m4", attachments: [pic("P", { mimeType: "image/png" })] }));
        store.upsertMessage(msg({ messageID: "m4", attachments: [pic("Q", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store, "m4"), [
            ["P", null],
            ["Q", null]
        ]);

        // One older picture, two parts.
        store.upsertMessage(msg({ messageID: "m2", attachments: [pic("D")] }));
        store.upsertMessage(
            msg({ messageID: "m2", attachments: [pic("E", { partID: "p1" }), pic("F", { partID: "p2" })] })
        );
        assert.deepEqual(listedPictures(store, "m2"), [
            ["D", null],
            ["E", null],
            ["F", null]
        ]);

        // Parts already known: a picture an older build stored later is not adopted.
        store.upsertMessage(msg({ messageID: "m3", attachments: [pic("G", { partID: "p1" })] }));
        store.upsertMessage(msg({ messageID: "m3", attachments: [pic("Y")] }));
        store.upsertMessage(msg({ messageID: "m3", attachments: [pic("G", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store, "m3"), [
            ["G", null],
            ["Y", null]
        ]);
        store.upsertMessage(msg({ messageID: "m3", attachments: [pic("H", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store, "m3"), [
            ["H", "G"],
            ["Y", null]
        ]);
    });
});

test("parts from another pairing are ignored, and retention removes them and orphans", () => {
    withBoundStore((store, dbPath) => {
        store.upsertMessage(msg({ attachments: [pic("A"), pic("B")] }));
        const raw = new Database(dbPath);
        try {
            const insert = raw.prepare(
                `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                 VALUES (?, ?, ?, ?, ?)`
            );
            insert.run("m1", "A", "p1", REPLACEMENT_PROVIDER_EPOCH, 1);
            insert.run("m1", "B", "p1", REPLACEMENT_PROVIDER_EPOCH, 2);
            insert.run("gone", "Z", "p1", PROVIDER_EPOCH, 1);
        } finally {
            raw.close();
        }
        assert.deepEqual(
            listedPictures(store),
            [
                ["A", null],
                ["B", null]
            ],
            "another pairing's parts are ignored"
        );
        assert.equal(store.getAttachment("m1", "A")?.mediaID, "A");
        store.runRetention();
        assert.equal(partRowCount(dbPath), 0, "other-pairing and orphan rows are gone");

        // A row of another pairing for the same message and media is taken over, part and all.
        const stale = new Database(dbPath);
        try {
            stale
                .prepare(
                    `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                     VALUES ('m2', 'C', 'old-part', ?, 1)`
                )
                .run(REPLACEMENT_PROVIDER_EPOCH);
        } finally {
            stale.close();
        }
        store.upsertMessage(msg({ messageID: "m2", attachments: [pic("C", { partID: "p1" })] }));
        store.upsertMessage(msg({ messageID: "m2", attachments: [pic("D", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store, "m2"), [["D", "C"]]);
    });
});

test("retention and unpair remove a message's parts with it", () => {
    let clock = 10_000;
    withBoundStore(
        (store, dbPath) => {
            store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] }));
            clock += 120_000;
            store.runRetention();
            assert.equal(store.getMessage("m1"), undefined, "the message aged out");
            assert.equal(partRowCount(dbPath), 0, "its parts went with it");

            store.upsertMessage(msg({ messageID: "m2", attachments: [pic("B", { partID: "p1" })] }));
            assert.equal(partRowCount(dbPath), 1);
            store.clearForUnpair();
            assert.equal(partRowCount(dbPath), 0, "unpair forgets every part");
        },
        { now: () => clock, retentionMs: 60_000, maxMessages: 100 }
    );
});

test("an unpair whose database swap fails still forgets every part", { concurrency: false }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-parts-swap-failure-"));
    const dbPath = path.join(dir, "rcs.db");
    const canonicalDbPath = path.join(fs.realpathSync(dir), "rcs.db");
    const originalRenameSync = fs.renameSync;
    const originalRenameDescriptor = Object.getOwnPropertyDescriptor(fs, "renameSync");
    assert.ok(originalRenameDescriptor);
    let store: RcsCacheStore | undefined;
    try {
        store = new RcsCacheStore(dbPath);
        store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
        store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] }));
        assert.equal(partRowCount(dbPath), 1);
        Object.defineProperty(fs, "renameSync", {
            ...originalRenameDescriptor,
            value: ((...args: Parameters<typeof fs.renameSync>) => {
                const source = path.basename(String(args[0]));
                const destination = path.resolve(String(args[1]));
                if (source.startsWith(".rcs.db-reset-") && destination === canonicalDbPath) {
                    throw new Error("injected database rotation failure");
                }
                return Reflect.apply(originalRenameSync, fs, args);
            }) as typeof fs.renameSync
        });

        assert.throws(() => store?.clearForUnpair(), /injected database rotation failure/);
        assert.equal(partRowCount(dbPath), 0, "the emptied file that stays in use keeps no part");
    } finally {
        Object.defineProperty(fs, "renameSync", originalRenameDescriptor);
        store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a parts table that cannot be used never stops a picture from being stored or listed", () => {
    withBoundStore((store, dbPath) => {
        const raw = new Database(dbPath);
        try {
            raw.exec("DROP TABLE rcs_attachment_parts");
        } finally {
            raw.close();
        }
        assert.doesNotThrow(() => store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] })));
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [
            ["A", null],
            ["B", null]
        ]);
        assert.equal(store.getAttachment("m1", "A")?.mediaID, "A");
    });
});

test("a cache bound to no pairing keeps attachments as before", () => {
    withStore(store => {
        store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] }));
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [
            ["A", null],
            ["B", null]
        ]);
    });
});

test("a part id that is not a valid source id is ignored, and the picture is still stored", () => {
    withBoundStore((store, dbPath) => {
        store.upsertMessage(msg({ attachments: [pic("A", { partID: "bad\u0007part" })] }));
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "x".repeat(10_000) })] }));
        assert.deepEqual(listedPictures(store), [
            ["A", null],
            ["B", null]
        ]);
        assert.equal(partRowCount(dbPath), 0, "no part row is written for an invalid part id");
    });
});

test("rcs.db gets the attachment parts table, in a new file and in an upgraded older one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-parts-schema-"));
    const newPath = path.join(dir, "new.db");
    const upgradedPath = path.join(dir, "upgraded.db");
    try {
        const legacy = new Database(upgradedPath);
        legacy.exec(
            `CREATE TABLE rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );`
        );
        legacy.close();
        new RcsCacheStore(newPath).close();
        new RcsCacheStore(upgradedPath).close();
        for (const dbPath of [newPath, upgradedPath]) {
            const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
            try {
                assert.deepEqual(
                    (
                        raw.pragma("table_info(rcs_attachment_parts)") as Array<{
                            name: string;
                            type: string;
                            pk: number;
                        }>
                    ).map(column => [column.name, column.type, column.pk]),
                    [
                        ["message_id", "TEXT", 1],
                        ["media_id", "TEXT", 2],
                        ["part_id", "TEXT", 0],
                        ["provider_epoch", "TEXT", 0],
                        ["first_seen", "INTEGER", 0]
                    ],
                    path.basename(dbPath)
                );
            } finally {
                raw.close();
            }
            assertOlderBuildsCanOpen(dbPath);
            assertRollbackTargetsCanUseTheirTables(dbPath);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a picture the message already had never adopts another stored picture into its part", () => {
    withBoundStore(store => {
        // Two different pictures stored without part ids (an older build, a failed part write, or
        // frames without valid part ids), then a frame naming only one of them, now with its part.
        store.upsertMessage(msg({ attachments: [pic("A"), pic("X")] }));
        store.upsertMessage(msg({ attachments: [pic("A", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [
            ["A", null],
            ["X", null]
        ]);
        assert.equal(store.getAttachment("m1", "X")?.mediaID, "X", "X still downloads its own picture");
    });
});

for (const damage of ["missing", "damaged"] as const) {
    test(`retention still removes aged messages when the attachment parts table is ${damage}`, () => {
        let now = 1_000;
        withBoundStore(
            (store, dbPath) => {
                store.upsertMessage(msg({ messageID: "aged", attachments: [pic("A", { partID: "p1" })] }));
                const raw = new Database(dbPath);
                try {
                    raw.exec("DROP TABLE rcs_attachment_parts");
                    // A table of that name without the columns retention uses.
                    if (damage === "damaged") raw.exec("CREATE TABLE rcs_attachment_parts (unrelated INTEGER)");
                } finally {
                    raw.close();
                }
                now = 2_000;
                const result = store.runRetention();
                assert.equal(result.failed, false, "the rest of the pass completes");
                assert.equal(result.optionalTablesSkipped, 1, "and says a step was skipped");
                assert.equal(result.messagesRemoved, 1);
                assert.equal(store.getMessage("aged"), undefined);
            },
            { now: () => now, retentionMs: 100 }
        );
    });
}

test("an attachment parts retention step that fails part way undoes its own earlier statement", () => {
    withBoundStore((store, dbPath) => {
        const raw = new Database(dbPath);
        try {
            raw.exec("DROP TABLE rcs_attachment_parts");
            // It has message_id, so the orphan delete runs, but not provider_epoch, so the next fails.
            raw.exec("CREATE TABLE rcs_attachment_parts (message_id TEXT)");
            raw.exec("INSERT INTO rcs_attachment_parts (message_id) VALUES ('gone')");
        } finally {
            raw.close();
        }
        assert.equal(store.runRetention().failed, false);
        const check = new Database(dbPath, { readonly: true });
        try {
            assert.equal(
                check.prepare("SELECT COUNT(*) FROM rcs_attachment_parts").pluck().get(),
                1,
                "the orphan delete was undone with the failed step"
            );
        } finally {
            check.close();
        }
    });
});

test("a parts retention failure that ends the whole transaction fails the pass, and nothing of it is kept", () => {
    let now = 1_000;
    withBoundStore(
        (store, dbPath) => {
            store.upsertConversation({
                conversationID: "c-old",
                type: "RCS",
                name: "Old",
                participants: ["+1"],
                isGroup: false,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 1,
                unread: false
            });
            const raw = new Database(dbPath);
            try {
                raw.prepare(
                    `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                     VALUES ('gone', 'A', 'p1', ?, 1)`
                ).run(PROVIDER_EPOCH);
                raw.exec(`CREATE TRIGGER end_retention BEFORE DELETE ON rcs_attachment_parts
                          BEGIN SELECT RAISE(ROLLBACK, 'injected transaction failure'); END`);
            } finally {
                raw.close();
            }
            now = 2_000;
            assert.equal(store.runRetention().failed, true);
            // The aged, empty conversation is pruned after the parts: had the failure been swallowed,
            // that later step would have run outside any transaction and been kept.
            assert.equal(store.getConversation("c-old")?.conversationID, "c-old");
        },
        { now: () => now, retentionMs: 100 }
    );
});

// ---- short tmp ids: failures and rollbacks ----

for (const [table, damage] of [
    ["rcs_outbound_tmp_ids", "missing"],
    ["rcs_outbound_tmp_ids", "damaged"]
] as const) {
    test(`retention still removes aged messages when ${table} is ${damage}`, () => {
        let now = 1_000;
        withBoundStore(
            (store, dbPath) => {
                store.upsertMessage(msg({ messageID: "aged" }));
                const raw = new Database(dbPath);
                try {
                    raw.exec(`DROP TABLE ${table}`);
                    // A table of that name without the columns retention uses.
                    if (damage === "damaged") raw.exec(`CREATE TABLE ${table} (unrelated INTEGER)`);
                } finally {
                    raw.close();
                }
                now = 2_000;
                const result = store.runRetention();
                assert.equal(result.failed, false, "the rest of the pass completes");
                assert.equal(result.optionalTablesSkipped, 1, "and says a step was skipped");
                assert.equal(result.messagesRemoved, 1);
                assert.equal(store.getMessage("aged"), undefined);
            },
            { now: () => now, retentionMs: 100 }
        );
    });
}

test("a short tmp id retention step that fails part way undoes its own earlier statements", () => {
    let now = 1_000;
    withBoundStore(
        (store, dbPath) => {
            const raw = new Database(dbPath);
            try {
                raw.exec("DROP TABLE rcs_outbound_tmp_ids");
                // It has the time column, so the first statements run, but not tmp_id, so the last fails.
                raw.exec("CREATE TABLE rcs_outbound_tmp_ids (created_at_ms INTEGER)");
                raw.exec("INSERT INTO rcs_outbound_tmp_ids (created_at_ms) VALUES (5000)");
            } finally {
                raw.close();
            }
            now = 2_000;
            assert.equal(store.runRetention().failed, false);
            const check = new Database(dbPath, { readonly: true });
            try {
                assert.equal(
                    check.prepare("SELECT created_at_ms FROM rcs_outbound_tmp_ids").pluck().get(),
                    5_000,
                    "the future time pulled back to now was undone with the failed step"
                );
            } finally {
                check.close();
            }
        },
        { now: () => now, retentionMs: 100 }
    );
});

test("a short tmp id retention failure that ends the whole transaction fails the pass, and nothing of it is kept", () => {
    let now = 1_000;
    withBoundStore(
        (store, dbPath) => {
            store.upsertConversation({
                conversationID: "c-old",
                type: "RCS",
                name: "Old",
                participants: ["+1"],
                isGroup: false,
                lastMessageSnippet: "",
                lastMessageTimestampMs: 1,
                unread: false
            });
            const tmpId = store.mintOutboundTmpId({
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "conv1",
                correlation: createRcsAttemptCorrelation("temp-ends-retention", SHORT_ATTEMPT, 1).wireTmpId
            });
            assert.ok(isRcsShortTmpId(tmpId));
            const raw = new Database(dbPath);
            try {
                raw.exec(`CREATE TRIGGER end_retention BEFORE DELETE ON rcs_outbound_tmp_ids
                          BEGIN SELECT RAISE(ROLLBACK, 'injected transaction failure'); END`);
            } finally {
                raw.close();
            }
            now = 2_000;
            assert.equal(store.runRetention().failed, true);
            // The aged, empty conversation is pruned after the short tmp ids: had the failure been
            // swallowed, that later step would have run outside any transaction and been kept.
            assert.equal(store.getConversation("c-old")?.conversationID, "c-old");
        },
        { now: () => now, retentionMs: 100 }
    );
});

test("a short tmp id lookup whose failure ends the upsert's transaction surfaces it, and nothing is stored", () => {
    withBoundStore(store => {
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-lookup-failure", SHORT_ATTEMPT, 1).wireTmpId
        });
        assert.ok(isRcsShortTmpId(tmpId));
        const nativePrototype = nativeDatabasePrototype();
        const originalPrepare = nativePrototype.prepare;
        const failLookup = (endTransaction: boolean) =>
            function (this: Database.Database, source: string) {
                if (source.includes("SELECT correlation FROM rcs_outbound_tmp_ids")) {
                    // Like a disk or memory error after which SQLite has rolled the transaction back.
                    if (endTransaction && this.inTransaction) this.exec("ROLLBACK");
                    throw new Error("injected lookup failure");
                }
                return originalPrepare.call(this, source);
            } as typeof originalPrepare;
        nativePrototype.prepare = failLookup(true);
        try {
            assert.throws(() => store.upsertMessage(msg({ tmpID: tmpId, phoneID: "phone-A" })), /injected lookup failure/);
        } finally {
            nativePrototype.prepare = originalPrepare;
        }
        assert.equal(store.getMessage("m1"), undefined, "nothing of the frame was kept");

        // A failure that leaves the transaction open stays fail-soft: the frame is stored.
        nativePrototype.prepare = failLookup(false);
        try {
            store.upsertMessage(msg({ tmpID: tmpId, phoneID: "phone-A" }));
            assert.equal(store.resolveOutboundTmpId(tmpId, "conv1"), undefined);
        } finally {
            nativePrototype.prepare = originalPrepare;
        }
        assert.equal(store.getMessage("m1")?.text, "hi");
        assert.equal(store.getOutboundAttempt("m1", "phone-A"), undefined);
    });
});

test("a short tmp id an older build saved as the attempt is looked up on the next frame of that send", () => {
    withBoundStore((store, dbPath) => {
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-rolled-back", SHORT_ATTEMPT, 1).wireTmpId
        });
        assert.ok(isRcsShortTmpId(tmpId));
        store.upsertMessage(msg({ phoneID: "phone-A" }));
        store.upsertMessage(msg({ messageID: "m-foreign", phoneID: "phone-A" }));
        // During a rollback an older Gator reads an echoed short id as a plain temp id and saves it.
        const raw = new Database(dbPath);
        try {
            const save = raw.prepare(
                "UPDATE rcs_messages SET outbound_correlation = ?, outbound_correlation_phone_id = 'phone-A' WHERE id = ?"
            );
            save.run(tmpId, "m1");
            // A short id this server never minted, such as one from a send made on the phone.
            save.run("tmp_000000000098", "m-foreign");
        } finally {
            raw.close();
        }
        assert.equal(store.getOutboundAttempt("m1", "phone-A"), undefined, "the saved short id alone names no attempt");

        // Rolled forward: a later frame of the same send, with no tmpID and nothing else new.
        assert.equal(store.upsertMessage(msg({ phoneID: "phone-A" })).changed, true, "the app hears about the attempt");
        assert.equal(store.getOutboundAttempt("m1", "phone-A")?.attemptGuid, SHORT_ATTEMPT);
        assert.equal(store.upsertMessage(msg({ phoneID: "phone-A" })).changed, false, "only once");

        assert.equal(store.upsertMessage(msg({ messageID: "m-foreign", phoneID: "phone-A" })).changed, false);
        assert.equal(store.getOutboundAttempt("m-foreign", "phone-A"), undefined);
    });
});

test("a full picture that arrives after its message is a change the app hears about, once", () => {
    withBoundStore(store => {
        // A large picture's first frames carry only a preview, which gator-rcs does not emit.
        const delivered = { status: "delivered" as const, statusRaw: "OUTGOING_DELIVERED", text: "" };
        assert.deepEqual(store.upsertMessage(msg(delivered)), { isNew: true, changed: false });
        const full = {
            mediaID: "media-full",
            partID: "part-1",
            mimeType: "image/png",
            fileName: "picture.png",
            sizeBytes: 1873422,
            decryptionKey: "S0VZ"
        };

        // Status and text stay the same; only the picture is new.
        assert.deepEqual(store.upsertMessage(msg({ ...delivered, attachments: [full] })), {
            isNew: false,
            changed: true
        });
        assert.deepEqual(
            store.getAttachments("m1").map(att => att.mediaID),
            ["media-full"]
        );
        assert.deepEqual(store.upsertMessage(msg({ ...delivered, attachments: [full] })), {
            isNew: false,
            changed: false
        });
    });
});

test("sends that could not keep a short tmp id are counted in the cache's health", () => {
    withBoundStore((store, dbPath) => {
        const correlation = createRcsAttemptCorrelation("temp-health", SHORT_ATTEMPT, 1).wireTmpId;
        const mint = (fixed?: string) =>
            store.mintOutboundTmpId(
                { providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation },
                fixed === undefined ? undefined : () => fixed
            );
        assert.equal(store.health().detail, "RCS cache database is open");
        // Not counted: a send of a pairing the cache is not bound to, and a send that keeps its id.
        assert.equal(
            store.mintOutboundTmpId({ providerEpoch: REPLACEMENT_PROVIDER_EPOCH, conversationId: "conv1", correlation }),
            undefined
        );
        assert.equal(mint("tmp_000000000011"), "tmp_000000000011");
        assert.equal(store.health().detail, "RCS cache database is open");
        // Counted: a mint that only repeats a taken id, one that gives a malformed id, and a table
        // that cannot be written.
        assert.equal(mint("tmp_000000000011"), undefined);
        assert.equal(mint("not-a-tmp-id"), undefined);
        const raw = new Database(dbPath);
        try {
            raw.exec("DROP TABLE rcs_outbound_tmp_ids");
        } finally {
            raw.close();
        }
        assert.equal(mint(), undefined);
        const health = store.health();
        assert.equal(health.ok, true);
        assert.equal(
            health.detail,
            "RCS cache database is open; 3 RCS sends used the long tmp id because no short one could be kept"
        );
    });
});

// ---- newer tables never stop unpair; guards on stored part rows ----

for (const table of ["rcs_outbound_tmp_ids", "rcs_attachment_parts"] as const) {
    test(`a new pairing and an unpair still clear everything when ${table} cannot be used`, () => {
        withBoundStore((store, dbPath) => {
            const dropTable = (): void => {
                const raw = new Database(dbPath);
                try {
                    raw.exec(`DROP TABLE IF EXISTS ${table}`);
                } finally {
                    raw.close();
                }
            };
            store.upsertMessage(msg());
            assert.equal(store.getMessage("m1")?.text, "hi", "stored before the clear");
            dropTable();
            const newPairing = store.clearForProviderEpoch("phone-A", REPLACEMENT_PROVIDER_EPOCH);
            assert.equal(newPairing.optionalTablesSkipped, 1, "the table that could not be emptied is counted");
            assert.equal(store.getMessage("m1"), undefined);
            store.upsertMessage(msg({ messageID: "m2" }));
            assert.equal(store.getMessage("m2")?.text, "hi", "stored before the unpair");
            dropTable();
            assert.equal(store.clearForUnpair().optionalTablesSkipped, 1);
            assert.equal(store.getMessage("m2"), undefined);
        });
    });
}

test("a clear that skipped a newer table says so once, without ids, and a logging failure never fails it", () => {
    withBoundStore((store, dbPath) => {
        const warnings: string[] = [];
        const logger = { warn: (line: string) => warnings.push(line) };
        reportSkippedClearTables(
            logger,
            "new-pairing",
            store.clearForProviderEpoch("phone-A", REPLACEMENT_PROVIDER_EPOCH)
        );
        assert.deepEqual(warnings, [], "a clear that skipped nothing says nothing");
        const raw = new Database(dbPath);
        try {
            raw.exec("DROP TABLE rcs_attachment_parts");
        } finally {
            raw.close();
        }
        reportSkippedClearTables(logger, "unpair", store.clearForUnpair());
        assert.deepEqual(warnings, ["rcs cache: a newer table could not be emptied; clear=unpair; skipped=1"]);
        const throwing = {
            warn() {
                throw new Error("log sink failed");
            }
        };
        assert.doesNotThrow(() => reportSkippedClearTables(throwing, "unpair", { optionalTablesSkipped: 1 }));
    });
});

test("a failure that ends the clear's whole transaction surfaces, and nothing is cleared", () => {
    withBoundStore((store, dbPath) => {
        store.upsertMessage(msg());
        const tmpId = store.mintOutboundTmpId({
            providerEpoch: PROVIDER_EPOCH,
            conversationId: "conv1",
            correlation: createRcsAttemptCorrelation("temp-clear-ends", SHORT_ATTEMPT, 1).wireTmpId
        });
        assert.ok(isRcsShortTmpId(tmpId));
        const raw = new Database(dbPath);
        try {
            raw.exec(`CREATE TRIGGER end_clear BEFORE DELETE ON rcs_outbound_tmp_ids
                      BEGIN SELECT RAISE(ROLLBACK, 'injected transaction failure'); END`);
        } finally {
            raw.close();
        }
        assert.throws(() => store.clearForUnpair(), /injected transaction failure/);
        assert.equal(store.getMessage("m1")?.text, "hi", "nothing of the clear was kept");
    });
});

test("stored part rows with an invalid part id or no first-seen number never merge pictures", () => {
    withBoundStore((store, dbPath) => {
        store.upsertMessage(msg({ attachments: [pic("A"), pic("B")] }));
        store.upsertMessage(msg({ messageID: "m2", attachments: [pic("C"), pic("D")] }));
        const raw = new Database(dbPath);
        try {
            const insert = raw.prepare(
                `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                 VALUES (?, ?, ?, ?, ?)`
            );
            // A part id the store would never write (it has a control character).
            insert.run("m1", "A", "bad\u0007part", PROVIDER_EPOCH, 1);
            insert.run("m1", "B", "bad\u0007part", PROVIDER_EPOCH, 2);
            insert.run("m2", "C", "p1", PROVIDER_EPOCH, 0);
            insert.run("m2", "D", "p1", PROVIDER_EPOCH, 0);
        } finally {
            raw.close();
        }
        assert.deepEqual(listedPictures(store), [
            ["A", null],
            ["B", null]
        ]);
        assert.deepEqual(listedPictures(store, "m2"), [
            ["C", null],
            ["D", null]
        ]);
        assert.equal(store.getAttachment("m1", "A")?.mediaID, "A");
        assert.equal(store.getAttachment("m2", "C")?.mediaID, "C");
    });
});

test("a stale part row from another pairing never stops a lone older picture from joining a part", () => {
    withBoundStore((store, dbPath) => {
        store.upsertMessage(msg({ attachments: [pic("A")] }));
        const raw = new Database(dbPath);
        try {
            raw.prepare(
                `INSERT INTO rcs_attachment_parts (message_id, media_id, part_id, provider_epoch, first_seen)
                 VALUES ('m1', 'A', 'p-old', ?, 1)`
            ).run(REPLACEMENT_PROVIDER_EPOCH);
        } finally {
            raw.close();
        }
        store.upsertMessage(msg({ attachments: [pic("B", { partID: "p1" })] }));
        assert.deepEqual(listedPictures(store), [["B", "A"]]);
    });
});

test("a live frame never turns a message of ours into an incoming one, and an incoming one stays incoming", () => {
    withStore(store => {
        store.upsertMessage(
            msg({ messageID: "own1", senderIsMe: true, sender: "me", status: "sent", statusRaw: "OUTGOING_COMPLETE" })
        );
        // Later frames without IsMe whose status says neither way, or even incoming (a self-chat could
        // reuse the id for its received side).
        for (const [status, statusRaw] of [
            ["sent", "STATUS_UNKNOWN"],
            ["received", "MESSAGE_DELETED"],
            ["received", "INCOMING_COMPLETE"]
        ] as const) {
            store.upsertMessage(
                msg({ messageID: "own1", senderIsMe: false, sender: "+15551234567", status, statusRaw })
            );
            assert.equal(store.getMessage("own1")?.senderIsMe, true, statusRaw);
        }
        store.upsertMessage(
            msg({
                messageID: "in1",
                senderIsMe: false,
                sender: "+15551234567",
                status: "received",
                statusRaw: "INCOMING_COMPLETE"
            })
        );
        store.upsertMessage(
            msg({
                messageID: "in1",
                senderIsMe: false,
                sender: "+15551234567",
                status: "sent",
                statusRaw: "STATUS_UNKNOWN"
            })
        );
        assert.equal(store.getMessage("in1")?.senderIsMe, false, "a message that was never ours stays incoming");
    });
});

test("a later frame without IsMe still has its short tmp id looked up and its phone kept, for a message of ours", () => {
    withBoundStore(store => {
        store.upsertMessage(
            msg({
                messageID: "own2",
                senderIsMe: true,
                sender: "me",
                phoneID: "phone-A",
                status: "sent",
                statusRaw: "OUTGOING_COMPLETE"
            })
        );
        const correlation = createRcsAttemptCorrelation("temp-guarded", SHORT_ATTEMPT, 1).wireTmpId;
        const tmpId = store.mintOutboundTmpId({ providerEpoch: PROVIDER_EPOCH, conversationId: "conv1", correlation });
        assert.ok(isRcsShortTmpId(tmpId));
        const result = store.upsertMessage(
            msg({
                messageID: "own2",
                senderIsMe: false,
                sender: "+15550100002",
                phoneID: "phone-A",
                tmpID: tmpId,
                status: "sent",
                statusRaw: "STATUS_UNKNOWN"
            })
        );
        assert.equal(result.changed, true, "learning the attempt is a change the app hears about");
        assert.equal(store.getOutboundAttempt("own2", "phone-A")?.attemptGuid, SHORT_ATTEMPT);
        assert.equal(store.getMessage("own2")?.senderIsMe, true);
    });
});

// ---- send records: what each send carried, for linking Google's copy of the message ----

/** The send-link columns of one rcs_outbound_tmp_ids row, read straight from the file. */
function sendRecordRow(dbPath: string, tmpId: string | undefined): Record<string, unknown> | undefined {
    const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        return raw
            .prepare(
                `SELECT content_key AS contentKey, media_kind AS mediaKind, link_state AS linkState,
                        handed_at_ms AS handedAtMs
                 FROM rcs_outbound_tmp_ids WHERE tmp_id = ?`
            )
            .get(tmpId) as Record<string, unknown> | undefined;
    } finally {
        raw.close();
    }
}

/** Mint a short tmp id in conv1 of the bound pairing, recording `content` when given. */
function mintSend(store: RcsCacheStore, content?: RcsSendContent, tempGuid = "temp-record"): string {
    const tmpId = store.mintOutboundTmpId({
        providerEpoch: PROVIDER_EPOCH,
        conversationId: "conv1",
        correlation: createRcsAttemptCorrelation(tempGuid, SHORT_ATTEMPT, 1).wireTmpId,
        ...(content === undefined ? {} : { content })
    });
    assert.ok(isRcsShortTmpId(tmpId));
    return tmpId;
}

test("an rcs.db an older Gator wrote gets the send-link columns once, keeps its rows, and stays usable by that Gator", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-send-link-schema-"));
    const dbPath = path.join(dir, "rcs.db");
    const correlation = createRcsAttemptCorrelation("temp-older-build", SHORT_ATTEMPT, 1).wireTmpId;
    const columnsOnDisk = (): unknown => {
        const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
            return (
                raw.pragma("table_info(rcs_outbound_tmp_ids)") as Array<{ name: string; type: string; pk: number }>
            ).map(column => [column.name, column.type, column.pk]);
        } finally {
            raw.close();
        }
    };
    try {
        // The table as Gator 2.0.31 to 2.0.37 create it, holding a row one of them wrote.
        const legacy = new Database(dbPath);
        legacy.exec(
            `CREATE TABLE rcs_outbound_tmp_ids (
                 tmp_id         TEXT PRIMARY KEY,
                 provider_epoch TEXT    NOT NULL,
                 conv_id        TEXT    NOT NULL,
                 correlation    TEXT    NOT NULL,
                 created_at_ms  INTEGER NOT NULL
             );
             CREATE INDEX idx_rcs_outbound_tmp_ids_created ON rcs_outbound_tmp_ids (created_at_ms);`
        );
        legacy
            .prepare(
                `INSERT INTO rcs_outbound_tmp_ids (tmp_id, provider_epoch, conv_id, correlation, created_at_ms)
                 VALUES ('tmp_000000000036', ?, 'conv1', ?, 36)`
            )
            .run(PROVIDER_EPOCH, correlation);
        legacy.close();

        new RcsCacheStore(dbPath).close();
        assert.deepEqual(columnsOnDisk(), SHORT_TMP_ID_COLUMNS);
        const store = new RcsCacheStore(dbPath);
        try {
            assert.deepEqual(columnsOnDisk(), SHORT_TMP_ID_COLUMNS, "reopening adds nothing");
            assert.deepEqual(
                sendRecordRow(dbPath, "tmp_000000000036"),
                { contentKey: null, mediaKind: null, linkState: null, handedAtMs: null },
                "the older build's row has no state"
            );
            // Opening and closing never give it one.
            store.openOutboundSendRecord("tmp_000000000036");
            store.closeOutboundSendRecord("tmp_000000000036");
            assert.equal(sendRecordRow(dbPath, "tmp_000000000036")?.linkState, null);
            assert.equal(store.unrecordedSends, 0);
        } finally {
            store.close();
        }
        const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
            assert.deepEqual(
                raw
                    .prepare("SELECT tmp_id, provider_epoch, conv_id, correlation, created_at_ms FROM rcs_outbound_tmp_ids")
                    .all(),
                [
                    {
                        tmp_id: "tmp_000000000036",
                        provider_epoch: PROVIDER_EPOCH,
                        conv_id: "conv1",
                        correlation,
                        created_at_ms: 36
                    }
                ]
            );
        } finally {
            raw.close();
        }
        assertOlderBuildsCanOpen(dbPath);
        // An older Gator inserts by column name, so it still writes its rows after a rollback.
        assertRollbackTargetsCanUseTheirTables(dbPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a send's record keeps a fingerprint of its words, never the words; a text opens when minted, a file at its hand-off", () => {
    let now = 50_000;
    withBoundStore(
        (store, dbPath) => {
            const text = mintSend(store, { text: "  Lunch at noon?\r\n" });
            const picture = mintSend(store, { text: "PRIVATE photo note", mimeType: "image/heic" });
            const bare = mintSend(store);
            assert.deepEqual(sendRecordRow(dbPath, text), {
                contentKey: rcsContentKey("Lunch at noon?"),
                mediaKind: "",
                linkState: "open",
                handedAtMs: 50_000
            });
            assert.deepEqual(
                sendRecordRow(dbPath, picture),
                { contentKey: rcsContentKey(""), mediaKind: "image", linkState: "pending", handedAtMs: null },
                "a file's own copy carries no words"
            );
            assert.deepEqual(
                sendRecordRow(dbPath, `${picture}:caption`),
                { contentKey: rcsContentKey("PRIVATE photo note"), mediaKind: "image", linkState: "pending", handedAtMs: null },
                "its caption has a record of its own"
            );
            assert.equal(sendRecordRow(dbPath, `${text}:caption`), undefined, "a text has no caption record");
            assert.deepEqual(
                sendRecordRow(dbPath, bare),
                { contentKey: null, mediaKind: null, linkState: null, handedAtMs: null },
                "without content, a row as Gator 2.0.36 wrote it"
            );
            const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
            try {
                const stored = JSON.stringify(raw.prepare("SELECT * FROM rcs_outbound_tmp_ids").all());
                for (const words of ["Lunch", "noon", "PRIVATE", "photo note"]) {
                    assert.equal(stored.includes(words), false, `the table never holds "${words}"`);
                }
            } finally {
                raw.close();
            }

            now = 51_000;
            store.openOutboundSendRecord(picture);
            assert.deepEqual(sendRecordRow(dbPath, picture), {
                contentKey: rcsContentKey(""),
                mediaKind: "image",
                linkState: "open",
                handedAtMs: 51_000
            });
            assert.deepEqual(
                sendRecordRow(dbPath, `${picture}:caption`),
                {
                    contentKey: rcsContentKey("PRIVATE photo note"),
                    mediaKind: "image",
                    linkState: "open-caption",
                    handedAtMs: 51_000
                },
                "the caption record opens with it, in a state older builds never look for"
            );
            now = 52_000;
            store.openOutboundSendRecord(picture);
            store.openOutboundSendRecord(text);
            store.openOutboundSendRecord(bare);
            assert.equal(sendRecordRow(dbPath, picture)?.handedAtMs, 51_000, "a record opens once");
            assert.equal(sendRecordRow(dbPath, `${picture}:caption`)?.handedAtMs, 51_000);
            assert.equal(sendRecordRow(dbPath, text)?.handedAtMs, 50_000, "a text is never opened again");
            assert.equal(sendRecordRow(dbPath, bare)?.linkState, null);
        },
        { now: () => now }
    );
});

test("closing a failed send's record is final, and never changes a record a copy took", () => {
    withBoundStore((store, dbPath) => {
        const text = mintSend(store, { text: "a" });
        const refused = mintSend(store, { text: "", mimeType: "video/mp4" });
        const handedOver = mintSend(store, { text: "", mimeType: "image/png" });
        const taken = mintSend(store, { text: "b" });
        store.openOutboundSendRecord(handedOver);
        const handedAt = sendRecordRow(dbPath, handedOver)?.handedAtMs;
        // A copy took this one (the message write does that; see the linking tests below).
        const raw = new Database(dbPath);
        try {
            raw.prepare("UPDATE rcs_outbound_tmp_ids SET link_state = 'linked' WHERE tmp_id = ?").run(taken);
        } finally {
            raw.close();
        }

        assert.deepEqual(
            [text, refused, handedOver, taken].map(tmpId => store.closeOutboundSendRecord(tmpId)),
            [false, false, false, true],
            "only closing the record a copy took says a copy took it"
        );
        assert.equal(store.closeOutboundSendRecord(taken), true, "and it says so every time");
        assert.equal(store.closeOutboundSendRecord("tmp_000000000999"), false, "an unknown record");
        assert.equal(sendRecordRow(dbPath, text)?.linkState, "closed");
        assert.equal(sendRecordRow(dbPath, refused)?.linkState, "closed", "a file that failed before its hand-off");
        assert.equal(sendRecordRow(dbPath, handedOver)?.linkState, "closed");
        assert.equal(sendRecordRow(dbPath, handedOver)?.handedAtMs, handedAt);
        assert.equal(sendRecordRow(dbPath, taken)?.linkState, "linked", "a record a copy took stays linked");

        store.openOutboundSendRecord(refused);
        assert.equal(sendRecordRow(dbPath, refused)?.linkState, "closed", "a closed record never opens");
        assert.equal(store.unrecordedSends, 0);
    });
});

test("a send whose record cannot be kept, opened or closed is counted as unrecorded, and never fails", () => {
    withBoundStore((store, dbPath) => {
        assert.equal(store.unrecordedSends, 0);
        const picture = mintSend(store, { text: "", mimeType: "image/png" });
        // A send whose short tmp id could not be kept is not recorded either.
        assert.equal(
            store.mintOutboundTmpId(
                {
                    providerEpoch: PROVIDER_EPOCH,
                    conversationId: "conv1",
                    correlation: createRcsAttemptCorrelation("temp-unkept", SHORT_ATTEMPT, 1).wireTmpId,
                    content: { text: "hi" }
                },
                () => "not-a-tmp-id"
            ),
            undefined
        );
        assert.equal(store.unrecordedSends, 1);
        const raw = new Database(dbPath);
        try {
            raw.exec("DROP TABLE rcs_outbound_tmp_ids");
        } finally {
            raw.close();
        }
        assert.doesNotThrow(() => store.openOutboundSendRecord(picture));
        assert.equal(store.closeOutboundSendRecord(picture), false, "a close that fails never says a copy took it");
        assert.equal(store.unrecordedSends, 3);
        // Ids that are not short tmp ids are never looked at, so never counted.
        store.openOutboundSendRecord("not-a-tmp-id");
        store.closeOutboundSendRecord("");
        assert.equal(store.unrecordedSends, 3);
        assert.equal(
            store.health().detail,
            "RCS cache database is open; 1 RCS send used the long tmp id because no short one could be kept",
            "the health detail still counts only the sends that used the long tmp id"
        );
    });
});

// ---- linking Google's copy of a message to the recorded send it came from ----

/** The server time the sends below are handed to gator-rcs; frames carry phone times near it. */
const HANDED_AT = Date.UTC(2026, 9, 28, 18, 0, 0);
const MINUTE_MS = 60_000;

/** Google's copy of one of our sends as gator-rcs reports it: ours, no tmpID, the paired phone and pairing. */
const copyOf = (over: Partial<RcsSidecarMessage> = {}): RcsSidecarMessage =>
    msg({
        messageID: "m-copy",
        sender: "me",
        text: "Lunch at noon?",
        timestampMs: HANDED_AT + 2_000,
        status: "sent",
        statusRaw: "OUTGOING_COMPLETE",
        phoneID: "phone-A",
        providerEpoch: PROVIDER_EPOCH,
        ...over
    });

/** The app temp id of the send a stored message is linked to, if any. */
const linkedSend = (store: RcsCacheStore, messageID = "m-copy"): string | undefined =>
    store.getOutboundAttempt(messageID, "phone-A")?.tempGuid;

/** Record one send, like the gateway does, in conv1 unless another conversation is named. */
function recordSend(store: RcsCacheStore, content: RcsSendContent, tempGuid: string, conversationId = "conv1"): string {
    const tmpId = store.mintOutboundTmpId({
        providerEpoch: PROVIDER_EPOCH,
        conversationId,
        correlation: createRcsAttemptCorrelation(tempGuid, SHORT_ATTEMPT, 1).wireTmpId,
        content
    });
    assert.ok(isRcsShortTmpId(tmpId));
    return tmpId;
}

/** An open text record for "Lunch at noon?" in conv1 of `providerEpoch`, written straight to the file. */
function insertOpenRecord(dbPath: string, providerEpoch: string): void {
    const raw = new Database(dbPath);
    try {
        raw.prepare(
            `INSERT INTO rcs_outbound_tmp_ids (tmp_id, provider_epoch, conv_id, correlation, created_at_ms,
                 content_key, media_kind, link_state, handed_at_ms)
             VALUES ('tmp_000000000077', ?, 'conv1', ?, ?, ?, '', 'open', ?)`
        ).run(
            providerEpoch,
            createRcsAttemptCorrelation("temp-other", SHORT_ATTEMPT, 1).wireTmpId,
            HANDED_AT,
            rcsContentKey("Lunch at noon?"),
            HANDED_AT
        );
    } finally {
        raw.close();
    }
}

/** A bound store whose clock reads `clock.now`, which starts at HANDED_AT. */
function withLinkingStore(fn: (store: RcsCacheStore, clock: { now: number }, dbPath: string) => void): void {
    const clock = { now: HANDED_AT };
    withBoundStore((store, dbPath) => fn(store, clock, dbPath), { now: () => clock.now });
}

/** How many of our own messages the store counted as linked to their send, and as finding none. */
const linkCounts = (store: RcsCacheStore): { linked: number; unmatched: number } => ({
    linked: store.linkedCopies,
    unmatched: store.unmatchedCopies
});

/**
 * Rewrite a captioned file's records the way Gator 2.0.38 wrote them: the file's record keyed on its
 * caption, and no caption record. Such a record can still be open just after an upgrade, so the
 * rule for a copy without a file that fits both a text's record and a file's is tested with it.
 */
function keyOnCaptionAsGator2038(dbPath: string, tmpId: string, caption: string): void {
    const raw = new Database(dbPath);
    try {
        raw.prepare("UPDATE rcs_outbound_tmp_ids SET content_key = ? WHERE tmp_id = ?").run(rcsContentKey(caption), tmpId);
        raw.prepare("DELETE FROM rcs_outbound_tmp_ids WHERE tmp_id = ?").run(`${tmpId}:caption`);
    } finally {
        raw.close();
    }
}

test("Google's copy of a recorded text links to its send, so the app gets the send's three ids", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const tmpId = recordSend(store, { text: "Lunch at noon?" }, "temp-lunch");
        assert.deepEqual(store.upsertMessage(copyOf()), { isNew: true, changed: false });
        const exact = { tempGuid: "temp-lunch", attemptGuid: SHORT_ATTEMPT, clientAttemptGeneration: 1 };
        assert.deepEqual(store.getOutboundAttempt("m-copy", "phone-A"), exact);
        const stored = store.getMessage("m-copy");
        assert.deepEqual(stored?.outboundAttempt, exact);
        const mapped = mapRcsMessageToMessageV1(stored!, PROVIDER_EPOCH);
        assert.equal(mapped.isFromMe, true);
        assert.equal(mapped.tempGuid, "temp-lunch");
        assert.equal(mapped.attemptGuid, SHORT_ATTEMPT);
        assert.equal(mapped.clientAttemptGeneration, 1);
        assert.equal(sendRecordRow(dbPath, tmpId)?.linkState, "linked");
        // Later frames of the message keep the link.
        store.upsertMessage(copyOf({ status: "delivered", statusRaw: "OUTGOING_DELIVERED" }));
        assert.equal(linkedSend(store), "temp-lunch");
    });
});

test("a frame carrying our own short tmpID still links through its exact lookup, and takes no record by content", () => {
    withLinkingStore((store, clock) => {
        recordSend(store, { text: "Lunch at noon?" }, "temp-first");
        clock.now = HANDED_AT + 1_000;
        const echoed = recordSend(store, { text: "Lunch at noon?" }, "temp-echoed");
        store.upsertMessage(copyOf({ messageID: "m-echo", tmpID: echoed }));
        assert.equal(linkedSend(store, "m-echo"), "temp-echoed", "the send its tmpID names");
        store.upsertMessage(copyOf({ messageID: "m-copy" }));
        assert.equal(linkedSend(store), "temp-first", "the earlier send was left for its own copy");
    });
});

test("a send whose copy carried our own short tmpID is taken, so a look-alike without one never takes it too", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const echoed = recordSend(store, { text: "Lunch at noon?" }, "temp-echoed");
        store.upsertMessage(copyOf({ messageID: "m-echo", tmpID: echoed }));
        assert.equal(linkedSend(store, "m-echo"), "temp-echoed");
        assert.equal(sendRecordRow(dbPath, echoed)?.linkState, "linked");
        // The same words typed on the phone, in the same chat.
        store.upsertMessage(copyOf({ messageID: "m-look-alike" }));
        assert.equal(linkedSend(store, "m-look-alike"), undefined);

        // A record that cannot be marked leaves the copy linked through its tmpID.
        const unmarked = recordSend(store, { text: "On my way" }, "temp-unmarked");
        const raw = new Database(dbPath);
        try {
            raw.exec(`CREATE TRIGGER reject_taking_a_record BEFORE UPDATE OF link_state ON rcs_outbound_tmp_ids
                      WHEN NEW.link_state = 'linked' BEGIN SELECT RAISE(ABORT, 'forced record update failure'); END`);
        } finally {
            raw.close();
        }
        assert.doesNotThrow(() => store.upsertMessage(copyOf({ messageID: "m-unmarked", text: "On my way", tmpID: unmarked })));
        assert.equal(linkedSend(store, "m-unmarked"), "temp-unmarked");
        assert.equal(sendRecordRow(dbPath, unmarked)?.linkState, "open");
    });
});

test("a copy whose words differ only in spaces, line breaks or accent encoding links; other words do not", () => {
    withLinkingStore(store => {
        recordSend(store, { text: "Running late " }, "temp-spaces");
        recordSend(store, { text: "Line one\r\nLine two" }, "temp-lines");
        recordSend(store, { text: "café tomorrow" }, "temp-accent");
        store.upsertMessage(copyOf({ messageID: "m-other", text: "Running later" }));
        store.upsertMessage(copyOf({ messageID: "m-spaces", text: "Running late" }));
        store.upsertMessage(copyOf({ messageID: "m-lines", text: "Line one\nLine two" }));
        store.upsertMessage(copyOf({ messageID: "m-accent", text: "café tomorrow" }));
        assert.equal(linkedSend(store, "m-other"), undefined, "other words never link");
        assert.equal(linkedSend(store, "m-spaces"), "temp-spaces");
        assert.equal(linkedSend(store, "m-lines"), "temp-lines");
        assert.equal(linkedSend(store, "m-accent"), "temp-accent");
    });
});

// Each case breaks one rule for the frame. The record must stay open, so a genuine copy that
// arrives next still takes it.
for (const { name, frame, drop, storedFirst } of [
    {
        name: "someone else's message with a send's status",
        frame: { senderIsMe: false, sender: "+15555550100", statusRaw: "STATUS_UNKNOWN" }
    },
    { name: "a message bbd already stored", storedFirst: true },
    { name: "a frame with a short tmpID this server never minted", frame: { tmpID: "tmp_000000000999" } },
    { name: "a frame with a tmpID of another shape", frame: { tmpID: "sent-from-another-web-session" } },
    { name: "a tombstone of our own message", frame: { status: "received", statusRaw: "MESSAGE_DELETED" } },
    { name: "a frame without the phone's id", drop: "phoneID" as const },
    { name: "a frame from another phone", frame: { phoneID: "phone-B" } },
    { name: "a frame from another pairing", frame: { providerEpoch: REPLACEMENT_PROVIDER_EPOCH } },
    { name: "a frame without a pairing", drop: "providerEpoch" as const },
    { name: "a frame with two files", frame: { attachments: [pic("A"), pic("B")] } },
    { name: "a frame dated 0", frame: { timestampMs: 0 } }
] as Array<{
    name: string;
    frame?: Partial<RcsSidecarMessage>;
    drop?: "phoneID" | "providerEpoch";
    storedFirst?: boolean;
}>) {
    test(`a send's record is never taken by ${name}`, () => {
        withLinkingStore(store => {
            // The same message seen before its send was recorded, as a phone-made message would be.
            if (storedFirst) store.upsertMessage(copyOf());
            const withFile = frame?.attachments !== undefined;
            const tmpId = recordSend(store, { text: "Lunch at noon?", ...(withFile ? { mimeType: "image/jpeg" } : {}) }, "temp-rule");
            store.openOutboundSendRecord(tmpId);
            const refused = copyOf(frame);
            if (drop) delete refused[drop];
            store.upsertMessage(refused);
            assert.equal(store.getMessage("m-copy")?.outboundAttempt, undefined, "the app gets no send's ids");
            store.upsertMessage(copyOf({ messageID: "m-genuine", ...(withFile ? { attachments: [pic("C")] } : {}) }));
            assert.equal(linkedSend(store, "m-genuine"), "temp-rule", "the record stayed open for its copy");
        });
    });
}

// Each case leaves only a record that may not take the copy. The copy then links to a fitting
// record recorded next, so it was a genuine copy.
for (const { name, record, frame } of [
    { name: "a record with other words", record: store => recordSend(store, { text: "Lunch at one?" }, "temp-other") },
    {
        name: "a record of another chat",
        record: store => recordSend(store, { text: "Lunch at noon?" }, "temp-other", "conv2")
    },
    {
        name: "a record of another pairing",
        record: (_store, _clock, dbPath) => insertOpenRecord(dbPath, REPLACEMENT_PROVIDER_EPOCH)
    },
    {
        name: "a closed record (its send failed)",
        record: store => store.closeOutboundSendRecord(recordSend(store, { text: "Lunch at noon?" }, "temp-other"))
    },
    {
        name: "a pending record (a file not yet handed over)",
        record: store => recordSend(store, { text: "Lunch at noon?", mimeType: "image/jpeg" }, "temp-other")
    },
    {
        name: "a record an older Gator wrote (no state)",
        record: store =>
            store.mintOutboundTmpId({
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "conv1",
                correlation: createRcsAttemptCorrelation("temp-other", SHORT_ATTEMPT, 1).wireTmpId
            })
    },
    {
        name: "a text's record, for a copy with a file",
        record: store => recordSend(store, { text: "Lunch at noon?" }, "temp-other"),
        frame: { attachments: [pic("A")] }
    },
    {
        name: "a picture's record, for a copy with a video",
        record: store => {
            store.openOutboundSendRecord(
                recordSend(store, { text: "Lunch at noon?", mimeType: "image/jpeg" }, "temp-other")
            );
        },
        frame: { attachments: [pic("A", { mimeType: "video/mp4", fileName: "A.mp4" })] }
    }
] as Array<{
    name: string;
    record: (store: RcsCacheStore, clock: { now: number }, dbPath: string) => void;
    frame?: Partial<RcsSidecarMessage>;
}>) {
    test(`a copy never takes ${name}`, () => {
        withLinkingStore((store, clock, dbPath) => {
            record(store, clock, dbPath);
            store.upsertMessage(copyOf(frame));
            assert.equal(linkedSend(store), undefined);
            const kind = frame?.attachments?.[0]?.mimeType;
            const fitting = recordSend(store, { text: "Lunch at noon?", ...(kind ? { mimeType: kind } : {}) }, "temp-fit");
            store.openOutboundSendRecord(fitting);
            store.upsertMessage(copyOf({ ...frame, messageID: "m-genuine" }));
            assert.equal(linkedSend(store, "m-genuine"), "temp-fit", "a fitting record does take it");
        });
    });
}

test("a frame of another pairing never links, even to a record an older Gator left from that pairing", () => {
    withLinkingStore((store, _clock, dbPath) => {
        insertOpenRecord(dbPath, REPLACEMENT_PROVIDER_EPOCH);
        store.upsertMessage(copyOf({ providerEpoch: REPLACEMENT_PROVIDER_EPOCH }));
        assert.equal(store.getMessage("m-copy")?.outboundAttempt, undefined);
        assert.equal(sendRecordRow(dbPath, "tmp_000000000077")?.linkState, "open");
    });
});

test("a copy dated 0 never links, even against a server clock near 1970", () => {
    const clock = { now: 60_000 };
    withBoundStore(
        store => {
            recordSend(store, { text: "Lunch at noon?" }, "temp-zero");
            store.upsertMessage(copyOf({ timestampMs: 0 }));
            assert.equal(linkedSend(store), undefined);
            store.upsertMessage(copyOf({ messageID: "m-dated", timestampMs: 61_000 }));
            assert.equal(linkedSend(store, "m-dated"), "temp-zero");
        },
        { now: () => clock.now }
    );
});

test("a copy links up to 30 minutes after its send's hand-off, dated up to 5 minutes before it, and no further", () => {
    for (const [arrivesAt, linked] of [
        [HANDED_AT + 30 * MINUTE_MS + 1, undefined],
        [HANDED_AT + 30 * MINUTE_MS, "temp-late"]
    ] as const) {
        withLinkingStore((store, clock) => {
            recordSend(store, { text: "Lunch at noon?" }, "temp-late");
            clock.now = arrivesAt;
            store.upsertMessage(copyOf({ timestampMs: HANDED_AT + 29 * MINUTE_MS }));
            assert.equal(linkedSend(store), linked, `${arrivesAt - HANDED_AT} ms after the hand-off`);
        });
    }
    withLinkingStore(store => {
        recordSend(store, { text: "Lunch at noon?" }, "temp-early");
        // An identical message sent before this send, read from history, never takes it.
        store.upsertMessage(copyOf({ messageID: "m-too-early", timestampMs: HANDED_AT - 5 * MINUTE_MS - 1 }));
        assert.equal(linkedSend(store, "m-too-early"), undefined);
        store.upsertMessage(copyOf({ messageID: "m-early", timestampMs: HANDED_AT - 5 * MINUTE_MS }));
        assert.equal(linkedSend(store, "m-early"), "temp-early", "a phone clock 5 minutes behind still links");
    });
});

test("a picture's record takes a copy whose file has not arrived, or one of the same kind whatever its size", () => {
    withLinkingStore(store => {
        const first = recordSend(store, { text: "", mimeType: "image/heic" }, "temp-pic-1");
        const second = recordSend(store, { text: "", mimeType: "image/jpeg" }, "temp-pic-2");
        store.openOutboundSendRecord(first);
        store.openOutboundSendRecord(second);
        // A large picture's first copy lists no file; Google re-encodes the other (another type, another size).
        store.upsertMessage(copyOf({ messageID: "m-pic-1", text: "" }));
        store.upsertMessage(
            copyOf({ messageID: "m-pic-2", text: "", attachments: [pic("full", { mimeType: "image/png", sizeBytes: 2_075_000 })] })
        );
        assert.equal(linkedSend(store, "m-pic-1"), "temp-pic-1");
        assert.equal(linkedSend(store, "m-pic-2"), "temp-pic-2");
        // The full picture arriving later keeps the link.
        store.upsertMessage(copyOf({ messageID: "m-pic-1", text: "", attachments: [pic("later")] }));
        assert.equal(linkedSend(store, "m-pic-1"), "temp-pic-1");
    });
});

test("copies take sends in the order they were handed over, each send once", () => {
    withLinkingStore((store, clock) => {
        recordSend(store, { text: "On my way" }, "temp-first");
        clock.now = HANDED_AT + 1_000;
        recordSend(store, { text: "On my way" }, "temp-second");
        store.upsertMessage(copyOf({ messageID: "m-1", text: "On my way" }));
        store.upsertMessage(copyOf({ messageID: "m-2", text: "On my way" }));
        store.upsertMessage(copyOf({ messageID: "m-3", text: "On my way" }));
        assert.equal(linkedSend(store, "m-1"), "temp-first");
        assert.equal(linkedSend(store, "m-2"), "temp-second");
        assert.equal(linkedSend(store, "m-3"), undefined, "a third copy finds no send left");
    });
    withLinkingStore((store, clock) => {
        // Two pictures with other captions: the one minted first is handed over second. Their own
        // copies carry no words and list no file yet, so either could take either record.
        const mintedFirst = recordSend(store, { text: "Look", mimeType: "image/jpeg" }, "temp-minted-first");
        const mintedSecond = recordSend(store, { text: "See", mimeType: "image/png" }, "temp-minted-second");
        clock.now = HANDED_AT + 1_000;
        store.openOutboundSendRecord(mintedSecond);
        clock.now = HANDED_AT + 2_000;
        store.openOutboundSendRecord(mintedFirst);
        store.upsertMessage(copyOf({ messageID: "m-1", text: "", timestampMs: HANDED_AT + 3_000 }));
        store.upsertMessage(copyOf({ messageID: "m-2", text: "", timestampMs: HANDED_AT + 4_000 }));
        assert.equal(linkedSend(store, "m-1"), "temp-minted-second", "handed over first, so its copy came first");
        assert.equal(linkedSend(store, "m-2"), "temp-minted-first");
    });
});

// This build keys a file's record on no words (its caption has a record of its own; see the
// captioned file tests below), so the next tests give the picture a record as Gator 2.0.38 wrote it.
test("a copy without a file takes neither a text's nor a picture's record when both have its words", () => {
    for (const { pictureCopy, pictureTakes } of [
        // A small picture's copy lists its file, so it can only be the picture's.
        { pictureCopy: { attachments: [pic("A")] }, pictureTakes: "temp-picture" },
        // A large picture's first copy lists no file yet, so it could be either send's.
        { pictureCopy: {}, pictureTakes: undefined }
    ]) {
        withLinkingStore((store, clock, dbPath) => {
            // A picture captioned "On my way" is handed over at 5 s, a text with the same words at 10 s.
            const picture = recordSend(store, { text: "On my way", mimeType: "image/jpeg" }, "temp-picture");
            keyOnCaptionAsGator2038(dbPath, picture, "On my way");
            clock.now = HANDED_AT + 5_000;
            store.openOutboundSendRecord(picture);
            clock.now = HANDED_AT + 10_000;
            const text = recordSend(store, { text: "On my way" }, "temp-text");
            // The text's copy arrives first, before the picture has finished uploading.
            store.upsertMessage(copyOf({ messageID: "m-text", text: "On my way", timestampMs: HANDED_AT + 11_000 }));
            assert.equal(linkedSend(store, "m-text"), undefined, "it shows twice, never in the picture's bubble");
            store.upsertMessage(
                copyOf({ messageID: "m-picture", text: "On my way", timestampMs: HANDED_AT + 20_000, ...pictureCopy })
            );
            assert.equal(linkedSend(store, "m-picture"), pictureTakes);
            assert.equal(sendRecordRow(dbPath, text)?.linkState, "open", "nothing took the text's record");
        });
    }
});

test("a copy without a file takes neither record when the text was handed over before the picture", () => {
    withLinkingStore((store, clock, dbPath) => {
        // A text "On my way" is handed over at 5 s, a picture captioned with the same words at 10 s.
        clock.now = HANDED_AT + 5_000;
        const text = recordSend(store, { text: "On my way" }, "temp-text");
        const picture = recordSend(store, { text: "On my way", mimeType: "image/jpeg" }, "temp-picture");
        keyOnCaptionAsGator2038(dbPath, picture, "On my way");
        clock.now = HANDED_AT + 10_000;
        store.openOutboundSendRecord(picture);
        // The oldest fitting record is the text's, but the copy could be the picture's first copy too.
        store.upsertMessage(copyOf({ messageID: "m-either", text: "On my way", timestampMs: HANDED_AT + 11_000 }));
        assert.equal(linkedSend(store, "m-either"), undefined);
        assert.equal(sendRecordRow(dbPath, text)?.linkState, "open");
        assert.equal(sendRecordRow(dbPath, picture)?.linkState, "open");
    });
});

// The refusal looks only at the records the claim itself may take, so a picture with the same words
// in another chat, or handed over too long ago, does not stop a text's copy from linking.
test("a picture's record in another chat does not stop a copy without a file from taking a text's record", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const picture = recordSend(store, { text: "On my way", mimeType: "image/jpeg" }, "temp-picture", "conv2");
        keyOnCaptionAsGator2038(dbPath, picture, "On my way");
        store.openOutboundSendRecord(picture);
        recordSend(store, { text: "On my way" }, "temp-text");
        store.upsertMessage(copyOf({ text: "On my way" }));
        assert.equal(linkedSend(store), "temp-text");
    });
});

test("a picture's record handed over more than 30 minutes ago does not stop a copy without a file from taking a text's record", () => {
    withLinkingStore((store, clock, dbPath) => {
        const picture = recordSend(store, { text: "On my way", mimeType: "image/jpeg" }, "temp-picture");
        keyOnCaptionAsGator2038(dbPath, picture, "On my way");
        store.openOutboundSendRecord(picture);
        clock.now = HANDED_AT + 31 * MINUTE_MS;
        recordSend(store, { text: "On my way" }, "temp-text");
        store.upsertMessage(copyOf({ text: "On my way", timestampMs: HANDED_AT + 31 * MINUTE_MS + 1_000 }));
        assert.equal(linkedSend(store), "temp-text");
    });
});

// Each chat holds an open text, an open captioned picture and an open picture without a caption,
// each with other words, and the copy has the words of exactly one of them.
for (const { name, words, takes } of [
    { name: "a text's record", words: "On my way", takes: "temp-text" },
    { name: "a picture's record", words: "Look at this", takes: "temp-captioned" },
    // No text has the empty words, so a picture without a caption never meets a text's record.
    { name: "a caption-less picture's record", words: "", takes: "temp-captionless" }
]) {
    test(`a copy without a file still links when only ${name} has its words`, () => {
        withLinkingStore((store, _clock, dbPath) => {
            recordSend(store, { text: "On my way" }, "temp-text");
            const captioned = recordSend(store, { text: "Look at this", mimeType: "image/jpeg" }, "temp-captioned");
            keyOnCaptionAsGator2038(dbPath, captioned, "Look at this");
            store.openOutboundSendRecord(captioned);
            store.openOutboundSendRecord(recordSend(store, { text: "", mimeType: "image/png" }, "temp-captionless"));
            store.upsertMessage(copyOf({ text: words }));
            assert.equal(linkedSend(store), takes);
        });
    });
}

// ---- a captioned file: Google returns its caption and its file as two messages ----

// Device check of Gator 2.0.38 (2026-10-29): a picture sent with a caption shows in Google Messages
// as the caption alone, then the picture. A large picture's own copy lists its file only later.
for (const { order, fileCopy } of [
    { order: "caption first", fileCopy: {} },
    { order: "picture first", fileCopy: {} },
    { order: "caption first", fileCopy: { attachments: [pic("small")] } },
    { order: "picture first", fileCopy: { attachments: [pic("small")] } }
] as Array<{ order: string; fileCopy: Partial<RcsSidecarMessage> }>) {
    const size = fileCopy.attachments ? "a small picture" : "a large picture";
    test(`${size}'s own copy links to its captioned send, and its caption stays a message of its own (${order})`, () => {
        withLinkingStore((store, _clock, dbPath) => {
            const picture = recordSend(store, { text: "Big photo", mimeType: "image/jpeg" }, "temp-captioned");
            store.openOutboundSendRecord(picture);
            const caption = copyOf({ messageID: "m-caption", text: "Big photo", timestampMs: HANDED_AT + 2_000 });
            const file = copyOf({ messageID: "m-file", text: "", timestampMs: HANDED_AT + 3_000, ...fileCopy });
            for (const frame of order === "caption first" ? [caption, file] : [file, caption]) store.upsertMessage(frame);
            assert.equal(linkedSend(store, "m-file"), "temp-captioned", "the picture takes the app's bubble");
            assert.equal(linkedSend(store, "m-caption"), undefined, "the caption shows as the message Google made");
            store.upsertMessage({ ...file, attachments: [pic("full")] });
            assert.equal(linkedSend(store, "m-file"), "temp-captioned", "its full picture keeps the link");
            assert.equal(sendRecordRow(dbPath, picture)?.linkState, "linked");
            assert.equal(sendRecordRow(dbPath, `${picture}:caption`)?.linkState, "linked");
            assert.deepEqual(linkCounts(store), { linked: 2, unmatched: 0 }, "both copies were expected");
        });
    });
}

// A caption's copy and a text's copy with the same words look the same, and Google may return
// either first (a large picture's records open before its upload, so a text sent during the upload
// can reach Google first). So neither takes a record, and neither goes into the other's bubble.
for (const order of ["caption first", "text first"]) {
    test(`a copy without a file takes neither a text's record nor a caption record with the same words (${order})`, () => {
        withLinkingStore((store, clock, dbPath) => {
            // A picture captioned "On my way" is handed over at 5 s, a text with the same words at 10 s.
            clock.now = HANDED_AT + 5_000;
            const picture = recordSend(store, { text: "On my way", mimeType: "image/jpeg" }, "temp-picture");
            store.openOutboundSendRecord(picture);
            clock.now = HANDED_AT + 10_000;
            const text = recordSend(store, { text: "On my way" }, "temp-text");
            const caption = copyOf({ messageID: "m-caption", text: "On my way", timestampMs: HANDED_AT + 6_000 });
            const textCopy = copyOf({ messageID: "m-text", text: "On my way", timestampMs: HANDED_AT + 11_000 });
            for (const frame of order === "caption first" ? [caption, textCopy] : [textCopy, caption]) {
                store.upsertMessage(frame);
            }
            assert.equal(linkedSend(store, "m-caption"), undefined, "the caption never goes into the text's bubble");
            assert.equal(linkedSend(store, "m-text"), undefined);
            assert.equal(sendRecordRow(dbPath, text)?.linkState, "open");
            assert.equal(sendRecordRow(dbPath, `${picture}:caption`)?.linkState, "open-caption");
            assert.deepEqual(linkCounts(store), { linked: 0, unmatched: 2 });
            // So a text send that then fails is still reported failed.
            assert.equal(store.closeOutboundSendRecord(text), false);
            // The picture's own copy still links.
            store.upsertMessage(copyOf({ messageID: "m-file", text: "", timestampMs: HANDED_AT + 12_000 }));
            assert.equal(linkedSend(store, "m-file"), "temp-picture");
        });
    });
}

test("a picture returned as one message with its caption links even while a text with the same words is open", () => {
    withLinkingStore((store, clock) => {
        clock.now = HANDED_AT + 5_000;
        const picture = recordSend(store, { text: "On my way", mimeType: "image/jpeg" }, "temp-picture");
        store.openOutboundSendRecord(picture);
        clock.now = HANDED_AT + 10_000;
        recordSend(store, { text: "On my way" }, "temp-text");
        store.upsertMessage(
            copyOf({ messageID: "m-both", text: "On my way", timestampMs: HANDED_AT + 12_000, attachments: [pic("A")] })
        );
        assert.equal(linkedSend(store, "m-both"), "temp-picture", "a frame with a file never fits a text's record");
    });
});

test("a captioned picture returned as one message takes nothing when its file's record was already taken", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const picture = recordSend(store, { text: "hi", mimeType: "image/jpeg" }, "temp-picture");
        store.openOutboundSendRecord(picture);
        // Another picture without words (sent from Google Messages on the phone) takes the file's record.
        store.upsertMessage(copyOf({ messageID: "m-other", text: "", attachments: [pic("O")] }));
        assert.equal(linkedSend(store, "m-other"), "temp-picture");
        // The send's own copy, as one message with both, must not link to the same send a second time.
        store.upsertMessage(copyOf({ messageID: "m-both", text: "hi", timestampMs: HANDED_AT + 3_000, attachments: [pic("A")] }));
        assert.equal(linkedSend(store, "m-both"), undefined, "no two messages link to one send");
        assert.equal(sendRecordRow(dbPath, `${picture}:caption`)?.linkState, "open-caption", "nothing half taken");
        assert.deepEqual(linkCounts(store), { linked: 1, unmatched: 1 });
    });
});

test("a copy that carries a captioned file's tmpID takes its caption record too", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const picture = recordSend(store, { text: "Look", mimeType: "image/jpeg" }, "temp-echoed");
        store.openOutboundSendRecord(picture);
        store.upsertMessage(copyOf({ messageID: "m-echo", text: "", tmpID: picture, attachments: [pic("A")] }));
        assert.equal(sendRecordRow(dbPath, picture)?.linkState, "linked");
        assert.equal(sendRecordRow(dbPath, `${picture}:caption`)?.linkState, "linked", "taken by tmpID or by content alike");
    });
});

test("at the cap a captioned file's own record is kept over its caption record", () => {
    withBoundStore(
        (store, dbPath) => {
            const picture = recordSend(store, { text: "Look", mimeType: "image/jpeg" }, "temp-capped");
            store.runRetention();
            assert.notEqual(sendRecordRow(dbPath, picture), undefined, "an echoed tmpID needs the file's record");
            assert.equal(sendRecordRow(dbPath, `${picture}:caption`), undefined);
        },
        { now: () => HANDED_AT, retentionMs: 60 * MINUTE_MS, maxMessages: 1 }
    );
});

test("a captioned picture returned as one message with both takes its caption record and its file's, and links", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const picture = recordSend(store, { text: "Look", mimeType: "image/jpeg" }, "temp-both");
        store.openOutboundSendRecord(picture);
        const video = { attachments: [pic("V", { mimeType: "video/mp4", fileName: "V.mp4" })] };
        store.upsertMessage(copyOf({ messageID: "m-video", text: "Look", ...video }));
        assert.equal(linkedSend(store, "m-video"), undefined, "a file of another kind takes nothing");
        store.upsertMessage(copyOf({ messageID: "m-both", text: "Look", attachments: [pic("A")] }));
        assert.equal(linkedSend(store, "m-both"), "temp-both");
        assert.equal(sendRecordRow(dbPath, picture)?.linkState, "linked");
        assert.equal(sendRecordRow(dbPath, `${picture}:caption`)?.linkState, "linked");
        store.upsertMessage(copyOf({ messageID: "m-no-words", text: "" }));
        assert.equal(linkedSend(store, "m-no-words"), undefined, "nothing is left for a copy without words");
    });
});

test("a captioned file's records open together at its hand-off and close together when its send fails", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const failed = recordSend(store, { text: "Look", mimeType: "image/jpeg" }, "temp-failed");
        store.upsertMessage(copyOf({ messageID: "m-early", text: "Look" }));
        assert.equal(sendRecordRow(dbPath, `${failed}:caption`)?.linkState, "pending", "nothing takes it before the hand-off");
        assert.deepEqual(linkCounts(store), { linked: 0, unmatched: 1 });
        store.openOutboundSendRecord(failed);
        assert.equal(store.closeOutboundSendRecord(failed), false);
        assert.equal(sendRecordRow(dbPath, failed)?.linkState, "closed");
        assert.equal(sendRecordRow(dbPath, `${failed}:caption`)?.linkState, "closed");
        store.upsertMessage(copyOf({ messageID: "m-late", text: "Look" }));
        assert.deepEqual(linkCounts(store), { linked: 0, unmatched: 2 }, "a failed send's late caption takes nothing");
    });
});

test("a captioned file whose caption came back is never closed: Google got it, and its picture can still link", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const picture = recordSend(store, { text: "Look", mimeType: "image/jpeg" }, "temp-got-it");
        store.openOutboundSendRecord(picture);
        store.upsertMessage(copyOf({ messageID: "m-caption", text: "Look" }));
        // The send then ends with an unknown result, such as a 504.
        assert.equal(store.closeOutboundSendRecord(picture), true, "so the app is not told it failed");
        assert.equal(sendRecordRow(dbPath, picture)?.linkState, "open");
        store.upsertMessage(copyOf({ messageID: "m-file", text: "" }));
        assert.equal(linkedSend(store, "m-file"), "temp-got-it");
    });
});

test("a file whose caption is white space only gets no caption record", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const picture = recordSend(store, { text: " \n ", mimeType: "image/png" }, "temp-blank");
        assert.equal(sendRecordRow(dbPath, picture)?.contentKey, rcsContentKey(""));
        assert.equal(sendRecordRow(dbPath, `${picture}:caption`), undefined);
    });
});

test("a failed send's late copy takes the record of the app's retry with the same words, if stored after the retry was handed over", () => {
    withLinkingStore((store, clock) => {
        const attempt = (attemptGuid: string, generation: number): string => {
            const tmpId = store.mintOutboundTmpId({
                providerEpoch: PROVIDER_EPOCH,
                conversationId: "conv1",
                correlation: createRcsAttemptCorrelation("temp-app", attemptGuid, generation).wireTmpId,
                content: { text: "Running late" }
            });
            assert.ok(isRcsShortTmpId(tmpId));
            return tmpId;
        };
        // Attempt 1 fails with an unknown result (a 504), although Google got it.
        store.closeOutboundSendRecord(attempt("44444444-4444-4444-8444-444444444441", 1));
        // A minute later the app retries, and attempt 2 is handed over.
        clock.now = HANDED_AT + MINUTE_MS;
        attempt("44444444-4444-4444-8444-444444444442", 2);
        // Attempt 1's copy, dated just after its own hand-off, is stored only now (a replay or a sweep).
        store.upsertMessage(copyOf({ messageID: "m-first", text: "Running late", timestampMs: HANDED_AT + 1_000 }));
        store.upsertMessage(
            copyOf({ messageID: "m-retry", text: "Running late", timestampMs: HANDED_AT + MINUTE_MS + 1_000 })
        );
        // Nothing ties a copy to one attempt, so the late copy takes the retry's open record, and the
        // retry's own copy stays a message of its own ("What it cannot tell apart" in RCS_RUNBOOK.md).
        assert.equal(store.getOutboundAttempt("m-first", "phone-A")?.clientAttemptGeneration, 2);
        assert.equal(store.getOutboundAttempt("m-retry", "phone-A"), undefined);
    });
});

test("a record a copy took is never closed or taken again", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const tmpId = recordSend(store, { text: "Lunch at noon?" }, "temp-once");
        store.upsertMessage(copyOf());
        store.closeOutboundSendRecord(tmpId);
        assert.equal(sendRecordRow(dbPath, tmpId)?.linkState, "linked");
        assert.equal(linkedSend(store), "temp-once");
        store.upsertMessage(copyOf({ messageID: "m-again" }));
        assert.equal(linkedSend(store, "m-again"), undefined);
    });
});

test("a copy in a sweep page links like a live one, and an old identical message from history never does", () => {
    withLinkingStore(store => {
        recordSend(store, { text: "Lunch at noon?" }, "temp-swept");
        store.upsertMessageFromSweep(copyOf({ messageID: "500", timestampMs: HANDED_AT - 6 * MINUTE_MS, isOld: true }));
        assert.equal(linkedSend(store, "500"), undefined, "sent before this send, so not its copy");
        store.upsertMessageFromSweep(copyOf({ messageID: "501" }));
        assert.equal(linkedSend(store, "501"), "temp-swept");
    });
});

test("a failure after the claim rolls the claim back with the message, and a claim that fails stores the message unlinked", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const tmpId = recordSend(store, { text: "", mimeType: "image/jpeg" }, "temp-rollback");
        store.openOutboundSendRecord(tmpId);
        const raw = new Database(dbPath);
        try {
            raw.exec(`CREATE TRIGGER reject_copy_attachment BEFORE INSERT ON rcs_attachments
                      BEGIN SELECT RAISE(ABORT, 'forced attachment insert failure'); END`);
        } finally {
            raw.close();
        }
        assert.throws(
            () => store.upsertMessage(copyOf({ text: "", attachments: [pic("A")] })),
            /forced attachment insert failure/
        );
        assert.equal(store.getMessage("m-copy"), undefined);
        assert.equal(sendRecordRow(dbPath, tmpId)?.linkState, "open", "the claim went with the message");

        const nativePrototype = nativeDatabasePrototype();
        const originalPrepare = nativePrototype.prepare;
        const failClaim = (endTransaction: boolean) =>
            function (this: Database.Database, source: string) {
                if (source.includes("media_kind AS mediaKind, link_state AS linkState")) {
                    // Like a disk or memory error after which SQLite has rolled the transaction back.
                    if (endTransaction && this.inTransaction) this.exec("ROLLBACK");
                    throw new Error("injected claim failure");
                }
                return originalPrepare.call(this, source);
            } as typeof originalPrepare;
        nativePrototype.prepare = failClaim(false);
        try {
            assert.doesNotThrow(() => store.upsertMessage(copyOf({ messageID: "m-soft", text: "" })));
        } finally {
            nativePrototype.prepare = originalPrepare;
        }
        assert.equal(store.getMessage("m-soft")?.senderIsMe, true, "stored, as before linking existed");
        assert.equal(linkedSend(store, "m-soft"), undefined);
        assert.equal(sendRecordRow(dbPath, tmpId)?.linkState, "open");
        assert.deepEqual(linkCounts(store), { linked: 0, unmatched: 1 }, "stored unlinked, so it may show twice");

        nativePrototype.prepare = failClaim(true);
        try {
            assert.throws(() => store.upsertMessage(copyOf({ messageID: "m-ended", text: "" })), /injected claim failure/);
        } finally {
            nativePrototype.prepare = originalPrepare;
        }
        assert.equal(store.getMessage("m-ended"), undefined, "a failure that ended the write keeps nothing");
        assert.deepEqual(linkCounts(store), { linked: 0, unmatched: 1 }, "and counts nothing");
    });
});

test("a message whose write failed is counted once, when it is stored", () => {
    withLinkingStore((store, _clock, dbPath) => {
        const tmpId = recordSend(store, { text: "", mimeType: "image/jpeg" }, "temp-again");
        store.openOutboundSendRecord(tmpId);
        const setTrigger = (sql: string): void => {
            const raw = new Database(dbPath);
            try {
                raw.exec(sql);
            } finally {
                raw.close();
            }
        };
        setTrigger(`CREATE TRIGGER reject_copy_attachment BEFORE INSERT ON rcs_attachments
                    BEGIN SELECT RAISE(ABORT, 'forced attachment insert failure'); END`);
        const copy = copyOf({ text: "", attachments: [pic("A")] });
        assert.throws(() => store.upsertMessage(copy), /forced attachment insert failure/);
        assert.deepEqual(linkCounts(store), { linked: 0, unmatched: 0 }, "a write that failed counts nothing");
        setTrigger("DROP TRIGGER reject_copy_attachment");
        // The same message comes again (a replay or a sweep), then its later frames.
        store.upsertMessage(copy);
        store.upsertMessage({ ...copy, status: "delivered", statusRaw: "OUTGOING_DELIVERED" });
        assert.equal(linkedSend(store), "temp-again");
        assert.deepEqual(linkCounts(store), { linked: 1, unmatched: 0 });
    });
});

test("each of our own messages that could link counts once, when first stored, as linked or unmatched", () => {
    withLinkingStore((store, _clock, dbPath) => {
        assert.deepEqual(linkCounts(store), { linked: 0, unmatched: 0 });
        recordSend(store, { text: "Lunch at noon?" }, "temp-lunch");
        store.upsertMessage(copyOf());
        assert.deepEqual(linkCounts(store), { linked: 1, unmatched: 0 }, "Google's copy of a send");
        // Later frames of a stored message never count again, live or swept.
        store.upsertMessage(copyOf({ status: "delivered", statusRaw: "OUTGOING_DELIVERED" }));
        store.upsertMessageFromSweep(copyOf({ status: "read", statusRaw: "OUTGOING_DISPLAYED" }));
        assert.deepEqual(linkCounts(store), { linked: 1, unmatched: 0 });

        // A message typed on the paired phone passes every check and finds no send.
        store.upsertMessage(copyOf({ messageID: "m-phone", text: "Typed on the phone" }));
        // One that fits both a text's record and a picture's takes neither.
        const unclear = recordSend(store, { text: "On my way", mimeType: "image/jpeg" }, "temp-picture");
        keyOnCaptionAsGator2038(dbPath, unclear, "On my way");
        store.openOutboundSendRecord(unclear);
        recordSend(store, { text: "On my way" }, "temp-text");
        store.upsertMessage(copyOf({ messageID: "m-unclear", text: "On my way" }));
        // A message from history up to 35 minutes old could still fit an open record, so it is looked for.
        store.upsertMessage(
            copyOf({ messageID: "m-recent", text: "Typed on the phone", timestampMs: HANDED_AT - 34 * MINUTE_MS })
        );
        assert.deepEqual(linkCounts(store), { linked: 1, unmatched: 3 });
        store.upsertMessage(
            copyOf({
                messageID: "m-phone",
                text: "Typed on the phone",
                status: "delivered",
                statusRaw: "OUTGOING_DELIVERED"
            })
        );
        assert.deepEqual(linkCounts(store), { linked: 1, unmatched: 3 }, "a later frame never counts again");

        // A frame that carries our own short tmpID links through it, which counts as linked too.
        const echoed = recordSend(store, { text: "Echoed" }, "temp-echoed");
        store.upsertMessage(copyOf({ messageID: "m-echo", text: "Echoed", tmpID: echoed }));
        assert.deepEqual(linkCounts(store), { linked: 2, unmatched: 3 });

        // Each of these fails one check, so it could never link and counts as neither.
        for (const [messageID, frame] of [
            ["m-theirs", { senderIsMe: false, sender: "+15555550100", statusRaw: "STATUS_UNKNOWN" }],
            ["m-other-tmp-id", { tmpID: "sent-from-another-web-session" }],
            ["m-unknown-short-tmp-id", { tmpID: "tmp_000000000999" }],
            ["m-tombstone", { status: "received", statusRaw: "MESSAGE_DELETED" }],
            ["m-other-phone", { phoneID: "phone-B" }],
            ["m-other-pairing", { providerEpoch: REPLACEMENT_PROVIDER_EPOCH }],
            ["m-two-files", { attachments: [pic("A"), pic("B")] }],
            ["m-dated-0", { timestampMs: 0 }],
            ["m-history", { timestampMs: HANDED_AT - 36 * MINUTE_MS }]
        ] as Array<[string, Partial<RcsSidecarMessage>]>) {
            store.upsertMessage(copyOf({ ...frame, messageID, text: "Typed on the phone" }));
            assert.ok(store.getMessage(messageID), `${messageID} was stored`);
        }
        assert.deepEqual(linkCounts(store), { linked: 2, unmatched: 3 });
    });
});

test("retention and unpair forget send records whatever their state", () => {
    const clock = { now: HANDED_AT };
    withBoundStore(
        (store, dbPath) => {
            const rows = (): unknown => {
                const raw = new Database(dbPath, { readonly: true, fileMustExist: true });
                try {
                    return raw.prepare("SELECT COUNT(*) FROM rcs_outbound_tmp_ids").pluck().get();
                } finally {
                    raw.close();
                }
            };
            recordSend(store, { text: "Lunch at noon?" }, "temp-linked");
            store.upsertMessage(copyOf());
            recordSend(store, { text: "still open" }, "temp-open");
            recordSend(store, { text: "", mimeType: "image/png" }, "temp-pending");
            store.closeOutboundSendRecord(recordSend(store, { text: "failed" }, "temp-closed"));
            assert.equal(rows(), 4);
            clock.now = HANDED_AT + 2 * 60 * MINUTE_MS;
            store.runRetention();
            assert.equal(rows(), 0, "older than the retention window");

            clock.now = HANDED_AT;
            recordSend(store, { text: "Lunch at noon?" }, "temp-unpair");
            store.clearForUnpair();
            assert.equal(rows(), 0, "an unpair forgets them");
        },
        { now: () => clock.now, retentionMs: 60 * MINUTE_MS }
    );
});
