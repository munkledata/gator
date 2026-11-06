import type { ColumnSet } from "./schema";
import { isPendingScheduled, SCHEDULE_TYPE } from "./appleConstants";

/** Bound durable state and SQL parameters even if chat.db contains pathological scheduled rows. */
export const MAX_PENDING_SCHEDULED_ROW_IDS = 1024;

/**
 * A durable detection cursor.
 *
 * Replaces the legacy "poll a 1-week window on every WAL write + filter in JS +
 * volatile in-memory de-dup cache" with a high-water mark persisted to disk. New
 * inserts are caught by ROWID; updates to existing rows (edits, retractions,
 * delivery/read-receipt changes) are usually caught by the per-field max dates. It survives
 * restarts and substantially narrows replay, but the maxima are global rather than per-message
 * revisions: a lower-valued update behind another row's maximum can be missed, and uncertain
 * persistence can conservatively re-emit. The accepted residual is documented under FEATURE-08.
 */
export interface Cursor {
    lastRowId: number;
    /** Raw Apple dates (nanoseconds) — compared directly against the stored columns. */
    maxDate: number;
    maxDateEdited: number;
    maxDateRetracted: number;
    maxDateDelivered: number;
    maxDateRead: number;
    /**
     * ROWIDs of Send-Later rows last observed in pending schedule_state 1/2. They are re-read by
     * primary key until they become terminal or disappear, because Apple's state-only transition
     * does not update a timestamp and multiple scheduled rows can share the same `date`.
     */
    pendingScheduledRowIds: number[] | null;
    /**
     * High-water mark for deletion detection (schema-gaps P6): the largest `delete_date` in
     * `chat_recoverable_message_join` already emitted as `message-deleted`, in RAW Apple/Cocoa
     * nanoseconds (same unit as the other date marks — the serializer converts to Unix ms).
     *
     * This mark is NOT part of {@link DATE_FIELDS}/{@link advanceCursor} — those track the
     * `message` table (inserts/edits/receipts). Deletions live in a separate table with no
     * monotonic ROWID cursor, so IMessageListener advances this field independently on each poll,
     * from the rows newer than it that the shared deletion ledger (DeletionObservationCoordinator)
     * returns.
     *
     * CRITICAL: on first run/upgrade it is SEEDED to the DB's current max delete_date (see
     * FileCursorStore), never 0 — a 0 default would replay every historical deletion once.
     */
    maxDeleteDate: number;
}

export const INITIAL_CURSOR: Cursor = {
    lastRowId: 0,
    maxDate: 0,
    maxDateEdited: 0,
    maxDateRetracted: 0,
    maxDateDelivered: 0,
    maxDateRead: 0,
    pendingScheduledRowIds: [],
    maxDeleteDate: 0
};

type DateCursorKey =
    | "maxDate"
    | "maxDateEdited"
    | "maxDateRetracted"
    | "maxDateDelivered"
    | "maxDateRead";

const DATE_FIELDS: readonly [column: string, cursorKey: DateCursorKey][] = [
    ["date", "maxDate"],
    ["date_edited", "maxDateEdited"],
    ["date_retracted", "maxDateRetracted"],
    ["date_delivered", "maxDateDelivered"],
    ["date_read", "maxDateRead"]
];

const isRowId = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function checkedPendingScheduledRowIds(cursor: Cursor): number[] {
    const value: unknown = cursor.pendingScheduledRowIds;
    // `null` is the legacy-file migration sentinel. MessageReader resolves it before a normal read;
    // accepting it as empty here keeps the exported helpers total for older third-party callers.
    if (value === null) return [];
    if (!Array.isArray(value) || value.length > MAX_PENDING_SCHEDULED_ROW_IDS || !value.every(isRowId)) {
        throw new TypeError("message cursor has an invalid pending scheduled row-id list");
    }
    return [...new Set(value)].sort((a, b) => a - b);
}

/**
 * Build the delta WHERE clause + params, including only the date columns that
 * actually exist on this macOS version (e.g. date_edited is absent pre-13). A row
 * qualifies if its ROWID is new OR any tracked date has advanced past the cursor.
 */
export function buildDeltaQuery(
    cursor: Cursor,
    message: ColumnSet
): { where: string; params: Record<string, number> } {
    const clauses = ["message.ROWID > @lastRowId"];
    const params: Record<string, number> = { lastRowId: cursor.lastRowId };
    const tracksScheduled = message.has("schedule_type") && message.has("schedule_state");
    if (tracksScheduled) params["scheduledType"] = SCHEDULE_TYPE.SCHEDULED;
    for (const [column, key] of DATE_FIELDS) {
        if (message.has(column)) {
            // Send-Later lifecycle is a state-only update. Its future/equal `date` must neither
            // drive nor poison the global date watermark; tracked ROWIDs below own that lifecycle.
            clauses.push(
                tracksScheduled && column === "date"
                    ? `(message.date > @${key} AND COALESCE(message.schedule_type, 0) <> @scheduledType)`
                    : `message.${column} > @${key}`
            );
            params[key] = cursor[key];
        }
    }
    return { where: clauses.join(" OR "), params };
}

type SeedCursorKey = "lastRowId" | DateCursorKey;

const SEED_CURSOR_KEYS: readonly SeedCursorKey[] = ["lastRowId", ...DATE_FIELDS.map(([, key]) => key)];

/**
 * Build the aggregate SELECT list + params that compute, in one row, the position a cursor would
 * hold after reading every row of `message`: the newest ROWID and each tracked date column's
 * maximum, again only for the columns this macOS has. With the Send-Later columns, a scheduled row's
 * base date is left out exactly as {@link advanceCursor} leaves it out, so a future scheduled time
 * never seeds the ordinary watermark. Used on a first run or after a lost cursor.json instead of a
 * full read (see MessageReader.seedCursor).
 */
export function buildSeedQuery(message: ColumnSet): { select: string; params: Record<string, number> } {
    const columns = ["MAX(message.ROWID) AS lastRowId"];
    const params: Record<string, number> = {};
    const tracksScheduled = message.has("schedule_type") && message.has("schedule_state");
    if (tracksScheduled) params["scheduledType"] = SCHEDULE_TYPE.SCHEDULED;
    for (const [column, key] of DATE_FIELDS) {
        if (!message.has(column)) continue;
        columns.push(
            tracksScheduled && column === "date"
                ? `MAX(CASE WHEN COALESCE(message.schedule_type, 0) <> @scheduledType THEN message.date END) AS ${key}`
                : `MAX(message.${column}) AS ${key}`
        );
    }
    return { select: columns.join(", "), params };
}

/**
 * Apply the one row {@link buildSeedQuery} returns: every mark the row carries replaces the
 * cursor's, and SQL NULL (an empty table or column) means 0. Marks for columns this macOS lacks are
 * not in the row and keep the cursor's value. The deletion mark and the pending Send-Later registry
 * are not touched. A value that is not a nonnegative integer throws: a seed must never fall back to 0
 * quietly, because 0 means "send every message in chat.db again".
 */
export function seedCursorMarks(cursor: Cursor, row: Record<string, unknown>): Cursor {
    const next: Cursor = { ...cursor };
    for (const key of SEED_CURSOR_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
        const value = row[key];
        if (value === null) {
            next[key] = 0;
            continue;
        }
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
            throw new TypeError("message cursor seed returned a mark that is not a nonnegative integer");
        }
        next[key] = value;
    }
    return next;
}

const asNumber = (v: unknown): number => (typeof v === "number" ? v : 0);

/**
 * Advance a cursor over a batch of rows (the new high-water marks).
 *
 * ── INVARIANT 6 (never-miss / never-re-emit) for Apple Send-Later scheduled rows ──────────────────
 *
 * A pending Send-Later row is INSERTed with schedule_type=2, schedule_state ∈ {1,2}, and a FUTURE
 * `date` (the scheduled send time). Live validation observed raw is_sent=1 even while pending, so
 * schedule_state — not is_sent — owns the lifecycle. We advance lastRowId but add the ROWID to the
 * durable pending registry and fold none of its date fields. Each poll selects every registered
 * ROWID directly. A bounded one-time migration seeds legacy pending rows and replays confirmed-sent
 * rows at/equal to the old date mark. When state leaves {1,2} (observed 2 → 3), the primary-key read
 * supplies exactly one updated-message even if dates are equal, out of order, or unchanged. The
 * terminal row is then removed from the registry.
 *
 * The generic `date > maxDate` query excludes schedule_type=2, and scheduled rows never fold `date`.
 * This prevents future scheduled times from poisoning the ordinary-message watermark and prevents a
 * terminal future-dated row from re-emitting. Other lifecycle columns (edited/retracted/delivered/read)
 * remain in the normal delta query and fold normally after the scheduled row is terminal.
 */
export function advanceCursor(
    cursor: Cursor,
    rows: readonly Record<string, unknown>[],
    _now?: number
): Cursor {
    const pendingRowIds = new Set(checkedPendingScheduledRowIds(cursor));
    const next: Cursor = { ...cursor, pendingScheduledRowIds: [...pendingRowIds] };
    for (const row of rows) {
        const rowId = asNumber(row["ROWID"]);
        // Always advances — even for a suppressed pending row (see invariant note (i)).
        next.lastRowId = Math.max(next.lastRowId, rowId);
        if (isPendingScheduled(row)) {
            if (isRowId(rowId)) pendingRowIds.add(rowId);
            if (pendingRowIds.size > MAX_PENDING_SCHEDULED_ROW_IDS) {
                throw new Error("pending scheduled message tracking limit exceeded");
            }
            continue;
        }
        if (isRowId(rowId)) pendingRowIds.delete(rowId);
        // A schema exposing schedule_type without schedule_state cannot support state tracking.
        // Treat that partial shape as ordinary so buildDeltaQuery's generic date arm and this fold
        // remain consistent (otherwise the row would re-qualify forever).
        const scheduled =
            row["schedule_type"] === SCHEDULE_TYPE.SCHEDULED &&
            Object.prototype.hasOwnProperty.call(row, "schedule_state");
        for (const [column, key] of DATE_FIELDS) {
            if (scheduled && column === "date") continue;
            const value = asNumber(row[column]);
            next[key] = Math.max(next[key], value);
        }
    }
    next.pendingScheduledRowIds = [...pendingRowIds].sort((a, b) => a - b);
    return next;
}
