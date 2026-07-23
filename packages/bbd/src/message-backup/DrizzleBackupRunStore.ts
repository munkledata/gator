import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { desc, eq, notInArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { messageBackupRunsTable } from "../data/config-db/tables";
import {
    INTERRUPTED_ERROR,
    RUN_HISTORY_LIMIT,
    type BackupRun,
    type BackupRunOutcome,
    type BackupRunStore,
    type BackupTrigger
} from "./BackupRun";

/**
 * Production backup-run store (better-sqlite3 via Drizzle, in config.db). Modeled on
 * DrizzleScheduledMessageStore; the unit tests use {@link InMemoryBackupRunStore}.
 */
export class DrizzleBackupRunStore implements BackupRunStore {
    readonly #db: BetterSQLite3Database;

    constructor(dbPath: string) {
        const sqlite = new Database(dbPath);
        sqlite.exec(
            `CREATE TABLE IF NOT EXISTS message_backup_runs (
                 id TEXT PRIMARY KEY, trigger TEXT NOT NULL, status TEXT NOT NULL,
                 started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT,
                 chats_exported INTEGER, attachments_copied INTEGER, bytes_copied INTEGER,
                 snapshot_name TEXT
             );`
        );
        this.#db = drizzle(sqlite);
    }

    async create(trigger: BackupTrigger, nowMs: number = Date.now()): Promise<BackupRun> {
        const run: BackupRun = { id: randomUUID(), trigger, status: "running", startedAt: nowMs };
        this.#db
            .insert(messageBackupRunsTable)
            .values({ id: run.id, trigger, status: "running", startedAt: nowMs })
            .run();
        this.#prune();
        return run;
    }

    async finish(id: string, outcome: BackupRunOutcome, nowMs: number = Date.now()): Promise<void> {
        this.#db
            .update(messageBackupRunsTable)
            .set({
                status: outcome.status,
                finishedAt: nowMs,
                error: outcome.error ?? null,
                chatsExported: outcome.chatsExported ?? null,
                attachmentsCopied: outcome.attachmentsCopied ?? null,
                bytesCopied: outcome.bytesCopied ?? null,
                snapshotName: outcome.snapshotName ?? null
            })
            .where(eq(messageBackupRunsTable.id, id))
            .run();
    }

    async list(limit = RUN_HISTORY_LIMIT): Promise<BackupRun[]> {
        return this.#db
            .select()
            .from(messageBackupRunsTable)
            .orderBy(desc(messageBackupRunsTable.startedAt))
            .limit(limit)
            .all()
            .map(rowToRun);
    }

    async latest(): Promise<BackupRun | undefined> {
        const [first] = await this.list(1);
        return first;
    }

    async markInterrupted(nowMs: number = Date.now()): Promise<number> {
        const res = this.#db
            .update(messageBackupRunsTable)
            .set({ status: "failed", error: INTERRUPTED_ERROR, finishedAt: nowMs })
            .where(eq(messageBackupRunsTable.status, "running"))
            .run();
        return res.changes;
    }

    /** Keep only the newest {@link RUN_HISTORY_LIMIT} rows. */
    #prune(): void {
        const keep = this.#db
            .select({ id: messageBackupRunsTable.id })
            .from(messageBackupRunsTable)
            .orderBy(desc(messageBackupRunsTable.startedAt))
            .limit(RUN_HISTORY_LIMIT)
            .all()
            .map(r => r.id);
        this.#db.delete(messageBackupRunsTable).where(notInArray(messageBackupRunsTable.id, keep)).run();
    }
}

function rowToRun(row: typeof messageBackupRunsTable.$inferSelect): BackupRun {
    return {
        id: row.id,
        trigger: row.trigger,
        status: row.status,
        startedAt: row.startedAt,
        ...(row.finishedAt != null ? { finishedAt: row.finishedAt } : {}),
        ...(row.error != null ? { error: row.error } : {}),
        ...(row.chatsExported != null ? { chatsExported: row.chatsExported } : {}),
        ...(row.attachmentsCopied != null ? { attachmentsCopied: row.attachmentsCopied } : {}),
        ...(row.bytesCopied != null ? { bytesCopied: row.bytesCopied } : {}),
        ...(row.snapshotName != null ? { snapshotName: row.snapshotName } : {})
    };
}
