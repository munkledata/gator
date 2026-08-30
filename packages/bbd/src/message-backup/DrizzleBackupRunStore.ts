import type Database from "better-sqlite3";
import {
    MESSAGE_BACKUP_ID_MAX_LENGTH,
    MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX,
    MESSAGE_BACKUP_STRING_MAX_LENGTH
} from "@bluebubbles/admin-contract";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { and, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";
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

// SQLite can exclude physically oversized TEXT before Drizzle materializes it in JavaScript.
// Three storage bytes per JavaScript UTF-16 code unit is a conservative superset: BMP and
// unpaired-surrogate replacement characters need at most three UTF-8 bytes, while astral
// characters use four bytes across two code units. The runtime predicates remain exact policy.
const MESSAGE_BACKUP_ID_STORAGE_BYTE_MAX = MESSAGE_BACKUP_ID_MAX_LENGTH * 3;
const MESSAGE_BACKUP_STRING_STORAGE_BYTE_MAX = MESSAGE_BACKUP_STRING_MAX_LENGTH * 3;

const ADMITTED_MESSAGE_BACKUP_STARTED_AT_SQL = sql<boolean>`
    typeof(${messageBackupRunsTable.startedAt}) = 'integer'
    AND ${messageBackupRunsTable.startedAt} >= 0
    AND ${messageBackupRunsTable.startedAt} <= ${MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX}
`;

const ADMITTED_MESSAGE_BACKUP_ID_STORAGE_SQL = sql<boolean>`
    typeof(${messageBackupRunsTable.id}) = 'text'
    AND length(CAST(${messageBackupRunsTable.id} AS BLOB)) >= 1
    AND length(CAST(${messageBackupRunsTable.id} AS BLOB)) <= ${MESSAGE_BACKUP_ID_STORAGE_BYTE_MAX}
`;

const ADMITTED_MESSAGE_BACKUP_TRIGGER_STATUS_SQL = sql<boolean>`
    typeof(${messageBackupRunsTable.trigger}) = 'text'
    AND ${messageBackupRunsTable.trigger} IN ('manual', 'scheduled')
    AND typeof(${messageBackupRunsTable.status}) = 'text'
    AND ${messageBackupRunsTable.status} IN ('running', 'success', 'failed')
`;

const ADMITTED_MESSAGE_BACKUP_FINISHED_AT_SQL = sql<boolean>`
    (
        ${messageBackupRunsTable.finishedAt} IS NULL
        OR (
            typeof(${messageBackupRunsTable.finishedAt}) = 'integer'
            AND ${messageBackupRunsTable.finishedAt} >= 0
            AND ${messageBackupRunsTable.finishedAt} <= ${MESSAGE_BACKUP_RENDERABLE_TIMESTAMP_MAX}
        )
    )
`;

const ADMITTED_MESSAGE_BACKUP_LIFECYCLE_SQL = sql<boolean>`
    (
        (
            ${messageBackupRunsTable.status} = 'running'
            AND ${messageBackupRunsTable.finishedAt} IS NULL
        )
        OR (
            ${messageBackupRunsTable.status} IN ('success', 'failed')
            AND ${messageBackupRunsTable.finishedAt} IS NOT NULL
        )
    )
`;

const ADMITTED_MESSAGE_BACKUP_STATUS_ERROR_SQL = sql<boolean>`
    (
        ${messageBackupRunsTable.status} = 'failed'
        OR (
            ${messageBackupRunsTable.status} IN ('running', 'success')
            AND ${messageBackupRunsTable.error} IS NULL
        )
    )
`;

const ADMITTED_MESSAGE_BACKUP_RUNNING_OUTCOME_SQL = sql<boolean>`
    (
        ${messageBackupRunsTable.status} IN ('success', 'failed')
        OR (
            ${messageBackupRunsTable.status} = 'running'
            AND ${messageBackupRunsTable.chatsExported} IS NULL
            AND ${messageBackupRunsTable.attachmentsCopied} IS NULL
            AND ${messageBackupRunsTable.bytesCopied} IS NULL
            AND ${messageBackupRunsTable.snapshotName} IS NULL
        )
    )
`;

const ADMITTED_MESSAGE_BACKUP_SUCCESS_OUTCOME_SQL = sql<boolean>`
    (
        ${messageBackupRunsTable.status} IN ('running', 'failed')
        OR (
            ${messageBackupRunsTable.status} = 'success'
            AND ${messageBackupRunsTable.chatsExported} IS NOT NULL
            AND ${messageBackupRunsTable.attachmentsCopied} IS NOT NULL
            AND ${messageBackupRunsTable.bytesCopied} IS NOT NULL
            AND ${messageBackupRunsTable.snapshotName} IS NOT NULL
        )
    )
`;

const ADMITTED_MESSAGE_BACKUP_COUNT_FIELDS_SQL = sql<boolean>`
    (
        (
            ${messageBackupRunsTable.chatsExported} IS NULL
            OR (
                typeof(${messageBackupRunsTable.chatsExported}) = 'integer'
                AND ${messageBackupRunsTable.chatsExported} >= 0
                AND ${messageBackupRunsTable.chatsExported} <= ${Number.MAX_SAFE_INTEGER}
            )
        )
        AND (
            ${messageBackupRunsTable.attachmentsCopied} IS NULL
            OR (
                typeof(${messageBackupRunsTable.attachmentsCopied}) = 'integer'
                AND ${messageBackupRunsTable.attachmentsCopied} >= 0
                AND ${messageBackupRunsTable.attachmentsCopied} <= ${Number.MAX_SAFE_INTEGER}
            )
        )
        AND (
            ${messageBackupRunsTable.bytesCopied} IS NULL
            OR (
                typeof(${messageBackupRunsTable.bytesCopied}) = 'integer'
                AND ${messageBackupRunsTable.bytesCopied} >= 0
                AND ${messageBackupRunsTable.bytesCopied} <= ${Number.MAX_SAFE_INTEGER}
            )
        )
    )
`;

const ADMITTED_MESSAGE_BACKUP_OPTIONAL_TEXT_STORAGE_SQL = sql<boolean>`
    (
        (
            ${messageBackupRunsTable.error} IS NULL
            OR (
                typeof(${messageBackupRunsTable.error}) = 'text'
                AND length(CAST(${messageBackupRunsTable.error} AS BLOB)) <=
                    ${MESSAGE_BACKUP_STRING_STORAGE_BYTE_MAX}
            )
        )
        AND (
            ${messageBackupRunsTable.snapshotName} IS NULL
            OR (
                typeof(${messageBackupRunsTable.snapshotName}) = 'text'
                AND length(CAST(${messageBackupRunsTable.snapshotName} AS BLOB)) <=
                    ${MESSAGE_BACKUP_STRING_STORAGE_BYTE_MAX}
            )
        )
    )
`;

const ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL = and(
    ADMITTED_MESSAGE_BACKUP_ID_STORAGE_SQL,
    ADMITTED_MESSAGE_BACKUP_STARTED_AT_SQL,
    ADMITTED_MESSAGE_BACKUP_TRIGGER_STATUS_SQL,
    ADMITTED_MESSAGE_BACKUP_FINISHED_AT_SQL,
    ADMITTED_MESSAGE_BACKUP_LIFECYCLE_SQL,
    ADMITTED_MESSAGE_BACKUP_STATUS_ERROR_SQL,
    ADMITTED_MESSAGE_BACKUP_RUNNING_OUTCOME_SQL,
    ADMITTED_MESSAGE_BACKUP_SUCCESS_OUTCOME_SQL,
    ADMITTED_MESSAGE_BACKUP_COUNT_FIELDS_SQL,
    ADMITTED_MESSAGE_BACKUP_OPTIONAL_TEXT_STORAGE_SQL
);

const MESSAGE_BACKUP_HISTORY_SCAN_PAGE_SIZE = RUN_HISTORY_LIMIT;
const MESSAGE_BACKUP_STORE_SCAN_MAX_CANDIDATES = 1_000;
const MESSAGE_BACKUP_HISTORY_SCAN_LIMIT_MESSAGE =
    "message backup history ownership scan limit was exceeded";
const MESSAGE_BACKUP_INTERRUPTION_SCAN_LIMIT_MESSAGE =
    "message backup interruption candidate limit was exceeded";
const MESSAGE_BACKUP_HISTORY_REPAIR_OWNERSHIP_MESSAGE =
    "message backup history repair ownership was invalid";
const MESSAGE_BACKUP_INSERTED_RUN_OWNERSHIP_MESSAGE =
    "message backup inserted run ownership was invalid";
const MESSAGE_BACKUP_HISTORY_ID_ORDER_SQL = sql<string>`
    ${messageBackupRunsTable.id} COLLATE BINARY
`;

interface MessageBackupHistoryScan {
    runs: BackupRun[];
    rejectedIds: string[];
    overflow: boolean;
}

/**
 * Production backup-run store (better-sqlite3 via Drizzle, in config.db). Modeled on
 * DrizzleScheduledMessageStore; the unit tests use {@link InMemoryBackupRunStore}.
 */
export class DrizzleBackupRunStore implements BackupRunStore {
    readonly #sqlite: Database.Database;
    readonly #db: BetterSQLite3Database;

    constructor(database: ApplicationDatabaseConnection) {
        this.#sqlite = database.sqlite;
        this.#db = database.drizzle;
    }

    async create(trigger: BackupTrigger, nowMs: number = Date.now()): Promise<BackupRun> {
        if (!isMessageBackupTimestamp(nowMs)) {
            throw new TypeError("message backup start time was invalid");
        }
        const admittedTrigger: unknown = trigger;
        if (admittedTrigger !== "manual" && admittedTrigger !== "scheduled") {
            throw new TypeError("message backup trigger was invalid");
        }
        const run: BackupRun = {
            id: randomUUID(),
            trigger: admittedTrigger,
            status: "running",
            startedAt: nowMs
        };
        // Acceptance is all-or-nothing: if either insertion or history pruning fails,
        // roll the insert back so callers never reject a start while leaving an orphaned
        // `running` row behind.
        this.#sqlite.transaction(() => {
            this.#db
                .insert(messageBackupRunsTable)
                .values({ id: run.id, trigger: admittedTrigger, status: "running", startedAt: nowMs })
                .run();
            this.#prune(run.id);
        })();
        return run;
    }

    async finish(id: string, outcome: BackupRunOutcome, nowMs: number = Date.now()): Promise<void> {
        if (!isMessageBackupTimestamp(nowMs)) {
            throw new TypeError("message backup finish time was invalid");
        }
        if (!isMessageBackupId(id)) {
            throw new TypeError("message backup run id was invalid");
        }
        const admittedOutcome = classifyMessageBackupOutcome(outcome);
        if (!admittedOutcome) {
            throw new TypeError("message backup outcome was invalid");
        }
        this.#db
            .update(messageBackupRunsTable)
            .set({
                status: admittedOutcome.status,
                finishedAt: nowMs,
                error: admittedOutcome.error,
                chatsExported: admittedOutcome.chatsExported,
                attachmentsCopied: admittedOutcome.attachmentsCopied,
                bytesCopied: admittedOutcome.bytesCopied,
                snapshotName: admittedOutcome.snapshotName
            })
            .where(and(
                eq(messageBackupRunsTable.id, id),
                ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL
            ))
            .run();
    }

    async list(limit = RUN_HISTORY_LIMIT): Promise<BackupRun[]> {
        const admittedLimit: unknown = limit;
        if (!isNonNegativeSafeInteger(admittedLimit)) {
            throw new TypeError("message backup history limit was invalid");
        }
        if (admittedLimit === 0) return [];
        const target = Math.min(admittedLimit, RUN_HISTORY_LIMIT);
        return this.#sqlite.transaction(() => {
            const scan = this.#scanAdmittedHistory(target);
            if (scan.overflow) throw new Error(MESSAGE_BACKUP_HISTORY_SCAN_LIMIT_MESSAGE);
            return scan.runs;
        })();
    }

    async latest(): Promise<BackupRun | undefined> {
        const [first] = await this.list(1);
        return first;
    }

    async markInterrupted(nowMs: number = Date.now()): Promise<number> {
        if (!isMessageBackupTimestamp(nowMs)) {
            throw new TypeError("message backup interruption time was invalid");
        }
        return this.#sqlite.transaction(() => {
            const candidates = this.#db
                .select({ id: messageBackupRunsTable.id })
                .from(messageBackupRunsTable)
                .where(and(
                    eq(messageBackupRunsTable.status, "running"),
                    ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL
                ))
                .limit(MESSAGE_BACKUP_STORE_SCAN_MAX_CANDIDATES + 1)
                .all();
            if (candidates.length > MESSAGE_BACKUP_STORE_SCAN_MAX_CANDIDATES) {
                throw new Error(MESSAGE_BACKUP_INTERRUPTION_SCAN_LIMIT_MESSAGE);
            }
            let changed = 0;
            for (const candidate of candidates) {
                if (!isMessageBackupId(candidate.id)) continue;
                changed += this.#db
                    .update(messageBackupRunsTable)
                    .set({ status: "failed", error: INTERRUPTED_ERROR, finishedAt: nowMs })
                    .where(and(
                        eq(messageBackupRunsTable.id, candidate.id),
                        eq(messageBackupRunsTable.status, "running"),
                        ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL
                    ))
                    .run().changes;
            }
            return changed;
        }).immediate();
    }

    #scanAdmittedHistory(target: number): MessageBackupHistoryScan {
        const admitted: BackupRun[] = [];
        const rejectedIds: string[] = [];
        let scanned = 0;
        let cursor: { startedAt: number; id: string } | undefined;

        while (admitted.length < target && scanned < MESSAGE_BACKUP_STORE_SCAN_MAX_CANDIDATES) {
            const pageSize = Math.min(
                MESSAGE_BACKUP_HISTORY_SCAN_PAGE_SIZE,
                MESSAGE_BACKUP_STORE_SCAN_MAX_CANDIDATES - scanned
            );
            const afterCursor = cursor === undefined
                ? undefined
                : sql<boolean>`
                    (
                        ${messageBackupRunsTable.startedAt} < ${cursor.startedAt}
                        OR (
                            ${messageBackupRunsTable.startedAt} = ${cursor.startedAt}
                            AND ${messageBackupRunsTable.id} COLLATE BINARY < ${cursor.id}
                        )
                    )
                `;
            const rows = this.#db
                .select()
                .from(messageBackupRunsTable)
                .where(and(ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL, afterCursor))
                .orderBy(
                    desc(messageBackupRunsTable.startedAt),
                    desc(MESSAGE_BACKUP_HISTORY_ID_ORDER_SQL)
                )
                .limit(pageSize)
                .all();

            for (const row of rows) {
                scanned += 1;
                cursor = { startedAt: row.startedAt, id: row.id };
                const run = rowToRun(row);
                if (run) admitted.push(run);
                else rejectedIds.push(row.id);
                if (admitted.length === target) {
                    return { runs: admitted, rejectedIds, overflow: false };
                }
            }
            if (rows.length < pageSize) {
                return { runs: admitted, rejectedIds, overflow: false };
            }
        }

        if (!cursor) return { runs: admitted, rejectedIds, overflow: false };
        const hasMore = this.#db
            .select({ id: messageBackupRunsTable.id })
            .from(messageBackupRunsTable)
            .where(and(
                ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL,
                sql<boolean>`
                    (
                        ${messageBackupRunsTable.startedAt} < ${cursor.startedAt}
                        OR (
                            ${messageBackupRunsTable.startedAt} = ${cursor.startedAt}
                            AND ${messageBackupRunsTable.id} COLLATE BINARY < ${cursor.id}
                        )
                    )
                `
            ))
            .limit(1)
            .get();
        return { runs: admitted, rejectedIds, overflow: hasMore !== undefined };
    }

    /** Keep the inserted run plus the newest remaining rows within {@link RUN_HISTORY_LIMIT}. */
    #prune(protectedId: string): void {
        const scan = this.#scanAdmittedHistory(RUN_HISTORY_LIMIT);
        if (scan.overflow) {
            if (scan.rejectedIds.length === 0) {
                throw new Error(MESSAGE_BACKUP_HISTORY_SCAN_LIMIT_MESSAGE);
            }
            let repaired = 0;
            for (
                let offset = 0;
                offset < scan.rejectedIds.length;
                offset += MESSAGE_BACKUP_HISTORY_SCAN_PAGE_SIZE
            ) {
                const result = this.#db
                    .delete(messageBackupRunsTable)
                    .where(and(
                        ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL,
                        inArray(
                            MESSAGE_BACKUP_HISTORY_ID_ORDER_SQL,
                            scan.rejectedIds.slice(
                                offset,
                                offset + MESSAGE_BACKUP_HISTORY_SCAN_PAGE_SIZE
                            )
                        )
                    ))
                    .run();
                repaired += result.changes;
            }
            if (repaired !== scan.rejectedIds.length) {
                throw new Error(MESSAGE_BACKUP_HISTORY_REPAIR_OWNERSHIP_MESSAGE);
            }
            this.#requireAdmittedRun(protectedId);
            return;
        }
        const protectedIsRanked = scan.runs.some(run => run.id === protectedId);
        if (!protectedIsRanked && scan.runs.length < RUN_HISTORY_LIMIT) {
            throw new Error(MESSAGE_BACKUP_INSERTED_RUN_OWNERSHIP_MESSAGE);
        }
        if (!protectedIsRanked) this.#requireAdmittedRun(protectedId);
        const keep = protectedIsRanked
            ? scan.runs.map(run => run.id)
            : [protectedId, ...scan.runs.slice(0, RUN_HISTORY_LIMIT - 1).map(run => run.id)];
        if (keep.length === 0) throw new Error("message backup retention ownership was invalid");
        this.#db
            .delete(messageBackupRunsTable)
            .where(or(isNull(messageBackupRunsTable.id), notInArray(messageBackupRunsTable.id, keep)))
            .run();
        this.#requireAdmittedRun(protectedId);
    }

    #requireAdmittedRun(id: string): void {
        const row = this.#db
            .select()
            .from(messageBackupRunsTable)
            .where(and(
                ADMITTED_MESSAGE_BACKUP_PRE_LIMIT_SQL,
                sql<boolean>`${messageBackupRunsTable.id} COLLATE BINARY = ${id}`
            ))
            .get();
        if (!row || rowToRun(row)?.id !== id) {
            throw new Error(MESSAGE_BACKUP_INSERTED_RUN_OWNERSHIP_MESSAGE);
        }
    }
}

interface AdmittedMessageBackupOutcome {
    status: "success" | "failed";
    error: string | null;
    chatsExported: number | null;
    attachmentsCopied: number | null;
    bytesCopied: number | null;
    snapshotName: string | null;
}

interface OwnMessageBackupOutcomeValue {
    present: boolean;
    value?: unknown;
}

function ownMessageBackupOutcomeValue(
    record: Record<string, unknown>,
    key: string
): OwnMessageBackupOutcomeValue | null {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { present: false };
    if (!Object.hasOwn(descriptor, "value")) return null;
    return { present: true, value: descriptor.value };
}

function classifyMessageBackupOutcome(value: unknown): AdmittedMessageBackupOutcome | undefined {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return undefined;
        }
        const prototype = Object.getPrototypeOf(value) as unknown;
        if (prototype !== Object.prototype && prototype !== null) return undefined;
        const record = value as Record<string, unknown>;
        const status = ownMessageBackupOutcomeValue(record, "status");
        const error = ownMessageBackupOutcomeValue(record, "error");
        const chatsExported = ownMessageBackupOutcomeValue(record, "chatsExported");
        const attachmentsCopied = ownMessageBackupOutcomeValue(record, "attachmentsCopied");
        const bytesCopied = ownMessageBackupOutcomeValue(record, "bytesCopied");
        const snapshotName = ownMessageBackupOutcomeValue(record, "snapshotName");
        if (!status?.present || !error || !chatsExported || !attachmentsCopied || !bytesCopied || !snapshotName) {
            return undefined;
        }
        if (status.value !== "success" && status.value !== "failed") return undefined;
        if (error.present && error.value != null && !isMessageBackupString(error.value)) return undefined;
        if (
            chatsExported.present &&
            chatsExported.value != null &&
            !isNonNegativeSafeInteger(chatsExported.value)
        ) {
            return undefined;
        }
        if (
            attachmentsCopied.present &&
            attachmentsCopied.value != null &&
            !isNonNegativeSafeInteger(attachmentsCopied.value)
        ) {
            return undefined;
        }
        if (
            bytesCopied.present &&
            bytesCopied.value != null &&
            !isNonNegativeSafeInteger(bytesCopied.value)
        ) {
            return undefined;
        }
        if (
            snapshotName.present &&
            snapshotName.value != null &&
            !isMessageBackupString(snapshotName.value)
        ) {
            return undefined;
        }
        const admittedError = error.present ? (error.value ?? null) as string | null : null;
        const admittedChatsExported = chatsExported.present
            ? (chatsExported.value ?? null) as number | null
            : null;
        const admittedAttachmentsCopied = attachmentsCopied.present
            ? (attachmentsCopied.value ?? null) as number | null
            : null;
        const admittedBytesCopied = bytesCopied.present
            ? (bytesCopied.value ?? null) as number | null
            : null;
        const admittedSnapshotName = snapshotName.present
            ? (snapshotName.value ?? null) as string | null
            : null;
        if (status.value === "success" && admittedError !== null) return undefined;
        if (
            status.value === "success" &&
            (
                admittedChatsExported === null ||
                admittedAttachmentsCopied === null ||
                admittedBytesCopied === null ||
                admittedSnapshotName === null
            )
        ) {
            return undefined;
        }
        return {
            status: status.value,
            error: admittedError,
            chatsExported: admittedChatsExported,
            attachmentsCopied: admittedAttachmentsCopied,
            bytesCopied: admittedBytesCopied,
            snapshotName: admittedSnapshotName
        };
    } catch {
        return undefined;
    }
}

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
