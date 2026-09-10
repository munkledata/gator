import { randomUUID } from "node:crypto";
import type { ApplicationDatabaseConnection } from "./ApplicationDatabase";
import { DELETION_OBSERVATIONS_TABLE, DELETION_OBSERVATION_STATE_TABLE } from "./applicationDatabaseMigrations";

const SQLITE_INT64_MAX = 9_223_372_036_854_775_807n;
const CANONICAL_EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface DeletionObservationInput {
    guid: string;
    chatGuid: string | null;
    /** Exact raw Apple/Cocoa nanoseconds. */
    deleteDate: bigint;
}

export interface DeletionObservationCheckpoint {
    epoch: string;
    /** Fixed durable head captured when this stream was established or conservatively reset. */
    historyBoundary: bigint;
    /** Reserved v2 field. Lossless establishment always replays retained history from zero. */
    historyAfterDeleteDate: null;
    /** Last durable observation sequence represented by the response. */
    sequence: bigint;
}

export interface DeletionObservationPage {
    rows: Array<DeletionObservationInput & { sequence: bigint }>;
    checkpoint: DeletionObservationCheckpoint;
    hasMore: boolean;
}

export interface DeletionObservationAuthority {
    readonly epoch: string;
    readonly head: bigint;
}

export interface DeletionObservationStoreOptions {
    now?: () => number;
    createEpoch?: () => string;
}

interface StoredObservationRow {
    identity: unknown;
    sequence: unknown;
    messageGuid: unknown;
    chatGuid: unknown;
    deleteDate: unknown;
}

function isUnsignedSqliteInteger(value: unknown): value is bigint {
    return typeof value === "bigint" && value >= 0n && value <= SQLITE_INT64_MAX;
}

function currentTimestamp(now: () => number): number {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("deletion observation clock is invalid");
    }
    return value;
}

function canonicalIdentity(row: DeletionObservationInput): string {
    if (
        typeof row.guid !== "string" ||
        row.guid.length === 0 ||
        (row.chatGuid !== null && typeof row.chatGuid !== "string") ||
        !isUnsignedSqliteInteger(row.deleteDate)
    ) {
        throw new TypeError("invalid deletion observation");
    }
    // JSON gives null and every possible string an unambiguous representation without relying on
    // a delimiter that could also occur inside an Apple GUID.
    return JSON.stringify([row.guid, row.chatGuid, row.deleteDate.toString()]);
}

function parseStoredObservation(row: StoredObservationRow): DeletionObservationInput & { sequence: bigint } {
    if (
        !isUnsignedSqliteInteger(row.sequence) ||
        row.sequence === 0n ||
        typeof row.messageGuid !== "string" ||
        row.messageGuid.length === 0 ||
        (row.chatGuid !== null && typeof row.chatGuid !== "string") ||
        !isUnsignedSqliteInteger(row.deleteDate)
    ) {
        throw new Error("deletion observation storage is invalid");
    }
    const parsed = {
        sequence: row.sequence,
        guid: row.messageGuid,
        chatGuid: row.chatGuid,
        deleteDate: row.deleteDate
    };
    if (typeof row.identity !== "string" || row.identity !== canonicalIdentity(parsed)) {
        throw new Error("deletion observation storage is invalid");
    }
    return parsed;
}

/**
 * Durable monotonic ordering for deletions first observed in Apple's mutable Recently Deleted set.
 *
 * The store borrows config.db from ApplicationDatabase and never closes it. Source rows are fully
 * materialized before this call; cursor validation, insertion, head capture, and page selection
 * then share one short immediate transaction. Retrying is safe because the canonical event identity
 * is unique.
 */
export class DeletionObservationStore {
    readonly #connection: Pick<ApplicationDatabaseConnection, "sqlite">;
    readonly #now: () => number;
    readonly #createEpoch: () => string;
    #runtimeEpochStarted = false;

    constructor(
        connection: Pick<ApplicationDatabaseConnection, "sqlite">,
        options: DeletionObservationStoreOptions = {}
    ) {
        this.#connection = connection;
        this.#now = options.now ?? Date.now;
        this.#createEpoch = options.createEpoch ?? randomUUID;
    }

    /**
     * Start one process-scoped cursor generation before routes or background observation begin.
     *
     * A config.db restored to an older snapshot can reuse rolled-back AUTOINCREMENT values. A
     * fresh epoch on every daemon start makes every cursor issued by an earlier process stale
     * before the background watcher can refill those values. Replaying retained history is
     * conservative and app-side tombstones are idempotent.
     */
    startRuntimeEpoch(): void {
        if (this.#runtimeEpochStarted) return;
        const sqlite = this.#connection.sqlite;
        const rotate = sqlite.transaction(() => {
            const previous = this.#readOrRepairEpoch();
            return this.#replaceEpoch(previous);
        });
        rotate.immediate();
        this.#runtimeEpochStarted = true;
    }

    /** Append exact observations without reading or advancing any client checkpoint. */
    observe(sourceRows: readonly DeletionObservationInput[]): void {
        const observedAt = currentTimestamp(this.#now);
        const prepared = sourceRows.map(row => ({ row, identity: canonicalIdentity(row) }));
        const sqlite = this.#connection.sqlite;
        const write = sqlite.transaction(() => {
            this.#readOrRepairEpoch();
            this.#insertPrepared(prepared, observedAt);
        });
        write.immediate();
    }

    /** Read the process generation and durable head as one serialized repair authority. */
    readAuthority(): DeletionObservationAuthority {
        const sqlite = this.#connection.sqlite;
        const read = sqlite.transaction(() => ({
            epoch: this.#readOrRepairEpoch(),
            head: this.#readHead()
        }));
        return read.immediate();
    }

    observeAndReadPage(
        sourceRows: readonly DeletionObservationInput[],
        requested: DeletionObservationCheckpoint | null,
        limit: number
    ): DeletionObservationPage {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER) {
            throw new TypeError("deletion observation page limit must be a positive safe integer");
        }
        if (requested !== null) {
            if (
                !CANONICAL_EPOCH.test(requested.epoch) ||
                !isUnsignedSqliteInteger(requested.historyBoundary) ||
                !isUnsignedSqliteInteger(requested.sequence) ||
                requested.historyAfterDeleteDate !== null
            ) {
                throw new TypeError("invalid deletion observation checkpoint");
            }
        }

        const observedAt = currentTimestamp(this.#now);
        const prepared = sourceRows.map(row => ({ row, identity: canonicalIdentity(row) }));
        const sqlite = this.#connection.sqlite;
        const writeAndRead = sqlite.transaction((): DeletionObservationPage => {
            const epoch = this.#readOrRepairEpoch();
            const preInsertHead = this.#readHead();
            const canResume =
                requested !== null &&
                requested.epoch === epoch &&
                requested.historyBoundary <= preInsertHead &&
                requested.sequence <= preInsertHead &&
                requested.sequence <= requested.historyBoundary;

            this.#insertPrepared(prepared, observedAt);
            const head = this.#readHead();
            // A different epoch or an ahead cursor resets only this request. The daemon rotates its
            // epoch before background ingestion starts, so a restored database cannot reuse an old
            // process's sequence stream. Never let an untrusted cursor rotate global state.
            const start: DeletionObservationCheckpoint = canResume
                ? requested.sequence < requested.historyBoundary
                    ? requested
                    : {
                          ...requested,
                          historyBoundary: head
                      }
                : {
                      epoch,
                      historyBoundary: head,
                      historyAfterDeleteDate: null,
                      sequence: 0n
                  };

            const raw = sqlite
                .prepare(
                    "SELECT identity, sequence, message_guid AS messageGuid, chat_guid AS chatGuid," +
                        " delete_date AS deleteDate FROM " +
                        DELETION_OBSERVATIONS_TABLE +
                        " WHERE sequence > @sequence AND sequence <= @historyBoundary" +
                        " ORDER BY sequence LIMIT @pageLimit"
                )
                .safeIntegers()
                .all({
                    sequence: start.sequence,
                    historyBoundary: start.historyBoundary,
                    pageLimit: limit + 1
                }) as StoredObservationRow[];
            const rows = raw.slice(0, limit).map(parseStoredObservation);
            const hasMore = raw.length > limit;
            let sequence = rows.at(-1)?.sequence ?? start.sequence;
            if (!hasMore && sequence < start.historyBoundary) sequence = start.historyBoundary;
            return {
                rows,
                checkpoint: { ...start, sequence },
                hasMore
            };
        });
        return writeAndRead.immediate();
    }

    #insertPrepared(
        prepared: ReadonlyArray<{ row: DeletionObservationInput; identity: string }>,
        observedAt: number
    ): void {
        const sqlite = this.#connection.sqlite;
        const insert = sqlite.prepare(
            "INSERT INTO " +
                DELETION_OBSERVATIONS_TABLE +
                " (identity, message_guid, chat_guid, delete_date, observed_at) VALUES (?, ?, ?, ?, ?) " +
                "ON CONFLICT(identity) DO NOTHING"
        );
        const readIdentity = sqlite
            .prepare(
                "SELECT identity, sequence, message_guid AS messageGuid, chat_guid AS chatGuid," +
                    " delete_date AS deleteDate FROM " +
                    DELETION_OBSERVATIONS_TABLE +
                    " WHERE identity = ? LIMIT 1"
            )
            .safeIntegers();
        const deleteIdentity = sqlite.prepare(
            "DELETE FROM " + DELETION_OBSERVATIONS_TABLE + " WHERE identity = ?"
        );
        for (const candidate of prepared) {
            // SQLite consumes an AUTOINCREMENT value even when ON CONFLICT suppresses the row. The
            // immediate transaction serializes writers, so this preflight avoids sequence gaps;
            // the unique index remains the final corruption/concurrency safeguard.
            const stored = readIdentity.get(candidate.identity) as StoredObservationRow | undefined;
            if (stored !== undefined) {
                let exact = false;
                try {
                    const parsed = parseStoredObservation(stored);
                    exact =
                        parsed.guid === candidate.row.guid &&
                        parsed.chatGuid === candidate.row.chatGuid &&
                        parsed.deleteDate === candidate.row.deleteDate;
                } catch {
                    // A matching identity with a mismatched/malformed payload is corrupt. Replace
                    // it at a fresh sequence so clients already past the old row can observe repair.
                }
                if (exact) continue;
                deleteIdentity.run(candidate.identity);
            }
            insert.run(
                candidate.identity,
                candidate.row.guid,
                candidate.row.chatGuid,
                candidate.row.deleteDate,
                observedAt
            );
        }
    }

    #readHead(): bigint {
        const value = this.#connection.sqlite
            .prepare("SELECT COALESCE(MAX(sequence), 0) FROM " + DELETION_OBSERVATIONS_TABLE)
            .safeIntegers()
            .pluck()
            .get();
        if (!isUnsignedSqliteInteger(value)) {
            throw new Error("deletion observation storage is invalid");
        }
        return value;
    }

    #readOrRepairEpoch(): string {
        const sqlite = this.#connection.sqlite;
        const row = sqlite
            .prepare("SELECT epoch FROM " + DELETION_OBSERVATION_STATE_TABLE + " WHERE singleton = 1")
            .get() as { epoch: unknown } | undefined;
        if (typeof row?.epoch === "string" && CANONICAL_EPOCH.test(row.epoch)) return row.epoch;

        return this.#replaceEpoch();
    }

    #replaceEpoch(previous?: string): string {
        const epoch = this.#createEpoch();
        if (!CANONICAL_EPOCH.test(epoch) || epoch === previous) {
            throw new Error("deletion observation epoch generator is invalid");
        }
        this.#connection.sqlite
            .prepare(
                "INSERT INTO " +
                    DELETION_OBSERVATION_STATE_TABLE +
                    " (singleton, epoch) VALUES (1, ?) " +
                    "ON CONFLICT(singleton) DO UPDATE SET epoch = excluded.epoch"
            )
            .run(epoch);
        return epoch;
    }
}
