import { test } from "node:test";
import assert from "node:assert/strict";
import { ColumnSet } from "../src/data/imessage/schema";
import { INITIAL_CURSOR, buildDeltaQuery, advanceCursor, type Cursor } from "../src/data/imessage/cursor";
import { unixMsToAppleNanos } from "../src/data/imessage/appleConstants";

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
    // schedule_type 2 + schedule_state 1 + is_sent 0 = pending. Its future date must NOT poison maxDate
    // (that would suppress legitimate later updates), but lastRowId must still advance past it — else
    // every higher-ROWID row would re-qualify via the ROWID clause each poll (a re-emit bug).
    const next = advanceCursor(
        { ...INITIAL_CURSOR },
        [{ ROWID: 42, date: scheduled, schedule_type: 2, schedule_state: 1, is_sent: 0 }],
        now
    );
    assert.equal(next.maxDate, 0, "a pending row's future date does NOT advance maxDate");
    assert.equal(next.lastRowId, 42, "lastRowId still advances past the pending row");
});

test("advanceCursor CLAMPS a Send-Now-early (sent, still future-dated) row so it can't poison the watermark", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 0, 0));
    const scheduled = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 17, 0, 0));
    // Send Now at 14:00 on a 17:00-scheduled message, under the UNCONFIRMED "date left in the future"
    // behavior: is_sent=1 (no longer pending) but `date` is still 3h ahead. Folding 17:00 would poison
    // date-based update detection until 17:00; the clamp caps the fold at `now`.
    const next = advanceCursor(
        { ...INITIAL_CURSOR },
        [{ ROWID: 7, date: scheduled, schedule_type: 2, schedule_state: 2, is_sent: 1 }],
        now
    );
    assert.equal(next.maxDate, now, "the fold is clamped to now, never the future date");
    assert.ok(next.maxDate < scheduled, "maxDate is NOT poisoned up to the scheduled (future) time");
    assert.equal(next.lastRowId, 7);
});

test("advanceCursor folds a settled scheduled row whose date is already past (so it stops re-qualifying)", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 5, 0));
    const scheduled = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 5, 0)); // on-time send: date == send time
    // A normally-sent scheduled row (date <= now) folds fully, raising maxDate to its date so the next
    // poll's `date > maxDate` is false — this is what makes the single send emission never re-emit.
    const next = advanceCursor(
        { ...INITIAL_CURSOR },
        [{ ROWID: 8, date: scheduled, schedule_type: 2, schedule_state: 3, is_sent: 1 }],
        now
    );
    assert.equal(next.maxDate, scheduled, "a settled, non-future scheduled date folds normally");
});

test("advanceCursor clamp is a no-op for an ordinary (non-scheduled) row — byte-identical to before", () => {
    const now = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 14, 0, 0));
    const past = unixMsToAppleNanos(Date.UTC(2026, 6, 16, 13, 0, 0)); // a real message: date <= now
    const next = advanceCursor({ ...INITIAL_CURSOR }, [{ ROWID: 3, date: past }], now);
    assert.equal(next.maxDate, past, "min(date, now) === date when date <= now");
});
