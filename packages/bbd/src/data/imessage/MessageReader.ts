import { createHash } from "node:crypto";
import type DatabaseType from "better-sqlite3";
import { hasRecoverableMessageIdentity, introspectTable, tableExists, type ColumnSet } from "./schema";
import { attributedBodyText, MESSAGE_METADATA_BLOB_MAX_BYTES } from "./attributedBody";
import { parseMessageSummaryMetadata } from "./messageSummaryInfo";
import {
    type Cursor,
    MAX_PENDING_SCHEDULED_ROW_IDS,
    buildDeltaQuery,
    buildSeedQuery,
    advanceCursor,
    seedCursorMarks
} from "./cursor";
import {
    appleDateToUnixMs,
    isPendingScheduled,
    SCHEDULE_STATE,
    SCHEDULE_STATE_PENDING,
    SCHEDULE_TYPE,
    unixMsToAppleNanos
} from "./appleConstants";

/**
 * Apple's Messages screening column on `message`. Kept out of {@link WANTED_MESSAGE_COLUMNS}:
 * readers add it only while the operator's `exposeAppleScreening` setting is on, so the
 * serializer (which emits `isSpam` only when the row carries the key) stays byte-identical
 * while it is off.
 */
export const APPLE_SCREENING_MESSAGE_COLUMNS: readonly string[] = ["is_spam"];

/** Live read of the `exposeAppleScreening` setting; readers default to "off" without one. */
export type AppleScreeningGate = () => boolean;

/** Read the gate, failing closed (off) if it throws. */
export function appleScreeningEnabled(gate: AppleScreeningGate | undefined): boolean {
    try {
        return gate?.() === true;
    } catch {
        return false;
    }
}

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
    // (isScheduled flag and normalized pending isSent=false). Raw is_sent can already be 1 pending.
    "schedule_type",
    "schedule_state"
];

export interface ReadResult {
    rows: Record<string, unknown>[];
    cursor: Cursor;
    /** True when marks or the pending Send-Later registry need a durable save. */
    cursorChanged: boolean;
}

const TRACKED_SCHEDULED_QUERY_CHUNK = 400;
/**
 * How long an outgoing, not-yet-delivered message is re-read for a late send failure. Apple sets
 * `error` on the existing row without touching any date the cursor tracks, so without this watch a
 * failed iMessage would stay "Sent" on the phone until the next full sync.
 */
export const SEND_OUTCOME_WATCH_MS = 30 * 60 * 1000;
/** Bound on the in-memory watch list; the lowest (oldest) ROWIDs drop first. */
export const MAX_SEND_OUTCOME_WATCH_ROWS = 512;
/**
 * How long a message you sent is re-read for parts data that Messages finishes after the first
 * read. A group message sent with an effect (Slam, Loud…) can be read before its parts data
 * (`attributedBody`, `message_summary_info`, `part_count`) settles, and the part topology needs all
 * three to agree. Settling moves no date the cursor tracks, so without this watch the phone keeps
 * the unfinished copy, with no Reply, tapbacks or Edit, until the next full sync.
 */
export const PART_SETTLE_WATCH_MS = 2 * 60 * 1000;
/** Bound on that watch; the lowest (oldest) ROWIDs drop first. */
export const MAX_PART_SETTLE_WATCH_ROWS = 64;
/** The message columns the part topology and the shown text are built from (see messageSerializer). */
const PART_SETTLE_COLUMNS = ["text", "attributedBody", "message_summary_info", "part_count"] as const;
const BOUNDED_SEARCH_MAX_RESULTS = 50;
const ATTRIBUTED_BODY_TEXT_SQL_FUNCTION = "gator_attributed_body_text";
const MESSAGE_HAS_RETRACTION_SQL_FUNCTION = "gator_message_has_retraction";
const OVERLAY_ASSOCIATED_MESSAGE_TYPES = [
    1000, 2000, 2001, 2002, 2003, 2004, 2005, 2006, 2007, 3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007
] as const;

const rowIdOf = (row: Record<string, unknown>): number | null => {
    const value = row["ROWID"];
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
};

const sendFailed = (row: Record<string, unknown>): boolean => typeof row["error"] === "number" && row["error"] !== 0;

/**
 * True for an outgoing message whose send outcome is still open: sent by this account, no failure
 * code yet, not delivered, not a pending Send-Later row, and newer than `sinceAppleNanos`.
 */
function awaitsSendOutcome(row: Record<string, unknown>, sinceAppleNanos: number): boolean {
    const date = row["date"];
    const dateDelivered = row["date_delivered"];
    const itemType = row["item_type"];
    return (
        row["is_from_me"] === 1 &&
        !sendFailed(row) &&
        row["is_delivered"] !== 1 &&
        !(typeof dateDelivered === "number" && dateDelivered > 0) &&
        (itemType === undefined || itemType === null || itemType === 0) &&
        !isPendingScheduled(row) &&
        typeof date === "number" &&
        date > sinceAppleNanos
    );
}

/** One watched sent message: a fingerprint of its parts data and when the watch first saw it. */
interface PartSettleEntry {
    fingerprint: string;
    firstSeenMs: number;
}

/** A SHA-256 over the parts columns, each with its name and length, so no two values collide. */
function partFingerprint(row: Record<string, unknown>, columns: readonly string[]): string {
    const hash = createHash("sha256");
    for (const column of columns) {
        const value = row[column];
        if (value === null || value === undefined) {
            hash.update(`${column}:none;`);
        } else if (value instanceof Uint8Array) {
            hash.update(`${column}:bytes:${value.byteLength}:`);
            hash.update(value);
            hash.update(";");
        } else {
            const text = String(value);
            hash.update(`${column}:text:${text.length}:${text};`);
        }
    }
    return hash.digest("hex");
}

/** A chat.db read date as whole Unix ms, or null when absent/zero. */
function readDateMs(value: unknown): number | null {
    const ms = appleDateToUnixMs(typeof value === "number" ? value : null);
    return ms === null ? null : Math.round(ms);
}

function samePendingRowIds(left: number[] | null, right: number[] | null): boolean {
    if (left === null || right === null) return left === right;
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameCursor(left: Cursor, right: Cursor): boolean {
    return (
        left.lastRowId === right.lastRowId &&
        left.maxDate === right.maxDate &&
        left.maxDateEdited === right.maxDateEdited &&
        left.maxDateRetracted === right.maxDateRetracted &&
        left.maxDateDelivered === right.maxDateDelivered &&
        left.maxDateRead === right.maxDateRead &&
        left.maxDeleteDate === right.maxDeleteDate &&
        samePendingRowIds(left.pendingScheduledRowIds, right.pendingScheduledRowIds)
    );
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
    readonly #supportsTextSearch: boolean;
    readonly #searchesAttributedBody: boolean;
    readonly #filtersSummaryRetractions: boolean;
    readonly #hasRecoverableMessageJoin: boolean;
    readonly #screeningColumns: string[];
    readonly #exposeAppleScreening: AppleScreeningGate | undefined;
    readonly #now: () => number;
    readonly #watchesSendOutcomes: boolean;
    /**
     * ROWIDs of recent outgoing messages with no delivery and no failure yet. In memory only: after a
     * restart the first read re-seeds it from chat.db, so only a failure that happens while the
     * server is down is left to the app's next sync.
     */
    #sendOutcomeWatch = new Set<number>();
    #sendOutcomeWatchSeeded = false;
    /** The parts columns this chat.db has; empty means the parts-settle watch is off. */
    readonly #partSettleColumns: readonly string[];
    /** Recent sent messages, by ROWID, re-read until their parts data settles. In memory only. */
    #partSettleWatch = new Map<number, PartSettleEntry>();

    constructor(
        db: DatabaseType.Database,
        message: ColumnSet,
        options: { exposeAppleScreening?: AppleScreeningGate; now?: () => number } = {}
    ) {
        this.#db = db;
        this.#message = message;
        this.#columns = message.project(WANTED_MESSAGE_COLUMNS);
        this.#screeningColumns = message.project(APPLE_SCREENING_MESSAGE_COLUMNS);
        this.#exposeAppleScreening = options.exposeAppleScreening;
        this.#now = options.now ?? Date.now;
        this.#watchesSendOutcomes = ["ROWID", "is_from_me", "error", "date"].every(column => message.has(column));
        // Only columns the reader selects can show a change, so the watch uses exactly those.
        this.#partSettleColumns = ["ROWID", "is_from_me", "date"].every(column => this.#columns.includes(column))
            ? PART_SETTLE_COLUMNS.filter(column => this.#columns.includes(column))
            : [];

        // The phone can display a remote-only hit only when it has a stable message GUID, a
        // portable date ordering, and at least one routable chat GUID. Probe every table/column the
        // bounded query and its mandatory chat hydration use; a partial schema fails closed.
        let supportsRouting = false;
        let hasRecoverableMessageJoin = false;
        try {
            const chat = introspectTable(db, "chat");
            const chatMessageJoin = introspectTable(db, "chat_message_join");
            const recoverableExists = tableExists(db, "chat_recoverable_message_join");
            hasRecoverableMessageJoin = hasRecoverableMessageIdentity(db);
            supportsRouting =
                chat.has("ROWID") &&
                chat.has("guid") &&
                chatMessageJoin.has("message_id") &&
                chatMessageJoin.has("chat_id") &&
                (!recoverableExists || hasRecoverableMessageJoin);
        } catch {
            // Schema probing is capability discovery. A transient or malformed source must turn
            // the feature off rather than make server-info or a stale request throw.
        }
        this.#hasRecoverableMessageJoin = hasRecoverableMessageJoin;
        let searchesAttributedBody = false;
        if (message.has("attributedBody")) {
            try {
                db.function(
                    ATTRIBUTED_BODY_TEXT_SQL_FUNCTION,
                    { deterministic: true, directOnly: true },
                    (value: unknown) => {
                        if (!Buffer.isBuffer(value) || value.length > MESSAGE_METADATA_BLOB_MAX_BYTES) return null;
                        try {
                            return attributedBodyText(value);
                        } catch {
                            return null;
                        }
                    }
                );
                searchesAttributedBody = true;
            } catch {
                // A modern schema can keep current text only in attributedBody. If the read-only
                // connection cannot register the bounded decoder, do not advertise incomplete search.
            }
        }
        this.#searchesAttributedBody = searchesAttributedBody;
        let filtersSummaryRetractions = false;
        if (message.has("message_summary_info")) {
            try {
                db.function(
                    MESSAGE_HAS_RETRACTION_SQL_FUNCTION,
                    { deterministic: true, directOnly: true },
                    (value: unknown) => {
                        if (value === null) return 0;
                        if (!Buffer.isBuffer(value) || value.length > MESSAGE_METADATA_BLOB_MAX_BYTES) return 1;
                        try {
                            const summary = parseMessageSummaryMetadata(value);
                            if (summary === null) return 1;
                            return summary.hasRetractedPartField &&
                                (!summary.retractedPartIndexesComplete || summary.retractedPartIndexes.length > 0)
                                ? 1
                                : 0;
                        } catch {
                            return 1;
                        }
                    }
                );
                filtersSummaryRetractions = true;
            } catch {
                // Without this bounded decoder, partial retractions can retain stale raw text.
            }
        }
        this.#filtersSummaryRetractions = filtersSummaryRetractions;
        this.#supportsTextSearch =
            message.has("ROWID") &&
            message.has("guid") &&
            message.has("text") &&
            message.has("date") &&
            message.has("associated_message_type") &&
            message.has("date_retracted") &&
            (!message.has("attributedBody") || searchesAttributedBody) &&
            message.has("message_summary_info") &&
            filtersSummaryRetractions &&
            supportsRouting;
    }

    /** Whether this chat.db schema can return identity-stable, routable bounded text hits. */
    get supportsTextSearch(): boolean {
        return this.#supportsTextSearch;
    }

    #select(): string {
        const columns = appleScreeningEnabled(this.#exposeAppleScreening)
            ? [...this.#columns, ...this.#screeningColumns]
            : this.#columns;
        return columns.map(c => `message.${c}`).join(", ");
    }

    /** Keep rows in Apple's Recently Deleted store out of every ordinary message surface. */
    #visibleMessagePredicate(): string {
        return this.#hasRecoverableMessageJoin
            ? "NOT EXISTS (SELECT 1 FROM chat_recoverable_message_join crmj WHERE crmj.message_id = message.ROWID)"
            : "1 = 1";
    }

    #tracksScheduledMessages(): boolean {
        return this.#message.has("schedule_type") && this.#message.has("schedule_state");
    }

    /**
     * A valid cursor written before LIVE-02 has no pending registry. Seed it exactly once from rows
     * already below lastRowId; newer rows are discovered by the ordinary ROWID delta in this read.
     * `null` remains retryable if this query throws, because readSince then returns no new cursor.
     */
    #resolveLegacyPendingRegistry(cursor: Cursor): {
        cursor: Cursor;
        sentRowsToReplay: Record<string, unknown>[];
    } {
        if (!this.#tracksScheduledMessages()) {
            // A cursor may survive a macOS/database downgrade. Never let stale scheduled ROWIDs
            // suppress unrelated rows when the current schema cannot read schedule_state.
            const pending = cursor.pendingScheduledRowIds;
            return {
                cursor: pending === null || pending.length > 0 ? { ...cursor, pendingScheduledRowIds: [] } : cursor,
                sentRowsToReplay: []
            };
        }
        if (cursor.pendingScheduledRowIds !== null) return { cursor, sentRowsToReplay: [] };

        const migrationLimit = MAX_PENDING_SCHEDULED_ROW_IDS + 1;
        const pendingScheduledRowIds = this.#pendingScheduledRowIdsThrough(cursor.lastRowId);

        let sentRowsToReplay: Record<string, unknown>[] = [];
        if (this.#message.has("date")) {
            // A legacy cursor cannot say which untracked row changed state while the server was
            // offline. Re-read confirmed-sent candidates that the old base-date query could have
            // selected (including an equal-date tie) once. This bounds duplicate fanout instead of
            // replaying every historical scheduled message.
            const sentSql =
                `SELECT ${this.#select()} FROM message ` +
                "WHERE message.ROWID <= @lastRowId AND message.schedule_type = @scheduledType " +
                `AND ${this.#visibleMessagePredicate()} ` +
                "AND message.schedule_state = @sentScheduleState AND message.date >= @maxDate " +
                "ORDER BY message.ROWID ASC LIMIT @migrationLimit";
            sentRowsToReplay = this.#db.prepare(sentSql).all({
                lastRowId: cursor.lastRowId,
                scheduledType: SCHEDULE_TYPE.SCHEDULED,
                sentScheduleState: SCHEDULE_STATE.SENT,
                maxDate: cursor.maxDate,
                migrationLimit
            }) as Record<string, unknown>[];
            if (sentRowsToReplay.length > MAX_PENDING_SCHEDULED_ROW_IDS) {
                throw new Error("legacy scheduled message replay limit exceeded");
            }
        }
        return {
            cursor: { ...cursor, pendingScheduledRowIds },
            sentRowsToReplay
        };
    }

    /**
     * The visible Send-Later rows at or below `lastRowId` that are still pending, in ROWID order: the
     * registry a cursor needs so each one is re-read until it sends. Bounded like the registry itself.
     */
    #pendingScheduledRowIdsThrough(lastRowId: number): number[] {
        const stateParams = SCHEDULE_STATE_PENDING.map((state, index) => [`pendingState${index}`, state] as const);
        const pendingSql =
            "SELECT message.ROWID AS ROWID FROM message " +
            "WHERE message.ROWID <= @lastRowId AND message.schedule_type = @scheduledType " +
            `AND ${this.#visibleMessagePredicate()} ` +
            `AND message.schedule_state IN (${stateParams.map(([key]) => `@${key}`).join(", ")}) ` +
            "ORDER BY message.ROWID ASC LIMIT @limit";
        const params: Record<string, number> = {
            lastRowId,
            scheduledType: SCHEDULE_TYPE.SCHEDULED,
            limit: MAX_PENDING_SCHEDULED_ROW_IDS + 1
        };
        for (const [key, state] of stateParams) params[key] = state;
        const pendingRows = this.#db.prepare(pendingSql).all(params) as Record<string, unknown>[];
        const pendingScheduledRowIds = pendingRows.map(rowIdOf).filter((rowId): rowId is number => rowId !== null);
        if (pendingScheduledRowIds.length > MAX_PENDING_SCHEDULED_ROW_IDS) {
            throw new Error("pending scheduled message tracking limit exceeded");
        }
        return pendingScheduledRowIds;
    }

    /**
     * The position `cursor` would hold after a full read of chat.db, computed with one aggregate
     * query instead of reading every row: the newest ROWID, each tracked date column's maximum (a
     * Send-Later base date left out, as {@link advanceCursor} leaves it out), and the pending
     * Send-Later rows to keep watching. The deletion mark is the caller's (FileCursorStore seeds it).
     *
     * For a first run or a lost cursor.json: the listener starts here, so the messages already in
     * chat.db are neither read nor sent again. A read error or an unusable value throws; the caller
     * must fail loudly rather than start from 0, which would send every message to every phone.
     */
    seedCursor(cursor: Cursor): Cursor {
        const { select, params } = buildSeedQuery(this.#message);
        const row = this.#db.prepare(`SELECT ${select} FROM message`).get(params) as
            | Record<string, unknown>
            | undefined;
        if (row === undefined) throw new Error("message cursor seed returned no row");
        const seeded = seedCursorMarks(cursor, row);
        const pendingScheduledRowIds = this.#tracksScheduledMessages()
            ? this.#pendingScheduledRowIdsThrough(seeded.lastRowId)
            : [];
        return { ...seeded, pendingScheduledRowIds };
    }

    /** Indexed, bounded primary-key reads for state-only transitions (Send-Later, send failures). */
    #readRowsById(rowIds: readonly number[]): Record<string, unknown>[] {
        const rows: Record<string, unknown>[] = [];
        for (let offset = 0; offset < rowIds.length; offset += TRACKED_SCHEDULED_QUERY_CHUNK) {
            const chunk = rowIds.slice(offset, offset + TRACKED_SCHEDULED_QUERY_CHUNK);
            const params: Record<string, number> = {};
            const placeholders = chunk.map((rowId, index) => {
                const key = `trackedRowId${index}`;
                params[key] = rowId;
                return `@${key}`;
            });
            const sql =
                `SELECT ${this.#select()} FROM message ` +
                `WHERE message.ROWID IN (${placeholders.join(", ")}) ` +
                `AND ${this.#visibleMessagePredicate()} ORDER BY message.ROWID ASC`;
            rows.push(...(this.#db.prepare(sql).all(params) as Record<string, unknown>[]));
        }
        return rows;
    }

    /**
     * Re-read the watched outgoing messages and return the ones whose `error` became non-zero. The
     * delta rows of this read add newly sent messages to the watch and remove delivered or failed
     * ones; a watched row leaves the watch once it fails, is delivered, vanishes, or ages out. The
     * first call also seeds the watch from recent undelivered rows at or below the cursor, so a
     * restart keeps watching messages sent just before it.
     */
    #observeSendOutcomes(
        lastRowId: number,
        deltaRows: readonly Record<string, unknown>[]
    ): { failedRows: Record<string, unknown>[]; commit: () => void } {
        if (!this.#watchesSendOutcomes) return { failedRows: [], commit: () => undefined };
        const since = unixMsToAppleNanos(this.#now() - SEND_OUTCOME_WATCH_MS);
        const candidates = new Set(this.#sendOutcomeWatch);
        if (!this.#sendOutcomeWatchSeeded && lastRowId > 0) {
            const optional = [
                this.#message.has("is_delivered") ? "AND COALESCE(message.is_delivered, 0) = 0 " : "",
                this.#message.has("date_delivered") ? "AND COALESCE(message.date_delivered, 0) = 0 " : "",
                this.#message.has("item_type") ? "AND COALESCE(message.item_type, 0) = 0 " : ""
            ].join("");
            const seedSql =
                "SELECT message.ROWID AS ROWID FROM message " +
                "WHERE message.ROWID <= @lastRowId AND message.date > @since " +
                "AND message.is_from_me = 1 AND COALESCE(message.error, 0) = 0 " +
                optional +
                `AND ${this.#visibleMessagePredicate()} ` +
                "ORDER BY message.ROWID DESC LIMIT @limit";
            const seeded = this.#db
                .prepare(seedSql)
                .all({ lastRowId, since, limit: MAX_SEND_OUTCOME_WATCH_ROWS }) as Record<string, unknown>[];
            for (const row of seeded) {
                const rowId = rowIdOf(row);
                if (rowId !== null) candidates.add(rowId);
            }
        }
        const watchedRows = candidates.size === 0 ? [] : this.#readRowsById([...candidates]);

        const next = new Set<number>();
        for (const row of deltaRows) {
            const rowId = rowIdOf(row);
            if (rowId !== null && awaitsSendOutcome(row, since)) next.add(rowId);
        }
        const failedRows: Record<string, unknown>[] = [];
        for (const row of watchedRows) {
            const rowId = rowIdOf(row);
            if (rowId === null) continue;
            if (row["is_from_me"] === 1 && sendFailed(row) && !isPendingScheduled(row)) {
                failedRows.push(row);
                next.delete(rowId);
            } else if (awaitsSendOutcome(row, since)) {
                next.add(rowId);
            } else {
                next.delete(rowId);
            }
        }
        let kept = [...next];
        if (kept.length > MAX_SEND_OUTCOME_WATCH_ROWS) {
            kept = kept.sort((a, b) => b - a).slice(0, MAX_SEND_OUTCOME_WATCH_ROWS);
        }
        return {
            failedRows,
            commit: () => {
                this.#sendOutcomeWatch = new Set(kept);
                this.#sendOutcomeWatchSeeded = true;
            }
        };
    }

    /**
     * Re-read the messages you sent in the last {@link PART_SETTLE_WATCH_MS} and return the ones
     * whose parts data changed since it was last returned, so the phone gets the finished copy.
     * - A sent message joins the watch the first time a delta read returns it. A Send-Later message
     *   joins only once it has gone: while pending it carries its future send date, so it would
     *   otherwise use up its window before it is sent.
     * - A delta row already being returned only refreshes its fingerprint, so it is not sent twice.
     * - A watched row leaves the watch when it ages out, vanishes, or the watch is full (oldest
     *   first).
     * - Like a send failure from the send-outcome watch, each settled copy is returned once. If the
     *   listener's poll then fails before delivering it (a row fault), the app gets the finished
     *   copy with its next full sync, as it did before this watch.
     */
    #observePartSettling(deltaRows: readonly Record<string, unknown>[]): {
        settledRows: Record<string, unknown>[];
        commit: () => void;
    } {
        const columns = this.#partSettleColumns;
        if (columns.length === 0) return { settledRows: [], commit: () => undefined };
        const now = this.#now();
        const since = unixMsToAppleNanos(now - PART_SETTLE_WATCH_MS);
        const inWindow = (entry: PartSettleEntry): boolean => now - entry.firstSeenMs < PART_SETTLE_WATCH_MS;

        const deltaIds = new Set<number>();
        for (const row of deltaRows) {
            const rowId = rowIdOf(row);
            if (rowId !== null) deltaIds.add(rowId);
        }
        const toReread = [...this.#partSettleWatch]
            .filter(([rowId, entry]) => inWindow(entry) && !deltaIds.has(rowId))
            .map(([rowId]) => rowId);

        const next = new Map<number, PartSettleEntry>();
        const settledRows: Record<string, unknown>[] = [];
        for (const row of toReread.length === 0 ? [] : this.#readRowsById(toReread)) {
            const rowId = rowIdOf(row);
            const entry = rowId === null ? undefined : this.#partSettleWatch.get(rowId);
            if (rowId === null || entry === undefined) continue;
            const fingerprint = partFingerprint(row, columns);
            if (fingerprint !== entry.fingerprint) settledRows.push(row);
            next.set(rowId, { fingerprint, firstSeenMs: entry.firstSeenMs });
        }
        for (const row of deltaRows) {
            const rowId = rowIdOf(row);
            const date = row["date"];
            if (rowId === null || row["is_from_me"] !== 1 || typeof date !== "number" || date <= since) continue;
            if (isPendingScheduled(row)) continue;
            const known = this.#partSettleWatch.get(rowId);
            if (known !== undefined && !inWindow(known)) continue;
            next.set(rowId, { fingerprint: partFingerprint(row, columns), firstSeenMs: known?.firstSeenMs ?? now });
        }
        const kept = [...next].sort(([left], [right]) => right - left).slice(0, MAX_PART_SETTLE_WATCH_ROWS);
        return {
            settledRows,
            commit: () => {
                this.#partSettleWatch = new Map(kept);
            }
        };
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
        const legacy = this.#resolveLegacyPendingRegistry(cursor);
        const workingCursor = legacy.cursor;
        if (this.#columns.length === 0) {
            return { rows: [], cursor: workingCursor, cursorChanged: !sameCursor(cursor, workingCursor) };
        }
        const { where, params } = buildDeltaQuery(workingCursor, this.#message);
        const sql =
            `SELECT ${this.#select()} FROM message ` +
            `WHERE (${where}) AND message.ROWID > @afterRowId ` +
            `AND ${this.#visibleMessagePredicate()} ORDER BY message.ROWID ASC LIMIT @pageSize`;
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

        const trackedRowIds = workingCursor.pendingScheduledRowIds ?? [];
        const trackedRows = this.#tracksScheduledMessages() ? this.#readRowsById(trackedRowIds) : [];
        const trackedSet = new Set(trackedRowIds);
        const trackedFound = new Set(trackedRows.map(rowIdOf).filter((rowId): rowId is number => rowId !== null));

        // The targeted read is later than the general delta read, so its copy wins if both selected
        // the same ROWID. This also makes a state change between the two queries visible this poll.
        const cursorRowsById = new Map<number, Record<string, unknown>>();
        const cursorRowsWithoutId: Record<string, unknown>[] = [];
        for (const row of legacy.sentRowsToReplay) {
            const rowId = rowIdOf(row);
            if (rowId === null) cursorRowsWithoutId.push(row);
            else cursorRowsById.set(rowId, row);
        }
        for (const row of rows) {
            const rowId = rowIdOf(row);
            if (rowId === null) cursorRowsWithoutId.push(row);
            else cursorRowsById.set(rowId, row);
        }
        for (const row of trackedRows) {
            const rowId = rowIdOf(row);
            if (rowId !== null) cursorRowsById.set(rowId, row);
        }
        const cursorRows = [...cursorRowsWithoutId, ...cursorRowsById.values()].sort(
            (left, right) => (rowIdOf(left) ?? 0) - (rowIdOf(right) ?? 0)
        );

        const missingTracked = new Set(trackedRowIds.filter(rowId => !trackedFound.has(rowId)));
        // Prune vanished rows BEFORE adding newly discovered pending rows. At the registry cap, doing
        // this afterward would transiently overflow when one watched row disappears as another is
        // inserted, causing every retry to fail at the same point.
        const cursorForAdvance: Cursor =
            missingTracked.size === 0
                ? workingCursor
                : {
                      ...workingCursor,
                      pendingScheduledRowIds: trackedRowIds.filter(rowId => !missingTracked.has(rowId))
                  };
        const nextCursor = advanceCursor(cursorForAdvance, cursorRows);

        // Stable tracked-pending rows are internal watch state, not listener work. New/otherwise
        // changed pending rows remain in the result so the listener suppresses them as before.
        const eventRowsById = new Map<number, Record<string, unknown>>();
        const eventRowsWithoutId: Record<string, unknown>[] = [];
        for (const row of legacy.sentRowsToReplay) {
            const rowId = rowIdOf(row);
            if (rowId === null) eventRowsWithoutId.push(row);
            else eventRowsById.set(rowId, row);
        }
        for (const row of rows) {
            const rowId = rowIdOf(row);
            if (rowId === null) eventRowsWithoutId.push(row);
            else if (!trackedSet.has(rowId)) eventRowsById.set(rowId, row);
        }
        for (const row of trackedRows) {
            const rowId = rowIdOf(row);
            if (rowId !== null && !isPendingScheduled(row)) eventRowsById.set(rowId, row);
        }
        // A late send failure changes only `error`, which no tracked date reflects. The watched rows'
        // fresh copies are read last, so a failure seen here wins over an older delta copy.
        const sendOutcomes = this.#observeSendOutcomes(workingCursor.lastRowId, cursorRows);
        for (const row of sendOutcomes.failedRows) {
            const rowId = rowIdOf(row);
            if (rowId !== null) eventRowsById.set(rowId, row);
        }
        // Parts data that Messages finishes after the first read (a sent message with an effect)
        // moves no tracked date either, so a fresh copy of each such message is returned once more.
        const partSettling = this.#observePartSettling(cursorRows);
        for (const row of partSettling.settledRows) {
            const rowId = rowIdOf(row);
            if (rowId !== null && !eventRowsById.has(rowId)) eventRowsById.set(rowId, row);
        }
        const eventRows = [...eventRowsWithoutId, ...eventRowsById.values()].sort(
            (left, right) => (rowIdOf(left) ?? 0) - (rowIdOf(right) ?? 0)
        );
        // Every query has succeeded; only now replace the watch lists, so a failed read retries them.
        sendOutcomes.commit();
        partSettling.commit();
        return {
            rows: eventRows,
            cursor: nextCursor,
            cursorChanged: !sameCursor(cursor, nextCursor)
        };
    }

    /**
     * The chats that the given incoming messages read through: each chat holding one of `readRowIds`
     * and no unread incoming message after the newest of them, with that newest message's GUID and
     * read date (Unix ms). An older app marks a whole chat read on `chat-read-status-changed`, so a
     * chat with a newer unread message is left out rather than marked read too early. Bounded: at
     * most 250 ROWIDs per statement.
     */
    chatsReadThrough(
        readRowIds: readonly number[]
    ): { chatGuid: string; readThroughGuid: string; dateRead: number | null }[] {
        const ids = [...new Set(readRowIds.filter(rowId => Number.isSafeInteger(rowId) && rowId > 0))];
        if (ids.length === 0 || !["ROWID", "is_from_me", "is_read"].every(column => this.#message.has(column))) {
            return [];
        }
        const readThrough = new Map<number, number>();
        for (let start = 0; start < ids.length; start += 250) {
            const batch = ids.slice(start, start + 250);
            const rows = this.#db
                .prepare(
                    "SELECT chat_id AS chatId, MAX(message_id) AS readThrough FROM chat_message_join " +
                        `WHERE message_id IN (${batch.map(() => "?").join(",")}) GROUP BY chat_id`
                )
                .all(...batch) as { chatId: unknown; readThrough: unknown }[];
            for (const row of rows) {
                if (typeof row.chatId !== "number" || typeof row.readThrough !== "number") continue;
                readThrough.set(row.chatId, Math.max(readThrough.get(row.chatId) ?? 0, row.readThrough));
            }
        }
        const ordinary = [
            this.#message.has("item_type") ? "AND COALESCE(message.item_type, 0) = 0 " : "",
            this.#message.has("associated_message_type") ? "AND COALESCE(message.associated_message_type, 0) = 0 " : ""
        ].join("");
        const dateRead = this.#message.has("date_read") ? "rm.date_read" : "NULL";
        const stmt = this.#db.prepare(
            `SELECT chat.guid AS guid, rm.guid AS readThroughGuid, ${dateRead} AS dateRead, ` +
                "EXISTS(SELECT 1 FROM chat_message_join j " +
                "JOIN message ON message.ROWID = j.message_id " +
                "WHERE j.chat_id = chat.ROWID AND j.message_id > @readThrough " +
                "AND message.is_from_me = 0 AND COALESCE(message.is_read, 0) = 0 " +
                ordinary +
                `AND ${this.#visibleMessagePredicate()}) AS hasUnread ` +
                "FROM chat JOIN message AS rm ON rm.ROWID = @readThrough WHERE chat.ROWID = @chatId"
        );
        const chats: { chatGuid: string; readThroughGuid: string; dateRead: number | null }[] = [];
        for (const [chatId, through] of [...readThrough].sort((a, b) => a[0] - b[0])) {
            const row = stmt.get({ chatId, readThrough: through }) as
                { guid: unknown; readThroughGuid: unknown; dateRead: unknown; hasUnread: unknown } | undefined;
            if (
                row &&
                typeof row.guid === "string" &&
                row.guid.length > 0 &&
                typeof row.readThroughGuid === "string" &&
                row.readThroughGuid.length > 0 &&
                row.hasUnread === 0
            ) {
                chats.push({
                    chatGuid: row.guid,
                    readThroughGuid: row.readThroughGuid,
                    dateRead: readDateMs(row.dateRead)
                });
            }
        }
        return chats;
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
                `WHERE message.ROWID > @afterRowId AND ${this.#visibleMessagePredicate()} ` +
                `ORDER BY message.ROWID ASC LIMIT @limit`;
            return this.#db.prepare(sql).all({ afterRowId: opts.afterRowId, limit }) as Record<string, unknown>[];
        }
        if (opts.afterTimestamp !== undefined && this.#message.has("date")) {
            const cocoa = unixMsToAppleNanos(opts.afterTimestamp);
            const sql =
                `SELECT ${this.#select()} FROM message ` +
                `WHERE message.date > @cocoa AND ${this.#visibleMessagePredicate()} ` +
                `ORDER BY message.date ASC, message.ROWID ASC LIMIT @limit`;
            return this.#db.prepare(sql).all({ cocoa, limit }) as Record<string, unknown>[];
        }
        // No usable cursor (or no date column for the ms fallback) — page from the start,
        // oldest-first. Still bounded by LIMIT so the app can drain it incrementally.
        const sql =
            `SELECT ${this.#select()} FROM message WHERE ${this.#visibleMessagePredicate()} ` +
            "ORDER BY message.ROWID ASC LIMIT @limit";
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
        // A caller that asked for text search must never receive an unfiltered recent-message
        // page merely because this macOS schema lacks the text column. The public capability is
        // false for this schema; this is the defense-in-depth path for a stale client request.
        if (opts.text != null && opts.text !== "" && !this.#message.has("text")) return [];
        const hasDate = this.#message.has("date");
        const params: Record<string, unknown> = { limit: opts.limit, offset: opts.offset ?? 0 };
        const where: string[] = [this.#visibleMessagePredicate()];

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

    /**
     * Fixed global-search path used only behind `supports_message_search`. Unlike the legacy
     * multi-filter search, every row has a non-empty GUID and routable chat, and content hidden by
     * the phone (reaction overlays, retractions, or Recently Deleted) is excluded at the source.
     */
    searchBoundedText(text: string, limit = BOUNDED_SEARCH_MAX_RESULTS): Record<string, unknown>[] {
        if (!this.#supportsTextSearch) return [];
        if (!Number.isSafeInteger(limit) || limit < 1) return [];
        const boundedLimit = Math.min(BOUNDED_SEARCH_MAX_RESULTS, limit);
        const escaped = text.replace(/[\\%_]/g, ch => `\\${ch}`);
        const params = { text: `%${escaped}%`, limit: boundedLimit };
        const textPredicate = this.#searchesAttributedBody
            ? `(CASE
                WHEN typeof(message.text) = 'text' AND message.text <> '' THEN message.text
                ELSE ${ATTRIBUTED_BODY_TEXT_SQL_FUNCTION}(message.attributedBody)
              END) LIKE @text ESCAPE '\\'`
            : "typeof(message.text) = 'text' AND message.text LIKE @text ESCAPE '\\'";
        const where = [
            "typeof(message.guid) = 'text'",
            "message.guid <> ''",
            textPredicate,
            `EXISTS (
                SELECT 1 FROM chat_message_join cmj
                JOIN chat ON chat.ROWID = cmj.chat_id
                WHERE cmj.message_id = message.ROWID
                  AND typeof(chat.guid) = 'text' AND chat.guid <> ''
            )`
        ];
        if (this.#message.has("associated_message_type")) {
            where.push(
                `(message.associated_message_type IS NULL OR message.associated_message_type NOT IN (${OVERLAY_ASSOCIATED_MESSAGE_TYPES.join(", ")}))`
            );
        }
        if (this.#message.has("date_retracted")) {
            where.push("COALESCE(message.date_retracted, 0) = 0");
        }
        if (this.#filtersSummaryRetractions) {
            where.push(`${MESSAGE_HAS_RETRACTION_SQL_FUNCTION}(message.message_summary_info) = 0`);
        }
        where.push(this.#visibleMessagePredicate());
        const sql =
            `SELECT ${this.#select()} FROM message WHERE ${where.join(" AND ")} ` +
            "ORDER BY message.date DESC, message.guid ASC, message.ROWID ASC LIMIT @limit";
        return this.#db.prepare(sql).all(params) as Record<string, unknown>[];
    }

    /** Hydrate specific messages by GUID — the fast path when the dylib pushes a GUID. */
    byGuid(guids: readonly string[]): Record<string, unknown>[] {
        if (guids.length === 0 || this.#columns.length === 0) return [];
        const placeholders = guids.map(() => "?").join(",");
        const sql =
            `SELECT ${this.#select()} FROM message WHERE message.guid IN (${placeholders}) ` +
            `AND ${this.#visibleMessagePredicate()}`;
        return this.#db.prepare(sql).all(...guids) as Record<string, unknown>[];
    }

    /** Strict restoration lookup: hidden duplicates still make a GUID's identity ambiguous. */
    byUniqueGuid(guid: string): Record<string, unknown> | undefined {
        return this.#db.transaction(() => {
            const identities = this.#db.prepare("SELECT ROWID FROM message WHERE guid = ? LIMIT 2").all(guid);
            if (identities.length > 1) throw new Error("message GUID is ambiguous");
            return identities.length === 0 ? undefined : this.byGuid([guid])[0];
        }).deferred();
    }
}
