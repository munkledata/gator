import type DatabaseType from "better-sqlite3";
import { introspectTable, tableExists } from "./schema";
import type { Cursor } from "./cursor";

/**
 * The macOS 13+ "Recently Deleted" join table. Absent on older macOS — the reader gates on it
 * existing and reports disabled/empty when it doesn't, so the SELECT never references a missing
 * table (invariant 5: readers degrade, never throw).
 */
export const RECOVERABLE_JOIN_TABLE = "chat_recoverable_message_join";

/**
 * One detected deletion. `deleteDate` is RAW Apple/Cocoa nanoseconds — the same unit the cursor
 * stores and the serializer/fanout converts to Unix ms via `appleDateToUnixMs` (verified against
 * the live DB: `delete_date` values are ~8.0e17, well above the ns/seconds threshold).
 */
export interface DeletedMessageRow {
    guid: string;
    chatGuid: string | null;
    deleteDate: number;
}

export interface DeletedReadResult {
    rows: DeletedMessageRow[];
    /** The new deletion high-water mark (raw Apple nanos) after this read — feeds cursor.maxDeleteDate. */
    maxDeleteDate: number;
}

/** Exact keyset position for the bounded REST continuation path. BigInts retain Apple's raw nanos. */
export interface DeletedMessagePageCursor {
    deleteDate: bigint;
    messageRowId: bigint;
    chatRowId: bigint;
}

export interface DeletedMessagePageResult {
    rows: DeletedMessageRow[];
    /** Durable checkpoint after this page; unchanged when no row followed the supplied cursor. */
    cursor: DeletedMessagePageCursor;
    /** True only when a 501st qualifying row proved another page exists. */
    hasMore: boolean;
}

/** Exact current-source row used to populate the durable server-owned observation ledger. */
export interface ExactDeletedMessageRow {
    guid: string;
    chatGuid: string | null;
    deleteDate: bigint;
}

export interface ExactDeletionPollResult extends DeletedReadResult {
    /** Full exact source snapshot persisted before the realtime cursor may advance. */
    observations: ExactDeletedMessageRow[];
}

function isAppleNanosecondDeleteDate(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

const DELETION_CANDIDATE_SQL =
    `typeof(crmj.delete_date) = 'integer' AND crmj.delete_date >= 0 ` +
    `AND typeof(crmj.chat_id) = 'integer' AND crmj.chat_id >= 0 ` +
    `AND typeof(m.guid) = 'text' AND m.guid <> ''`;

/**
 * Gate for {@link DeletedMessageReader}: true only when the Recently-Deleted table EXISTS *and*
 * exposes `delete_date`, `message_id`, and `chat_id`. macOS < 13 lacks the table; a schema variant
 * could omit a required column, in which case the reader's joins or `SELECT delete_date` would throw —
 * so we must NOT advertise the capability (supports_message_deleted) there. Totally guarded
 * (invariant 5): any probe failure (missing table/column, transient SqliteError) → false, so the
 * reader stays a permanent no-op instead of throwing at construction.
 */
function hasRecoverableDeleteDate(db: DatabaseType.Database): boolean {
    try {
        if (!tableExists(db, RECOVERABLE_JOIN_TABLE)) return false;
        const columns = introspectTable(db, RECOVERABLE_JOIN_TABLE);
        return columns.has("delete_date") && columns.has("message_id") && columns.has("chat_id");
    } catch {
        return false;
    }
}

/**
 * Detects message deletions by watching `chat_recoverable_message_join` (macOS 13+ "Recently
 * Deleted"). The insert/update cursor ({@link MessageReader}) only ever sees rows appear or change
 * in the `message` table — a delete produces no such change — so a client would show deleted
 * content forever. This reader closes that gap with its own high-water mark.
 *
 * OUT OF SCOPE (v1): a "hard" delete that skips Recently Deleted — deleting a whole chat, or a
 * message on a device syncing an already-emptied trash — leaves NO row here; it surfaces only in
 * the `deleted_messages` / `sync_deleted_messages` tombstone tables (guid only, no chat). A future
 * reader wanting whole-chat / hard-delete detection should add a second delta over those tables.
 *
 * RECOVERY NUANCE (v1): a user can RECOVER a message within 30 days. Recovery removes the row from
 * this table and the message's own dates do NOT change, so it will NOT re-emit as `new-message`
 * (the ROWID is below the insert cursor and no tracked date advanced). Clients that removed the
 * message on `message-deleted` won't see it come back until a full resync. Accepted for v1.
 */
export class DeletedMessageReader {
    readonly #db: DatabaseType.Database;
    readonly #enabled: boolean;

    constructor(db: DatabaseType.Database) {
        this.#db = db;
        // Enabled only when this macOS has the Recently-Deleted table and its three required columns.
        // macOS < 13 lacks the table; a schema variant could omit a column and make the joins throw,
        // so we must NOT advertise the capability there. When disabled, currentMaxDeleteDate() and
        // all read paths return 0/empty and never touch the DB.
        this.#enabled = hasRecoverableDeleteDate(db);
    }

    /** True when this macOS exposes the Recently-Deleted table and required columns (drives
     *  supports_message_deleted — so we never advertise deletion detection whose reads would fail). */
    get enabled(): boolean {
        return this.#enabled;
    }

    /** Connection-local change proof; never compare this token across reader/connection owners. */
    readChangeToken(): string {
        const version = this.#db.pragma("data_version", { simple: true });
        const ownChanges = this.#db.prepare("SELECT total_changes()").safeIntegers().pluck().get();
        return `${version}:${ownChanges}`;
    }

    /**
     * The DB's current max `delete_date` (raw Apple nanos), or 0 when the table is absent/empty.
     *
     * This SEEDS `cursor.maxDeleteDate` on first run / upgrade (see FileCursorStore). Seeding to
     * the current max — not 0 — is load-bearing: the recoverable table already holds up to 30 days
     * of pre-existing deletions, and a 0 seed would replay every one of them as `message-deleted`
     * the first time a P6 server polls. With the seed, the first poll's `delete_date > @seed`
     * clause matches nothing (nothing exceeds the max), so historical deletions never emit.
     */
    currentMaxDeleteDate(): number {
        if (!this.#enabled) return 0;
        try {
            const row = this.#db
                .prepare(
                    `SELECT MAX(crmj.delete_date) AS m FROM ${RECOVERABLE_JOIN_TABLE} crmj ` +
                        `JOIN message m ON m.ROWID = crmj.message_id ` +
                        `LEFT JOIN chat c ON c.ROWID = crmj.chat_id ` +
                        `WHERE ${DELETION_CANDIDATE_SQL}`
                )
                .get() as { m: unknown } | undefined;
            return isAppleNanosecondDeleteDate(row?.m) ? row.m : 0;
        } catch {
            // A transient SqliteError (BUSY/IOERR), or — defensively — a delete_date that vanished
            // after the construction probe, must degrade to 0, never throw (invariant 5). This value
            // SEEDS FileCursorStore.load(); a throw here would reject load() → listener.init() →
            // daemon startup crash.
            return 0;
        }
    }

    /**
     * Materialize one coherent, exact snapshot of every currently recoverable deletion.
     *
     * This intentionally rescans from the beginning: the observation ledger must notice rows that
     * Apple exposes later with an older timestamp or lower source ROWID. Ordering makes initial
     * history deterministic, while `safeIntegers()` keeps raw nanoseconds exact above 2^53.
     */
    readCurrentExact(): ExactDeletedMessageRow[] {
        if (!this.#enabled) return [];
        const raw = this.#db
            .prepare(
                `SELECT m.guid AS guid, c.guid AS chatGuid, crmj.delete_date AS deleteDate ` +
                    `FROM ${RECOVERABLE_JOIN_TABLE} crmj ` +
                    `JOIN message m ON m.ROWID = crmj.message_id ` +
                    `LEFT JOIN chat c ON c.ROWID = crmj.chat_id ` +
                    `WHERE ${DELETION_CANDIDATE_SQL} ` +
                    `ORDER BY crmj.delete_date ASC, m.ROWID ASC, crmj.chat_id ASC`
            )
            .safeIntegers()
            .all() as Array<{ guid: unknown; chatGuid: unknown; deleteDate: unknown }>;
        const rows: ExactDeletedMessageRow[] = [];
        for (const row of raw) {
            if (
                typeof row.guid !== "string" ||
                row.guid.length === 0 ||
                typeof row.deleteDate !== "bigint" ||
                row.deleteDate < 0n
            ) {
                continue;
            }
            rows.push({
                guid: row.guid,
                chatGuid: typeof row.chatGuid === "string" ? row.chatGuid : null,
                deleteDate: row.deleteDate
            });
        }
        return rows;
    }

    /**
     * Use one exact full-source statement for both durable observation and realtime delta output.
     * This prevents a row seen by the listener from disappearing between two separate queries.
     */
    readCurrentExactSince(cursor: Cursor): ExactDeletionPollResult {
        const observations = this.readCurrentExact();
        const rows: DeletedMessageRow[] = [];
        let maxDeleteDate = cursor.maxDeleteDate;
        for (const row of observations) {
            const deleteDate = Number(row.deleteDate);
            if (deleteDate <= cursor.maxDeleteDate) continue;
            rows.push({ guid: row.guid, chatGuid: row.chatGuid, deleteDate });
            if (deleteDate > maxDeleteDate) maxDeleteDate = deleteDate;
        }
        return { observations, rows, maxDeleteDate };
    }

    /**
     * Read every deletion whose `delete_date` advanced past the cursor and report the new mark.
     *
     * Delta query — `delete_date > @maxDeleteDate`, joining `message` to recover the deleted
     * message's guid and `chat` for the chat guid. The only value is the bound `@maxDeleteDate`;
     * the table/column identifiers are fixed literals (a hardcoded constant, not user input).
     *
     * NEVER-MISS / NEVER-RE-EMIT (invariant 6) — `maxDeleteDate` is the single high-water mark of
     * the largest `delete_date` already emitted:
     *  - Never re-emit: every returned row has `delete_date > maxDeleteDate_before`. We then set
     *    `maxDeleteDate = max(delete_date)` over the batch, so every emitted row now satisfies
     *    `delete_date <= maxDeleteDate`, and the next poll's `> maxDeleteDate` excludes them all. A
     *    row only reappears if its `delete_date` grows — i.e. the user recovered then re-deleted
     *    the message, minting a strictly larger delete_date, which is a genuinely new deletion that
     *    SHOULD re-emit.
     *  - Never miss: `delete_date` is wall-clock deletion time, monotonically non-decreasing. We
     *    seed the mark to the DB's current max on first run (currentMaxDeleteDate), so a poll only
     *    ever skips deletions that predate this server — which we intentionally never emit. Any
     *    deletion made while the server runs has `delete_date >= seed`; the first exceeding the
     *    last-emitted max qualifies and is caught on the next poll.
     *  - Tie caveat (documented; matches the message cursor's `>`-on-dates for edits/receipts): a
     *    batch delete may stamp N rows with the SAME `delete_date` D. They are all caught together
     *    in the first poll that sees D (`> maxDeleteDate` returns every row with delete_date D at
     *    once), advancing the mark to D. The only unhandled case is identical-D rows becoming
     *    visible to a LATER poll after the mark already reached D — which needs Apple to write
     *    same-nanosecond rows non-atomically across a watcher-fired poll boundary, not observable
     *    in practice. `>=` would re-emit already-seen deletions (worse), so we match `>`.
     */
    readSince(cursor: Cursor): DeletedReadResult {
        return this.readAfterMark(cursor.maxDeleteDate);
    }

    /**
     * The same delta query with a caller-supplied high-water mark (raw Apple nanos) and an
     * optional row cap — the entry point for the REST catch-up endpoint (`GET
     * /api/v1/message/deleted`, R1), which converts the app's Unix-ms watermark to nanos and
     * pages by re-calling with the max `deleteDate` it received. `limit` is a soft page cap:
     * an ordered read returns the OLDEST pending deletions and expands through every row tied at
     * its boundary timestamp so the caller's next watermark never skips a tie. Omitted = unbounded
     * (the event path).
     */
    readAfterMark(maxDeleteDate: number, limit?: number): DeletedReadResult {
        if (!this.#enabled) return { rows: [], maxDeleteDate };
        const select =
            `SELECT m.guid AS guid, c.guid AS chatGuid, crmj.delete_date AS deleteDate ` +
            `FROM ${RECOVERABLE_JOIN_TABLE} crmj ` +
            `JOIN message m ON m.ROWID = crmj.message_id ` +
            `LEFT JOIN chat c ON c.ROWID = crmj.chat_id `;
        const sql =
            select +
            `WHERE ${DELETION_CANDIDATE_SQL} AND crmj.delete_date > @maxDeleteDate ` +
            `ORDER BY crmj.delete_date ASC` +
            (limit != null ? ` LIMIT @limit` : "");
        const params: Record<string, number> = { maxDeleteDate };
        if (limit != null) params["limit"] = limit;
        let raw = this.#db.prepare(sql).all(params) as {
            guid: unknown;
            chatGuid: unknown;
            deleteDate: unknown;
        }[];
        if (limit != null && raw.length > 0 && raw.length === limit) {
            const boundary = raw[raw.length - 1]!.deleteDate;
            if (isAppleNanosecondDeleteDate(boundary)) {
                raw = this.#db
                    .prepare(
                        select +
                            `WHERE ${DELETION_CANDIDATE_SQL} AND crmj.delete_date > @maxDeleteDate ` +
                            `AND crmj.delete_date <= @boundary ` +
                            `ORDER BY crmj.delete_date ASC`
                    )
                    .all({ maxDeleteDate, boundary }) as typeof raw;
            }
        }

        const rows: DeletedMessageRow[] = [];
        let mark = maxDeleteDate;
        for (const r of raw) {
            // INNER JOIN on message, so guid is normally present; skip defensively if the message
            // row somehow vanished — we can't emit a deletion for a message we can't name.
            const guid = typeof r.guid === "string" && r.guid.length > 0 ? r.guid : null;
            if (guid == null || !isAppleNanosecondDeleteDate(r.deleteDate)) continue;
            const deleteDate = r.deleteDate;
            rows.push({ guid, chatGuid: typeof r.chatGuid === "string" ? r.chatGuid : null, deleteDate });
            if (deleteDate > mark) mark = deleteDate;
        }
        return { rows, maxDeleteDate: mark };
    }

    /**
     * Hard-capped keyset page for the additive REST continuation contract.
     *
     * Unlike {@link readAfterMark}, this path never expands a timestamp tie beyond `limit`. The
     * exact raw-nanosecond date plus the message identity and source chat id form a deterministic
     * cursor, so a tombstone remains pageable even after its chat row disappears. More than 500 rows
     * at one timestamp can drain across pages without converting the cursor through an unsafe
     * JavaScript number. The query reads one extra row only to establish `hasMore`; that row is
     * returned by the next call.
     */
    readPageAfter(cursor: DeletedMessagePageCursor, limit: number): DeletedMessagePageResult {
        if (!this.#enabled) return { rows: [], cursor, hasMore: false };
        if (!Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER) {
            throw new TypeError("deleted message page limit must be a positive safe integer");
        }

        const raw = this.#db
            .prepare(
                `SELECT m.guid AS guid, c.guid AS chatGuid, crmj.delete_date AS deleteDate, ` +
                    `m.ROWID AS messageRowId, crmj.chat_id AS chatRowId ` +
                    `FROM ${RECOVERABLE_JOIN_TABLE} crmj ` +
                    `JOIN message m ON m.ROWID = crmj.message_id ` +
                    `LEFT JOIN chat c ON c.ROWID = crmj.chat_id ` +
                    `WHERE ${DELETION_CANDIDATE_SQL} AND (` +
                    `crmj.delete_date > @deleteDate OR ` +
                    `(crmj.delete_date = @deleteDate AND m.ROWID > @messageRowId) OR ` +
                    `(crmj.delete_date = @deleteDate AND m.ROWID = @messageRowId AND crmj.chat_id > @chatRowId)` +
                    `) ORDER BY crmj.delete_date ASC, m.ROWID ASC, crmj.chat_id ASC LIMIT @pageLimit`
            )
            .safeIntegers()
            .all({
                deleteDate: cursor.deleteDate,
                messageRowId: cursor.messageRowId,
                chatRowId: cursor.chatRowId,
                pageLimit: limit + 1
            }) as Array<{
            guid: unknown;
            chatGuid: unknown;
            deleteDate: bigint;
            messageRowId: bigint;
            chatRowId: bigint;
        }>;

        const page = raw.slice(0, limit);
        const rows: DeletedMessageRow[] = page.map(row => ({
            guid: row.guid as string,
            chatGuid: typeof row.chatGuid === "string" ? row.chatGuid : null,
            deleteDate: Number(row.deleteDate)
        }));
        const last = page.at(-1);
        return {
            rows,
            cursor:
                last === undefined
                    ? cursor
                    : {
                          deleteDate: last.deleteDate,
                          messageRowId: last.messageRowId,
                          chatRowId: last.chatRowId
                      },
            hasMore: raw.length > limit
        };
    }
}
