import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

suite("DrizzleBackupRunStore", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gator-backup-runs-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    return {
        store: new DrizzleBackupRunStore(database.connection),
        cleanup: () => {
            database.close();
            rmSync(dir, { recursive: true, force: true });
        }
    };
});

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
