import type Database from "better-sqlite3";
import {
    MESSAGE_BACKUP_ID_MAX_LENGTH,
    MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX,
    MESSAGE_BACKUP_STRING_MAX_LENGTH
} from "@bluebubbles/admin-contract";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { desc, eq, isNull, notInArray, or } from "drizzle-orm";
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
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";

/**
 * Production backup-run store (better-sqlite3 via Drizzle, in config.db). Modeled on
 * DrizzleScheduledMessageStore; the unit tests use {@link InMemoryBackupRunStore}.
 *
 * create() prunes the table to {@link RUN_HISTORY_LIMIT} rows, so reads load the whole table.
 * A row that is not a valid run (builds before 2026-08-30 stored raw, possibly over-long error
 * text) is never returned, and the next create() deletes it unless a write has made it valid by
 * then. markInterrupted() can do that: it rewrites every `running` row, so a malformed running
 * row can become a valid failed run, which is then returned and kept like any other.
 */
export class DrizzleBackupRunStore implements BackupRunStore {
    readonly #sqlite: Database.Database;
    readonly #db: BetterSQLite3Database;

    constructor(database: ApplicationDatabaseConnection) {
        this.#sqlite = database.sqlite;
        this.#db = database.drizzle;
    }

    async create(trigger: BackupTrigger, nowMs: number = Date.now()): Promise<BackupRun> {
        const run: BackupRun = { id: randomUUID(), trigger, status: "running", startedAt: nowMs };
        // All-or-nothing: if pruning fails, the insert rolls back too, so a rejected start
        // never leaves an orphaned `running` row behind.
        this.#sqlite.transaction(() => {
            this.#db
                .insert(messageBackupRunsTable)
                .values({ id: run.id, trigger, status: "running", startedAt: nowMs })
                .run();
            // Keep the new run even if the clock went backwards, plus the newest valid others.
            const others = this.#validRuns().filter(other => other.id !== run.id);
            const keep = [run.id, ...others.slice(0, RUN_HISTORY_LIMIT - 1).map(other => other.id)];
            this.#db
                .delete(messageBackupRunsTable)
                .where(or(isNull(messageBackupRunsTable.id), notInArray(messageBackupRunsTable.id, keep)))
                .run();
        })();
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
        return this.#validRuns().slice(0, Math.min(limit, RUN_HISTORY_LIMIT));
    }

    async latest(): Promise<BackupRun | undefined> {
        const [first] = await this.list(1);
        return first;
    }

    async markInterrupted(nowMs: number = Date.now()): Promise<number> {
        return this.#db
            .update(messageBackupRunsTable)
            .set({ status: "failed", error: INTERRUPTED_ERROR, finishedAt: nowMs })
            .where(eq(messageBackupRunsTable.status, "running"))
            .run().changes;
    }

    /** Every valid run, newest first. */
    #validRuns(): BackupRun[] {
        const rows = this.#db
            .select()
            .from(messageBackupRunsTable)
            .orderBy(desc(messageBackupRunsTable.startedAt), desc(messageBackupRunsTable.id))
            .all();
        const runs: BackupRun[] = [];
        for (const row of rows) {
            const run = rowToRun(row);
            if (run) runs.push(run);
        }
        return runs;
    }
}

/** The row as a run, or undefined when it breaks the admin contract's run shape or the run lifecycle. */
function rowToRun(row: typeof messageBackupRunsTable.$inferSelect): BackupRun | undefined {
    if (
        !isMessageBackupId(row.id) ||
        (row.trigger !== "manual" && row.trigger !== "scheduled") ||
        (row.status !== "running" && row.status !== "success" && row.status !== "failed") ||
        !isMessageBackupTimestamp(row.startedAt) ||
        (row.status === "running"
            ? row.finishedAt !== null
            : !isMessageBackupTimestamp(row.finishedAt)) ||
        ((row.status === "running" || row.status === "success") && row.error !== null) ||
        (row.status === "running" && (
            row.chatsExported !== null ||
            row.attachmentsCopied !== null ||
            row.bytesCopied !== null ||
            row.snapshotName !== null
        )) ||
        (row.status === "success" && (
            !isNonNegativeSafeInteger(row.chatsExported) ||
            !isNonNegativeSafeInteger(row.attachmentsCopied) ||
            !isNonNegativeSafeInteger(row.bytesCopied) ||
            !isMessageBackupString(row.snapshotName)
        )) ||
        (row.error != null && !isMessageBackupString(row.error)) ||
        (row.chatsExported != null && !isNonNegativeSafeInteger(row.chatsExported)) ||
        (row.attachmentsCopied != null && !isNonNegativeSafeInteger(row.attachmentsCopied)) ||
        (row.bytesCopied != null && !isNonNegativeSafeInteger(row.bytesCopied)) ||
        (row.snapshotName != null && !isMessageBackupString(row.snapshotName))
    ) {
        return undefined;
    }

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

function isMessageBackupId(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length >= 1 &&
        value.length <= MESSAGE_BACKUP_ID_MAX_LENGTH &&
        value.trim().length > 0
    );
}

function isMessageBackupTimestamp(value: unknown): value is number {
    return isNonNegativeSafeInteger(value) && value <= MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isMessageBackupString(value: unknown): value is string {
    return typeof value === "string" && value.length <= MESSAGE_BACKUP_STRING_MAX_LENGTH;
}
