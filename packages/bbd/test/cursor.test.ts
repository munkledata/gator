import { test } from "node:test";
import assert from "node:assert/strict";
import { ColumnSet } from "../src/data/imessage/schema";
import {
    INITIAL_CURSOR,
    buildDeltaQuery,
    buildSeedQuery,
    advanceCursor,
    seedCursorMarks,
    type Cursor
} from "../src/data/imessage/cursor";
import { SCHEDULE_STATE, unixMsToAppleNanos } from "../src/data/imessage/appleConstants";

test("delta query includes only the date columns that exist on this schema", () => {
    // A modern schema with edit columns.
    const modern = new ColumnSet(["ROWID", "date", "date_edited", "date_retracted", "date_delivered", "date_read"]);
    const { where, params } = buildDeltaQuery(INITIAL_CURSOR, modern);
    assert.match(where, /message\.ROWID > @lastRowId/);
    assert.match(where, /message\.date_edited > @maxDateEdited/);
    assert.ok("maxDateEdited" in params);

    // A legacy schema without edit columns — must not reference them.
    const legacy = new ColumnSet(["ROWID", "date"]);
    const q2 = buildDeltaQuery(INITIAL_CURSOR, legacy);
    assert.doesNotMatch(q2.where, /date_edited/);
    assert.doesNotMatch(q2.where, /date_retracted/);
    assert.ok(!("maxDateEdited" in q2.params));

    // With Send-Later columns, only the base date excludes scheduled rows; receipt/edit dates stay.
    const scheduled = new ColumnSet([
        "ROWID",
        "date",
        "date_edited",
        "date_delivered",
        "schedule_type",
        "schedule_state"
    ]);
    const q3 = buildDeltaQuery(INITIAL_CURSOR, scheduled);
    assert.match(q3.where, /message\.date > @maxDate AND COALESCE\(message\.schedule_type, 0\)/);
    assert.match(q3.where, /message\.date_edited > @maxDateEdited/);
    assert.match(q3.where, /message\.date_delivered > @maxDateDelivered/);
    assert.equal(q3.params["scheduledType"], 2);
});

test("advanceCursor takes the high-water mark across a batch", () => {
    const rows = [
        { ROWID: 5, date: 100, date_edited: 0 },
        { ROWID: 9, date: 50, date_edited: 200 },
        { ROWID: 7, date: 300, date_edited: 0 }
    ];
    const next: Cursor = advanceCursor(INITIAL_CURSOR, rows);
    assert.equal(next.lastRowId, 9);
    assert.equal(next.maxDate, 300);
    assert.equal(next.maxDateEdited, 200);
});

test("advanceCursor never moves backwards", () => {
    const start: Cursor = { ...INITIAL_CURSOR, lastRowId: 100, maxDate: 999 };
    const next = advanceCursor(start, [{ ROWID: 5, date: 10 }]);
    assert.equal(next.lastRowId, 100);
    assert.equal(next.maxDate, 999);
});

test("advanceCursor leaves the deletion mark (maxDeleteDate) untouched — it's owned by DeletedMessageReader", () => {
    // The message-table advance must never read or clobber maxDeleteDate; the deletion reader
    // advances it separately (a delete_date column on the message rows must be ignored here).
    assert.equal(INITIAL_CURSOR.maxDeleteDate, 0);
    const start: Cursor = { ...INITIAL_CURSOR, maxDeleteDate: 12345 };
    const next = advanceCursor(start, [{ ROWID: 9, date: 100, delete_date: 999999 }]);
    assert.equal(next.maxDeleteDate, 12345, "preserved verbatim across a message advance");
    assert.equal(next.lastRowId, 9, "message marks still advance normally");
});

// ── Apple "Send Later" scheduled rows (schema-gaps P2) ──────────────────────────────────────────

test("advanceCursor skips a PENDING Send-Later row's future date but still advances lastRowId", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 0, 0));
    const scheduled = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 17, 0, 0)); // pending: 3h in the future
    // Observed pending shape: schedule_type 2 + schedule_state 2 + raw is_sent 1. Its future date must
    // NOT poison maxDate
    // (that would suppress legitimate later updates), but lastRowId must still advance past it — else
    // every higher-ROWID row would re-qualify via the ROWID clause each poll (a re-emit bug).
    const next = advanceCursor(
        { ...INITIAL_CURSOR },
        [{ ROWID: 42, date: scheduled, schedule_type: 2, schedule_state: 2, is_sent: 1 }],
        now
    );
    assert.equal(next.maxDate, 0, "a pending row's future date does NOT advance maxDate");
    assert.equal(next.lastRowId, 42, "lastRowId still advances past the pending row");
    assert.deepEqual(next.pendingScheduledRowIds, [42], "its ROWID is durably watched for a state-only send");
});

test("advanceCursor never folds a terminal scheduled row's future date into the ordinary watermark", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 0, 0));
    const scheduled = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 17, 0, 0));
    // Send Now at 14:00 on a 17:00-scheduled message, under the UNCONFIRMED "date left in the future"
    // behavior: schedule_state is terminal (no longer pending) but `date` is still 3h ahead. The
    // tracked ROWID owns this transition, so base date is omitted rather than clamped/folded.
    const next = advanceCursor(
        { ...INITIAL_CURSOR, pendingScheduledRowIds: [7] },
        [{ ROWID: 7, date: scheduled, schedule_type: 2, schedule_state: SCHEDULE_STATE.SENT, is_sent: 1 }],
        now
    );
    assert.equal(next.maxDate, 0, "scheduled base date never touches the ordinary maxDate");
    assert.deepEqual(next.pendingScheduledRowIds, [], "the terminal observation removes its watch");
    assert.equal(next.lastRowId, 7);
});

test("advanceCursor omits even a past scheduled base date but still folds its receipt dates", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 5, 0));
    const scheduled = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 5, 0)); // on-time send: date == send time
    const delivered = scheduled + 10;
    const next = advanceCursor(
        { ...INITIAL_CURSOR },
        [
            {
                ROWID: 8,
                date: scheduled,
                date_delivered: delivered,
                schedule_type: 2,
                schedule_state: SCHEDULE_STATE.SENT,
                is_sent: 1
            }
        ],
        now
    );
    assert.equal(next.maxDate, 0, "scheduled base date is excluded from the shared watermark");
    assert.equal(next.maxDateDelivered, delivered, "delivery updates retain normal delta behavior");
});

test("advanceCursor keeps ordinary (non-scheduled) date folding byte-identical to before", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 0, 0));
    const past = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 13, 0, 0)); // a real message: date <= now
    const next = advanceCursor({ ...INITIAL_CURSOR }, [{ ROWID: 3, date: past }], now);
    assert.equal(next.maxDate, past);
});

test("advanceCursor folds an ORDINARY future-dated row's TRUE date", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 0, 0));
    const future = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 17, 0, 0)); // sender's clock 3h ahead of the server
    // A plain inbound message whose sender clock runs ahead (schedule_type absent/0) still folds its
    // TRUE date, preserving the pre-LIVE-02 behavior and advancing the mark past it once.
    const next = advanceCursor({ ...INITIAL_CURSOR }, [{ ROWID: 3, date: future }], now);
    assert.equal(next.maxDate, future, "ordinary row folds its true future date");
    // Never-re-emit proof: buildDeltaQuery's date clause is `date > @maxDate`. With maxDate === the
    // row's own date, the same row on the next poll has date == maxDate, so `date > maxDate` is false.
    assert.equal(future > next.maxDate, false, "date > maxDate is false next poll → does NOT re-qualify");
});

test("advanceCursor with an explicit schedule_type 0 (ordinary) still folds the true future date", () => {
    // Guard the discriminator itself: schedule_type present but 0 remains ordinary.
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 0, 0));
    const future = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 17, 0, 0));
    const next = advanceCursor(
        { ...INITIAL_CURSOR },
        [{ ROWID: 4, date: future, schedule_type: 0, schedule_state: 0, is_sent: 1 }],
        now
    );
    assert.equal(next.maxDate, future, "schedule_type 0 → ordinary → folds true date");
});

test("advanceCursor treats schedule_type without a projected schedule_state as ordinary", () => {
    const next = advanceCursor(
        { ...INITIAL_CURSOR, pendingScheduledRowIds: [5] },
        [{ ROWID: 5, date: 123, schedule_type: 2 }]
    );
    assert.equal(next.maxDate, 123, "partial-schema date folds consistently with the generic query");
    assert.deepEqual(next.pendingScheduledRowIds, [], "a stale watch is removed");
});

// ── First run / lost cursor seeding (B4) ────────────────────────────────────────────────────────

test("seed query aggregates only the date columns that exist and leaves scheduled base dates out", () => {
    const modern = new ColumnSet(["ROWID", "date", "date_edited", "date_retracted", "date_delivered", "date_read"]);
    const { select, params } = buildSeedQuery(modern);
    assert.match(select, /^MAX\(message\.ROWID\) AS lastRowId, /);
    assert.match(select, /MAX\(message\.date\) AS maxDate/);
    assert.match(select, /MAX\(message\.date_edited\) AS maxDateEdited/);
    assert.match(select, /MAX\(message\.date_read\) AS maxDateRead/);
    assert.deepEqual(params, {});

    // A legacy schema without edit columns must not reference them.
    const legacy = buildSeedQuery(new ColumnSet(["ROWID", "date"]));
    assert.doesNotMatch(legacy.select, /date_edited|date_retracted|date_delivered|date_read/);
    assert.match(legacy.select, /MAX\(message\.date\) AS maxDate/);

    // With Send-Later columns, only the base date excludes scheduled rows (as advanceCursor does).
    const scheduled = buildSeedQuery(
        new ColumnSet(["ROWID", "date", "date_delivered", "schedule_type", "schedule_state"])
    );
    assert.match(
        scheduled.select,
        /MAX\(CASE WHEN COALESCE\(message\.schedule_type, 0\) <> @scheduledType THEN message\.date END\) AS maxDate/
    );
    assert.match(scheduled.select, /MAX\(message\.date_delivered\) AS maxDateDelivered/);
    assert.deepEqual(scheduled.params, { scheduledType: 2 });

    // schedule_type without schedule_state is ordinary, consistent with buildDeltaQuery/advanceCursor.
    const partial = buildSeedQuery(new ColumnSet(["ROWID", "date", "schedule_type"]));
    assert.match(partial.select, /MAX\(message\.date\) AS maxDate/);
    assert.deepEqual(partial.params, {});
});

test("seedCursorMarks replaces the marks a seed row carries, reads NULL as 0, and leaves the rest alone", () => {
    const start: Cursor = { ...INITIAL_CURSOR, maxDateRead: 5, pendingScheduledRowIds: [7], maxDeleteDate: 999 };
    const next = seedCursorMarks(start, { lastRowId: 42, maxDate: 100, maxDateEdited: null });
    assert.deepEqual(next, { ...start, lastRowId: 42, maxDate: 100, maxDateEdited: 0 });
    assert.equal(next.maxDateRead, 5, "a column absent from the seed row keeps the cursor's mark");
    assert.equal(next.maxDeleteDate, 999, "the deletion mark is not the seed's to touch");
    assert.deepEqual(next.pendingScheduledRowIds, [7], "nor is the pending Send-Later registry");
    assert.deepEqual(seedCursorMarks(INITIAL_CURSOR, { lastRowId: null, maxDate: null }), INITIAL_CURSOR);
    const appleNanoseconds = 790_000_000_000_000_000; // above 2^53, as real chat.db dates are
    assert.equal(seedCursorMarks(INITIAL_CURSOR, { maxDate: appleNanoseconds }).maxDate, appleNanoseconds);
});

test("seedCursorMarks refuses a mark that is not a nonnegative integer instead of seeding 0", () => {
    for (const bad of [
        { lastRowId: -1 },
        { maxDate: 1.5 },
        { maxDateRead: "7" },
        { lastRowId: NaN },
        { maxDate: true }
    ]) {
        assert.throws(() => seedCursorMarks(INITIAL_CURSOR, bad), TypeError);
    }
});
