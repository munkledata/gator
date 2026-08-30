import type DatabaseType from "better-sqlite3";
import type { ColumnSet } from "./schema";
import { type Cursor, buildDeltaQuery, advanceCursor } from "./cursor";
import { unixMsToAppleNanos } from "./appleConstants";

/**
 * The full set of message columns we'd like. {@link ColumnSet.project} trims it to
 * what the current macOS version actually has, so the SELECT never references a
 * missing column (the legacy entity mapping would throw on a dropped column).
 */
export const WANTED_MESSAGE_COLUMNS: readonly string[] = [
    "ROWID",
    "guid",
    "text",
    "subject",
    "attributedBody",
    "handle_id",
    "service",
    "account",
    "error",
    "date",
    "date_read",
    "date_delivered",
    "date_edited",
    "date_retracted",
    // macOS 13+: per-part edit history & unsent ("retracted") part indexes, a binary-plist BLOB
    // parsed by messageSummaryInfo.ts. ColumnSet.project drops it on older macOS that lacks it.
    "message_summary_info",
    "is_from_me",
    "is_read",
    "is_sent",
    "is_delivered",
    "is_audio_message",
    "item_type",
    "group_title",
    "group_action_type",
    "associated_message_guid",
    "associated_message_type",
    // macOS 15 (Sequoia) / iOS 18+: the literal emoji grapheme for an emoji tapback
    // (associated_message_type 2006/3006). Absent on macOS 14 and earlier — ColumnSet.project
    // drops it there, so the SELECT never references a missing column.
    "associated_message_emoji",
    "balloon_bundle_id",
    "payload_data",
    "expressive_send_style_id",
    "thread_originator_guid",
    "thread_originator_part",
    "reply_to_guid",
    "did_notify_recipient",
    "was_delivered_quietly",
    "part_count",
    // macOS 15 (Sequoia) / iOS 18+: Apple "Send Later" scheduled-message state. schedule_type 2 =
    // scheduled; schedule_state ∈ {1,2} = pending (see appleConstants.isPendingScheduled). Absent on
    // older macOS — ColumnSet.project drops them, so isPendingScheduled reads undefined and the row
    // behaves exactly as before. Consumed by the live listener (suppress pending) + the serializer
    // (isScheduled flag). is_sent (above) is the belt guard the predicate also reads.
    "schedule_type",
    "schedule_state"
];

export interface ReadResult {
    rows: Record<string, unknown>[];
    cursor: Cursor;
}

/**
 * Reads messages from a read-only chat.db using schema-projected columns and the
 * durable cursor. No ORM, no time-window lookback — raw prepared SQL over exactly
 * the columns that exist.
 */
export class MessageReader {
    readonly #db: DatabaseType.Database;
    readonly #columns: string[];
    readonly #message: ColumnSet;

    constructor(db: DatabaseType.Database, message: ColumnSet) {
        this.#db = db;
        this.#message = message;
        this.#columns = message.project(WANTED_MESSAGE_COLUMNS);
    }

    #select(): string {
        return this.#columns.map(c => `message.${c}`).join(", ");
    }

    /**
     * Read every message new or updated since the cursor, then advance it.
     *
     * Correctness note: a naive `LIMIT` truncation would advance the per-field date
     * high-water marks past rows that didn't fit in the page — and because those
     * rows' ROWIDs are below the cursor, they'd never qualify again (silent loss of
     * edits/receipts). Instead we page strictly by ROWID over the *fixed* delta set
     * (`AND ROWID > @afterRowId`, ascending), draining it fully before advancing the
     * cursor. Each page makes monotonic ROWID progress, so there's no re-emit and no
     * loss; the cursor only moves once the whole set has been returned. `pageSize`
     * bounds memory per query, not total work.
     */
    readSince(cursor: Cursor, pageSize = 1000): ReadResult {
        if (this.#columns.length === 0) return { rows: [], cursor };
        const { where, params } = buildDeltaQuery(cursor, this.#message);
        const sql =
            `SELECT ${this.#select()} FROM message ` +
            `WHERE (${where}) AND message.ROWID > @afterRowId ORDER BY message.ROWID ASC LIMIT @pageSize`;
        const stmt = this.#db.prepare(sql);

        const rows: Record<string, unknown>[] = [];
        let afterRowId = 0;
        for (;;) {
            const page = stmt.all({ ...params, afterRowId, pageSize }) as Record<string, unknown>[];
            if (page.length === 0) break;
            rows.push(...page);
            afterRowId = Number(page[page.length - 1]!["ROWID"]);
            if (page.length < pageSize) break;
        }
        return { rows, cursor: advanceCursor(cursor, rows) };
    }

    /**
     * Global incremental query (all chats) for the app's wake/reconnect sync: every
     * message AFTER a cursor, oldest-first, capped by `limit`.
     *
     * Two cursor modes:
     *  - **ROWID (preferred):** `WHERE message.ROWID > @afterRowId`. Monotonic, no ties,
     *    so paging the app's global cursor forward can neither miss nor re-emit a row.
     *  - **Timestamp fallback** (only when `afterRowId` is absent and `afterTimestamp`
     *    is given): the app sends a Unix-ms cursor, which we invert to Apple/Cocoa
     *    nanoseconds with the centralized {@link unixMsToAppleNanos} (never a hand-rolled
     *    epoch constant) and compare against `message.date`. Degrades to an unfiltered
     *    oldest-first page if the `date` column is absent on this macOS version.
     *
     * Always ordered ascending by the cursor column and `LIMIT`ed, so the app can page
     * forward until it gets a short/empty page. Projects WANTED_MESSAGE_COLUMNS (which
     * already includes ROWID) so callers can read each row's ROWID for the next cursor.
     */
    queryAfter(opts: { afterRowId?: number; afterTimestamp?: number; limit: number }): Record<string, unknown>[] {
        if (this.#columns.length === 0) return [];
        const limit = opts.limit;
        if (opts.afterRowId !== undefined) {
            const sql =
                `SELECT ${this.#select()} FROM message ` +
                `WHERE message.ROWID > @afterRowId ORDER BY message.ROWID ASC LIMIT @limit`;
            return this.#db.prepare(sql).all({ afterRowId: opts.afterRowId, limit }) as Record<string, unknown>[];
        }
        if (opts.afterTimestamp !== undefined && this.#message.has("date")) {
            const cocoa = unixMsToAppleNanos(opts.afterTimestamp);
            const sql =
                `SELECT ${this.#select()} FROM message ` +
                `WHERE message.date > @cocoa ORDER BY message.date ASC, message.ROWID ASC LIMIT @limit`;
            return this.#db.prepare(sql).all({ cocoa, limit }) as Record<string, unknown>[];
        }
        // No usable cursor (or no date column for the ms fallback) — page from the start,
        // oldest-first. Still bounded by LIMIT so the app can drain it incrementally.
        const sql = `SELECT ${this.#select()} FROM message ORDER BY message.ROWID ASC LIMIT @limit`;
        return this.#db.prepare(sql).all({ limit }) as Record<string, unknown>[];
    }

    /**
     * Full-text-ish message search — the counterpart to {@link queryAfter} (which is a
     * forward-only sync cursor, NOT a search). Filters are optional and all values are BOUND
     * parameters (never interpolated), so the query is injection-safe; the only literal SQL is
     * fixed column/table identifiers. `text` is a case-insensitive LIKE on `message.text` (LIKE
     * metacharacters in the term are escaped so a user's `%`/`_` are literal). `chatGuid` filters
     * to one chat via the chat_message_join. Results are newest-first by default, paged by
     * limit/offset. Degrades safely (empty result) when the chat.db has no message columns.
     */
    search(opts: {
        text?: string;
        chatGuid?: string;
        /** Unix ms bounds (inclusive). */
        before?: number;
        after?: number;
        fromMe?: boolean;
        limit: number;
        offset?: number;
        sort?: "asc" | "desc";
    }): Record<string, unknown>[] {
        if (this.#columns.length === 0) return [];
        const hasDate = this.#message.has("date");
        const params: Record<string, unknown> = { limit: opts.limit, offset: opts.offset ?? 0 };
        const where: string[] = [];

        if (opts.chatGuid) {
            where.push("chat.guid = @chatGuid");
            params.chatGuid = opts.chatGuid;
        }
        if (opts.text != null && opts.text !== "" && this.#message.has("text")) {
            // Escape LIKE metacharacters so the user's % / _ / \ are matched literally.
            const escaped = opts.text.replace(/[\\%_]/g, ch => `\\${ch}`);
            where.push("message.text LIKE @text ESCAPE '\\'");
            params.text = `%${escaped}%`;
        }
        if (opts.fromMe !== undefined && this.#message.has("is_from_me")) {
            where.push("message.is_from_me = @fromMe");
            params.fromMe = opts.fromMe ? 1 : 0;
        }
        if (hasDate && opts.after !== undefined) {
            where.push("message.date >= @afterCocoa");
            params.afterCocoa = unixMsToAppleNanos(opts.after);
        }
        if (hasDate && opts.before !== undefined) {
            where.push("message.date <= @beforeCocoa");
            params.beforeCocoa = unixMsToAppleNanos(opts.before);
        }

        const join = opts.chatGuid
            ? "JOIN chat_message_join cmj ON cmj.message_id = message.ROWID JOIN chat ON chat.ROWID = cmj.chat_id"
            : "";
        const dir = opts.sort === "asc" ? "ASC" : "DESC";
        const orderCol = hasDate ? "message.date" : "message.ROWID";
        const sql =
            `SELECT ${this.#select()} FROM message ${join} ` +
            (where.length ? `WHERE ${where.join(" AND ")} ` : "") +
            `ORDER BY ${orderCol} ${dir}, message.ROWID ${dir} LIMIT @limit OFFSET @offset`;
        return this.#db.prepare(sql).all(params) as Record<string, unknown>[];
    }

    /** Hydrate specific messages by GUID — the fast path when the dylib pushes a GUID. */
    byGuid(guids: readonly string[]): Record<string, unknown>[] {
        if (guids.length === 0 || this.#columns.length === 0) return [];
        const placeholders = guids.map(() => "?").join(",");
        const sql = `SELECT ${this.#select()} FROM message WHERE message.guid IN (${placeholders})`;
        return this.#db.prepare(sql).all(...guids) as Record<string, unknown>[];
    }
}
