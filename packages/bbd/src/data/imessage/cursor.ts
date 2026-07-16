import type { ColumnSet } from "./schema";
import { isPendingScheduled, SCHEDULE_TYPE, unixMsToAppleNanos } from "./appleConstants";

/**
 * A durable detection cursor.
 *
 * Replaces the legacy "poll a 1-week window on every WAL write + filter in JS +
 * volatile in-memory de-dup cache" with a high-water mark persisted to disk. New
 * inserts are caught by ROWID; updates to existing rows (edits, retractions,
 * delivery/read-receipt changes) are caught by the per-field max dates. It survives
 * restarts and can neither miss nor re-emit.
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
     * High-water mark for deletion detection (schema-gaps P6): the largest `delete_date` in
     * `chat_recoverable_message_join` already emitted as `message-deleted`, in RAW Apple/Cocoa
     * nanoseconds (same unit as the other date marks — the serializer converts to Unix ms).
     *
     * This mark is NOT part of {@link DATE_FIELDS}/{@link advanceCursor} — those track the
     * `message` table (inserts/edits/receipts). Deletions live in a separate table with no
     * monotonic ROWID cursor, so {@link DeletedMessageReader} owns the delta query and advances
     * this field independently on each poll.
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
    maxDeleteDate: 0
};

const DATE_FIELDS: readonly [column: string, cursorKey: keyof Cursor][] = [
    ["date", "maxDate"],
    ["date_edited", "maxDateEdited"],
    ["date_retracted", "maxDateRetracted"],
    ["date_delivered", "maxDateDelivered"],
    ["date_read", "maxDateRead"]
];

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
    for (const [column, key] of DATE_FIELDS) {
        if (message.has(column)) {
            clauses.push(`message.${column} > @${key}`);
            params[key] = cursor[key];
        }
    }
    return { where: clauses.join(" OR "), params };
}

const asNumber = (v: unknown): number => (typeof v === "number" ? v : 0);

/**
 * Advance a cursor over a batch of rows (the new high-water marks).
 *
 * `now` (raw Apple/Cocoa nanoseconds, defaults to the wall clock) is the ceiling that ONLY Apple
 * "Send Later" rows (schedule_type=2) are CLAMPED to (schema-gaps P2). Ordinary rows fold their TRUE
 * date — byte-identical to the pre-P2 fold. Clamping ordinary rows would REGRESS never-re-emit: a
 * future-dated inbound row (sender's clock ahead of the server) would keep `date > maxDate` forever
 * and re-emit every poll. See "FUTURE-DATED ROWS" below.
 *
 * ── INVARIANT 6 (never-miss / never-re-emit) for Apple Send-Later scheduled rows ──────────────────
 *
 * A pending Send-Later row is INSERTed with schedule_type=2, schedule_state ∈ {1,2}, is_sent=0, and
 * a FUTURE `date` (the scheduled send time). The listener SUPPRESSES it (isPendingScheduled). Here we
 * (i) ADVANCE lastRowId past it — NOT holding it back, or every higher-ROWID row would re-qualify by
 * the ROWID clause each poll (a re-emit bug) — but (ii) fold NONE of its date fields, because a
 * future value would poison the watermarks and hide legitimate later updates whose real dates sit
 * below it. Because its date is never folded, the pending row keeps re-qualifying via `date > maxDate`
 * every poll and is harmlessly re-suppressed — which is exactly what keeps it watched until it sends.
 *
 * NEVER-MISS at send. The row's ROWID is now <= lastRowId, so it can only re-qualify through a DATE
 * clause. maxDate only ever holds folded (real, past) timestamps <= now, and this row was never
 * folded, so at send:
 *   (a) date rewritten to the real send time  → date ≈ now(send) > maxDate  → re-qualifies → 1 emit.
 *   (b) date left at the scheduled time        → the message sends AT that time, so at send
 *       wall-clock ≈ row.date and every real message before send has date <= that instant while
 *       maxDate excludes this row → row.date > maxDate still holds → re-qualifies → 1 emit.
 * At send is_sent=1 → isPendingScheduled=false → the listener no longer suppresses → EXACTLY ONE emit.
 *
 * NEVER-RE-EMIT after send. The send row is now SETTLED (not pending), so it folds normally here:
 * that raises maxDate to its date, `date > maxDate` is false next poll, and the row drops out. In the
 * on-time cases (a)/(b) the settled date is <= now, so folding it is safe and sufficient.
 *
 * FUTURE-DATED ROWS — two kinds, deliberately handled DIFFERENTLY (this is why the clamp is SCOPED to
 * schedule_type=2, not applied to every row):
 *
 *  (A) ORDINARY row, sender's clock ahead of the server (date > now, schedule_type ≠ 2). We fold its
 *      TRUE date, exactly as before P2. The watermark advances to that date, so `date > maxDate` is
 *      false next poll and the row NEVER re-emits. The cost is the pre-existing, self-limiting
 *      "poison": update detection for OTHER rows dated between now and that future date is suppressed
 *      until a later real date overtakes it — the same trade-off the cursor always made, NOT a P2
 *      regression. (Clamping these to `now`, as an earlier P2 draft did, left date > maxDate forever
 *      and re-emitted the row as updated-message every single poll until wall-clock passed it — a real
 *      never-re-emit bug on remotely-supplied data. That is the bug this scoping fixes.)
 *
 *  (B) SCHEDULED "Send Now early" row (schedule_type=2, is_sent=1, date still future). User schedules
 *      for 17:00 then Send-Now at 14:00; under the unconfirmed "date left in the future" behavior the
 *      SENT row keeps date=17:00. Folding 17:00 would POISON date-based update detection for three
 *      hours — silently missing any OTHER row whose only qualifying signal is a `date` change in that
 *      window (e.g. a different scheduled message's on-time send). So we CLAMP the fold to `now`:
 *      `min(date, now)` can never advance maxDate past now. Residual (accepted + documented): the
 *      early-sent row's stored 17:00 stays above the clamped mark, so it re-qualifies and re-emits as
 *      updated-message until wall-clock passes 17:00 — bounded, self-healing, idempotent on the app
 *      (which upserts on updated-message). We accept bounded re-emission of ONE scheduled row over
 *      silently missing OTHER rows' updates.
 *
 * (No schedule guard is added to buildDeltaQuery: its `date > @maxDate` clause is PRECISELY what
 * re-qualifies the formerly-pending row at send. Excluding schedule_type=2 rows from the date clauses
 * would sever that and MISS the send, so it is deliberately omitted.)
 */
export function advanceCursor(
    cursor: Cursor,
    rows: readonly Record<string, unknown>[],
    now: number = unixMsToAppleNanos(Date.now())
): Cursor {
    const next: Cursor = { ...cursor };
    for (const row of rows) {
        // Always advances — even for a suppressed pending row (see invariant note (i)).
        next.lastRowId = Math.max(next.lastRowId, asNumber(row["ROWID"]));
        // A still-pending Send-Later row's dates are future/meaningless: never fold them (note (ii)).
        if (isPendingScheduled(row)) continue;
        // Fold each date field. ONLY Apple Send-Later rows (schedule_type=2) are CLAMPED to `now`, so
        // an early-sent, still-future-dated scheduled row can't poison the watermark ("Send Now early",
        // note (B)). ORDINARY rows fold their TRUE date — clamping them would re-emit a clock-skewed
        // future-dated row every poll (note (A)); folding the real date advances the mark past it once.
        const clampToNow = row["schedule_type"] === SCHEDULE_TYPE.SCHEDULED;
        for (const [column, key] of DATE_FIELDS) {
            const value = asNumber(row[column]);
            next[key] = Math.max(next[key], clampToNow && value > now ? now : value);
        }
    }
    return next;
}
