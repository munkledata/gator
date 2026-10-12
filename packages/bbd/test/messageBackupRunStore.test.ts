import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MESSAGE_BACKUP_STRING_MAX_LENGTH } from "@bluebubbles/admin-contract";
import {
    INTERRUPTED_ERROR,
    InMemoryBackupRunStore,
    RUN_HISTORY_LIMIT,
    intervalMs,
    type BackupRunStore
} from "../src/message-backup/BackupRun";
import { DrizzleBackupRunStore } from "../src/message-backup/DrizzleBackupRunStore";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const completeSuccessOutcome = {
    status: "success" as const,
    chatsExported: 0,
    attachmentsCopied: 0,
    bytesCopied: 0,
    snapshotName: "chat-test.db"
};

test("intervalMs maps the three schedules", () => {
    assert.equal(intervalMs("hourly"), 3_600_000);
    assert.equal(intervalMs("daily"), 86_400_000);
    assert.equal(intervalMs("weekly"), 604_800_000);
});

/** Run the same behavioral suite against both implementations. */
function suite(name: string, makeStore: () => { store: BackupRunStore; cleanup?: () => void }) {
    test(`${name}: create/finish/list round-trip, newest first`, async () => {
        const { store, cleanup } = makeStore();
        try {
            const a = await store.create("manual", 1000);
            const b = await store.create("scheduled", 2000);
            await store.finish(
                a.id,
                {
                    status: "success",
                    chatsExported: 3,
                    attachmentsCopied: 12,
                    bytesCopied: 999,
                    snapshotName: "chat-x.db"
                },
                1500
            );
            await store.finish(b.id, { status: "failed", error: "mount failed" }, 2500);

            const runs = await store.list();
            assert.equal(runs.length, 2);
            // Newest first.
            assert.equal(runs[0]!.id, b.id);
            assert.equal(runs[0]!.status, "failed");
            assert.equal(runs[0]!.error, "mount failed");
            assert.equal(runs[0]!.finishedAt, 2500);
            assert.equal(runs[1]!.status, "success");
            assert.equal(runs[1]!.chatsExported, 3);
            assert.equal(runs[1]!.attachmentsCopied, 12);
            assert.equal(runs[1]!.bytesCopied, 999);
            assert.equal(runs[1]!.snapshotName, "chat-x.db");

            const latest = await store.latest();
            assert.equal(latest?.id, b.id);
        } finally {
            cleanup?.();
        }
    });

    test(`${name}: history prunes to the newest ${RUN_HISTORY_LIMIT} rows`, async () => {
        const { store, cleanup } = makeStore();
        try {
            for (let i = 0; i < RUN_HISTORY_LIMIT + 5; i++) {
                const run = await store.create("scheduled", i);
                await store.finish(run.id, completeSuccessOutcome, i);
            }
            const runs = await store.list(RUN_HISTORY_LIMIT + 10);
            assert.equal(runs.length, RUN_HISTORY_LIMIT);
            // The oldest 5 are gone; the newest survives.
            assert.equal(runs[0]!.startedAt, RUN_HISTORY_LIMIT + 4);
            assert.equal(runs[runs.length - 1]!.startedAt, 5);
        } finally {
            cleanup?.();
        }
    });

    test(`${name}: markInterrupted fails orphaned running rows only`, async () => {
        const { store, cleanup } = makeStore();
        try {
            const done = await store.create("manual", 100);
            await store.finish(done.id, completeSuccessOutcome, 150);
            await store.create("scheduled", 200); // left running, as after a crash

            const recovered = await store.markInterrupted(300);
            assert.equal(recovered, 1);

            const runs = await store.list();
            const orphan = runs.find(r => r.trigger === "scheduled")!;
            assert.equal(orphan.status, "failed");
            assert.equal(orphan.error, INTERRUPTED_ERROR);
            assert.equal(orphan.finishedAt, 300);
            // The completed run is untouched.
            assert.equal(runs.find(r => r.id === done.id)!.status, "success");
        } finally {
            cleanup?.();
        }
    });

    test(`${name}: markInterrupted fails every orphaned running row and returns the count`, async () => {
        const { store, cleanup } = makeStore();
        try {
            const done = await store.create("manual", 100);
            await store.finish(done.id, completeSuccessOutcome, 150);
            const first = await store.create("scheduled", 200); // left running
            const second = await store.create("manual", 300); // left running

            assert.equal(await store.markInterrupted(400), 2);
            // Nothing is running any more, so a second recovery changes nothing.
            assert.equal(await store.markInterrupted(500), 0);

            const runs = await store.list();
            for (const orphan of [first, second]) {
                assert.deepEqual(
                    runs.find(run => run.id === orphan.id),
                    {
                        id: orphan.id,
                        trigger: orphan.trigger,
                        status: "failed",
                        startedAt: orphan.startedAt,
                        finishedAt: 400,
                        error: INTERRUPTED_ERROR
                    }
                );
            }
            assert.equal(runs.find(run => run.id === done.id)?.status, "success");
            assert.equal(runs.find(run => run.id === done.id)?.finishedAt, 150);
        } finally {
            cleanup?.();
        }
    });

    test(`${name}: markInterrupted returns 0 and mutates nothing when no rows are running`, async () => {
        const { store, cleanup } = makeStore();
        try {
            const a = await store.create("manual", 100);
            await store.finish(a.id, completeSuccessOutcome, 150);
            const b = await store.create("scheduled", 200);
            await store.finish(b.id, { status: "failed", error: "mount failed" }, 250);

            const recovered = await store.markInterrupted(300);
            assert.equal(recovered, 0);

            const runs = await store.list();
            // Finished rows are left exactly as they were.
            assert.equal(runs.find(r => r.id === a.id)!.status, "success");
            const failed = runs.find(r => r.id === b.id)!;
            assert.equal(failed.status, "failed");
            assert.equal(failed.error, "mount failed");
            assert.equal(failed.finishedAt, 250);
            assert.notEqual(failed.error, INTERRUPTED_ERROR);
        } finally {
            cleanup?.();
        }
    });

    test(`${name}: finish on an unknown id is a no-op`, async () => {
        const { store, cleanup } = makeStore();
        try {
            await store.finish("nope", completeSuccessOutcome);
            assert.equal((await store.list()).length, 0);
        } finally {
            cleanup?.();
        }
    });
}

suite("InMemoryBackupRunStore", () => ({ store: new InMemoryBackupRunStore() }));

/** A real config.db in a temporary folder. Tests can also write rows with plain SQL through `sqlite`. */
function openDrizzleStore(): { store: DrizzleBackupRunStore; sqlite: Database.Database; cleanup: () => void } {
    const dir = mkdtempSync(path.join(tmpdir(), "gator-backup-runs-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    return {
        store: new DrizzleBackupRunStore(database.connection),
        sqlite: database.connection.sqlite,
        cleanup: () => {
            database.close();
            rmSync(dir, { recursive: true, force: true });
        }
    };
}

suite("DrizzleBackupRunStore", openDrizzleStore);

test("DrizzleBackupRunStore: create rolls back its running row when history pruning fails", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gator-backup-runs-atomic-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const store = new DrizzleBackupRunStore(database.connection);
        for (let i = 0; i < RUN_HISTORY_LIMIT; i++) {
            const run = await store.create("scheduled", i);
            await store.finish(run.id, completeSuccessOutcome, i);
        }

        // The next create must prune one old row. Force that DELETE to fail after the
        // INSERT has run; the store transaction should roll both operations back.
        const sqlite = new Database(dbPath);
        sqlite.exec(`
            CREATE TRIGGER reject_backup_prune
            BEFORE DELETE ON message_backup_runs
            BEGIN
                SELECT RAISE(ABORT, 'prune blocked');
            END;
        `);
        sqlite.close();

        await assert.rejects(() => store.create("manual", 999), /prune blocked/);
        const runs = await store.list(RUN_HISTORY_LIMIT + 1);
        assert.equal(runs.length, RUN_HISTORY_LIMIT);
        assert.ok(
            !runs.some(run => run.startedAt === 999),
            "the rejected start must not leave an orphaned running row"
        );
    } finally {
        database.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

interface RawRunRow {
    id: string | null;
    trigger: string;
    status: string;
    started_at: number | string;
    finished_at?: number;
    error?: string;
}

/** Write a row with plain SQL, skipping the store, as an older build or a hand edit could. */
function insertRawRun(sqlite: Database.Database, row: RawRunRow): void {
    sqlite
        .prepare(
            "INSERT INTO message_backup_runs (id, trigger, status, started_at, finished_at, error) " +
                "VALUES (@id, @trigger, @status, @started_at, @finished_at, @error)"
        )
        .run({ finished_at: null, error: null, ...row });
}

function countRawRows(sqlite: Database.Database): number {
    return (sqlite.prepare("SELECT COUNT(*) AS n FROM message_backup_runs").get() as { n: number }).n;
}

/**
 * Malformed rows, as a hand edit could leave them (older builds could also leave the long error).
 * Newest first, all but the last sort ahead of the valid runs below.
 */
const MALFORMED_ROWS: readonly RawRunRow[] = [
    // A status the store does not know.
    { id: "bad-status", trigger: "manual", status: "paused", started_at: 9_000 },
    // Text where the start time belongs. SQLite sorts text above every number, so newest-first
    // ordering puts this row first.
    { id: "bad-start-text", trigger: "manual", status: "running", started_at: "soon" },
    // A failure message longer than the dashboard contract allows (builds from 2026-07-23 until
    // the 2026-08-30 rework stored raw error text here).
    {
        id: "bad-long-error",
        trigger: "scheduled",
        status: "failed",
        started_at: 8_000,
        finished_at: 8_001,
        error: "x".repeat(MESSAGE_BACKUP_STRING_MAX_LENGTH + 1)
    },
    // A success row without its counts and snapshot name.
    { id: "bad-success", trigger: "manual", status: "success", started_at: 7_000, finished_at: 7_001 },
    // A running row that already has a finish time.
    { id: "bad-running", trigger: "scheduled", status: "running", started_at: 6_000, finished_at: 6_001 },
    // No id at all: SQLite lets this table's TEXT PRIMARY KEY hold NULL.
    { id: null, trigger: "manual", status: "failed", started_at: 5_000, finished_at: 5_001, error: "no id" },
    // A start time before 1970.
    { id: "bad-negative-start", trigger: "manual", status: "failed", started_at: -1, finished_at: 3, error: "x" }
];

test("DrizzleBackupRunStore: list() and latest() skip malformed rows and still return the newest valid runs", async () => {
    const { store, sqlite, cleanup } = openDrizzleStore();
    try {
        const older = await store.create("manual", 1_000);
        await store.finish(older.id, completeSuccessOutcome, 1_100);
        const newer = await store.create("scheduled", 2_000);
        await store.finish(newer.id, { status: "failed", error: "mount failed" }, 2_100);
        for (const row of MALFORMED_ROWS) insertRawRun(sqlite, row);

        const expectedNewer = {
            id: newer.id,
            trigger: "scheduled",
            status: "failed",
            startedAt: 2_000,
            finishedAt: 2_100,
            error: "mount failed"
        };
        const expectedOlder = {
            id: older.id,
            trigger: "manual",
            status: "success",
            startedAt: 1_000,
            finishedAt: 1_100,
            chatsExported: 0,
            attachmentsCopied: 0,
            bytesCopied: 0,
            snapshotName: "chat-test.db"
        };
        assert.deepEqual(await store.list(), [expectedNewer, expectedOlder]);
        // Six malformed rows sort ahead of both valid runs; a limit counts valid runs only.
        assert.deepEqual(await store.list(2), [expectedNewer, expectedOlder]);
        assert.deepEqual(await store.latest(), expectedNewer);
    } finally {
        cleanup();
    }
});

test("DrizzleBackupRunStore: malformed rows alone read as empty history, and the next create deletes them", async () => {
    const { store, sqlite, cleanup } = openDrizzleStore();
    try {
        for (const row of MALFORMED_ROWS) insertRawRun(sqlite, row);
        assert.equal(countRawRows(sqlite), MALFORMED_ROWS.length);
        assert.deepEqual(await store.list(), []);
        assert.equal(await store.latest(), undefined);

        const run = await store.create("manual", 3_000);
        // History pruning keeps only valid runs, so every malformed row is gone, the NULL id too.
        assert.equal(countRawRows(sqlite), 1);
        await store.finish(run.id, completeSuccessOutcome, 3_100);
        assert.deepEqual(await store.list(), [
            {
                id: run.id,
                trigger: "manual",
                status: "success",
                startedAt: 3_000,
                finishedAt: 3_100,
                chatsExported: 0,
                attachmentsCopied: 0,
                bytesCopied: 0,
                snapshotName: "chat-test.db"
            }
        ]);
    } finally {
        cleanup();
    }
});

test(`DrizzleBackupRunStore: a new run older than ${RUN_HISTORY_LIMIT} others is kept until the next create`, async () => {
    const { store, cleanup } = openDrizzleStore();
    try {
        for (let i = 0; i < RUN_HISTORY_LIMIT; i++) {
            const run = await store.create("scheduled", 1_000 + i);
            await store.finish(run.id, completeSuccessOutcome, 1_000 + i);
        }

        // The clock moved backwards: the new run starts before every existing row.
        const old = await store.create("manual", 5);
        let runs = await store.list();
        assert.equal(runs.length, RUN_HISTORY_LIMIT);
        assert.equal(runs[0]!.startedAt, 1_000 + RUN_HISTORY_LIMIT - 1);
        assert.equal(runs[RUN_HISTORY_LIMIT - 2]!.startedAt, 1_001);
        assert.equal(runs[RUN_HISTORY_LIMIT - 1]!.id, old.id, "the just-inserted run is kept");
        assert.ok(!runs.some(run => run.startedAt === 1_000), "the oldest other run is pruned instead");
        assert.equal((await store.latest())?.startedAt, 1_000 + RUN_HISTORY_LIMIT - 1);

        await store.finish(old.id, { status: "failed", error: "mount failed" }, 6);
        runs = await store.list();
        assert.deepEqual(runs[RUN_HISTORY_LIMIT - 1], {
            id: old.id,
            trigger: "manual",
            status: "failed",
            startedAt: 5,
            finishedAt: 6,
            error: "mount failed"
        });

        // The protection lasts for its own create only: the next create prunes the old run.
        const next = await store.create("scheduled", 2_000);
        runs = await store.list();
        assert.equal(runs.length, RUN_HISTORY_LIMIT);
        assert.equal(runs[0]!.id, next.id);
        assert.ok(!runs.some(run => run.id === old.id));
    } finally {
        cleanup();
    }
});

test("DrizzleBackupRunStore: finishing a run that was pruned while still running is a no-op", async () => {
    const { store, sqlite, cleanup } = openDrizzleStore();
    try {
        const stale = await store.create("manual", 0); // left running
        for (let i = 1; i <= RUN_HISTORY_LIMIT; i++) {
            const run = await store.create("scheduled", i);
            await store.finish(run.id, completeSuccessOutcome, i);
        }
        const before = await store.list();
        assert.equal(before.length, RUN_HISTORY_LIMIT);
        assert.ok(!before.some(run => run.id === stale.id), "the oldest run was pruned");

        await store.finish(stale.id, { status: "failed", error: "late" }, RUN_HISTORY_LIMIT + 1);
        assert.deepEqual(await store.list(), before);
        assert.equal(countRawRows(sqlite), RUN_HISTORY_LIMIT);
    } finally {
        cleanup();
    }
});
