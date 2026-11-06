import type { EventBus } from "../../core/bus";
import type { Logger } from "../../core/logger";
import { formatSafeErrorMetadata } from "../../core/safeError";
import type { DomainEvents } from "../../events";
import type { MessageReader } from "./MessageReader";
import type { DeletedReadResult } from "./DeletedMessageReader";
import { type Cursor, INITIAL_CURSOR } from "./cursor";
import { isPendingScheduled } from "./appleConstants";

/** Persistence for the detection cursor (e.g. a row in the config DB). */
export interface CursorStore {
    load(): Promise<Cursor>;
    save(cursor: Cursor): Promise<void>;
    /**
     * True when the last load() found a saved cursor it could not use and returned the initial
     * cursor instead. The listener then seeds its position from the messages already in chat.db
     * (one aggregate read) so they are not sent again. Stores that never discard a saved cursor can
     * leave this out.
     */
    readonly discardedUnreadableCursor?: boolean;
    /**
     * True when the last load() found no saved cursor at all; the listener then seeds its position
     * from chat.db the same way. Stores that cannot tell leave this out.
     */
    readonly missingCursorFile?: boolean;
}

export interface IMessageListenerStatus {
    messageReadFailed: boolean;
    deletionReadFailed: boolean;
    pollFailed: boolean;
    cursorSaveFailed: boolean;
    pollOverdue: boolean;
}

export interface IMessageListenerOptions {
    /** Injectable monotonic clock for deterministic poll-age health checks. */
    now?: () => number;
    /**
     * Shared durable observation owner; returns only after every observed deletion is persisted.
     * Without it, the listener reads no deletions.
     */
    readObservedDeletions?: (cursor: Cursor) => DeletedReadResult;
    /** Independent versioned transition observation; failures never suppress legacy delivery. */
    observeMessageState?: () => void;
}

const asNumber = (v: unknown): number => (typeof v === "number" ? v : 0);
const IMESSAGE_POLL_OVERDUE_MS = 15_000;
/** A message row whose processing faults this many polls in a row is skipped so the feed moves on. */
const MESSAGE_ROW_FAULT_SKIP_THRESHOLD = 2;
/** Bound on remembered faulting ROWIDs between cleanly processed polls; the oldest entry drops first. */
const MESSAGE_ROW_FAULTS_MAX = 256;

/**
 * Turns chat.db deltas into domain events.
 *
 * On each `poll()` (driven by the watcher), it reads everything new/updated since
 * the cursor and emits `new-message` for fresh inserts (ROWID beyond the
 * previous high-water mark) and `updated-message` for rows that came back because a
 * tracked date advanced (edit, unsend, delivery/read receipt). The position then always
 * moves forward in memory and is saved to cursor.json. A failed save is retried on every
 * poll, and only a restart before it succeeds sends the unsaved messages again. This is
 * the same event surface the legacy `IMessageListener` exposed, so downstream
 * (the serializer, sinks) is unaffected. On a first run, or when cursor.json is missing or
 * unusable, `init()` seeds the position from the newest message already in chat.db
 * (MessageReader.seedCursor), so the history is neither read row by row nor sent again.
 *
 * When `readObservedDeletions` is supplied, the SAME tick also asks the shared deletion ledger
 * for the "Recently Deleted" rows (macOS 13+) newer than the cursor's deletion mark and emits
 * `message-deleted` for each — deletions leave no trace in the insert/update cursor, so this is
 * the only way clients learn a message was removed (P6).
 */
export class IMessageListener {
    readonly #reader: MessageReader;
    readonly #cursorStore: CursorStore;
    readonly #bus: EventBus<DomainEvents>;
    readonly #logger: Logger;
    readonly #readObservedDeletions: IMessageListenerOptions["readObservedDeletions"];
    readonly #observeMessageState: IMessageListenerOptions["observeMessageState"];
    readonly #now: () => number;
    #cursor: Cursor = INITIAL_CURSOR;
    #pollTail: Promise<void> = Promise.resolve();
    #pollExecuting = false;
    #activePollStartedAt: number | null = null;
    #lastActivePollClockAt: number | null = null;
    #pollTimingUnreliable = false;
    #messageReadFailed = false;
    #deletionReadFailed = false;
    #messageStateReadFailed = false;
    #pollFailed = false;
    #cursorSaveFailed = false;
    /** ROWID → consecutive processing faults, kept only until a poll processes its rows cleanly. */
    readonly #rowFaults = new Map<number, number>();

    constructor(
        reader: MessageReader,
        cursorStore: CursorStore,
        bus: EventBus<DomainEvents>,
        logger: Logger,
        options: IMessageListenerOptions = {}
    ) {
        this.#reader = reader;
        this.#cursorStore = cursorStore;
        this.#bus = bus;
        this.#logger = logger.child({ component: "IMessageListener" });
        this.#readObservedDeletions = options.readObservedDeletions;
        this.#observeMessageState = options.observeMessageState;
        this.#now = options.now ?? (() => performance.now());
    }

    async init(): Promise<void> {
        const loaded = await this.#cursorStore.load();
        const noSavedPosition =
            this.#cursorStore.discardedUnreadableCursor === true || this.#cursorStore.missingCursorFile === true;
        if (!noSavedPosition) {
            this.#cursor = loaded;
            return;
        }
        // No usable saved position (a new install, or cursor.json was removed or damaged): start from
        // the newest message already in chat.db with one aggregate read, instead of reading every row
        // to get there. A failed seed throws, so the read path fails to start loudly rather than start
        // from 0 and send every message in chat.db to every phone.
        this.#cursor = this.#reader.seedCursor(loaded);
        // Save the seeded position right away: it repairs a damaged cursor.json, and a restart before
        // the first change does not depend on seeding again. A failed save is retried on every poll.
        await this.#saveCursor(this.#cursor);
    }

    get cursor(): Cursor {
        return this.#cursor;
    }

    /** Retained poll outcomes and age only; no database, cursor-store, or event-bus work. */
    status(): IMessageListenerStatus {
        let pollOverdue = false;
        if (this.#pollExecuting) {
            const now = this.#readClock();
            if (
                this.#pollTimingUnreliable ||
                this.#activePollStartedAt === null ||
                now === null ||
                this.#lastActivePollClockAt === null ||
                now < this.#lastActivePollClockAt
            ) {
                this.#pollTimingUnreliable = true;
                pollOverdue = true;
            } else {
                this.#lastActivePollClockAt = now;
                pollOverdue = now - this.#activePollStartedAt >= IMESSAGE_POLL_OVERDUE_MS;
            }
        }
        return {
            messageReadFailed: this.#messageReadFailed,
            deletionReadFailed: this.#deletionReadFailed || this.#messageStateReadFailed,
            pollFailed: this.#pollFailed,
            cursorSaveFailed: this.#cursorSaveFailed,
            pollOverdue
        };
    }

    /** Read the delta since the cursor, emit events, advance + persist the cursor. */
    poll(): Promise<number> {
        const result = this.#pollTail.then(() => {
            this.#recordPollStart();
            return this.#pollOnce();
        });
        const observed = result.then(
            count => {
                this.#pollFailed = false;
                this.#recordPollSettlement();
                return count;
            },
            error => {
                this.#pollFailed = true;
                this.#recordPollSettlement();
                throw error;
            }
        );
        // Preserve strict FIFO admission without letting one rejected poll poison later polls.
        this.#pollTail = observed.then(
            () => undefined,
            () => undefined
        );
        return observed;
    }

    #readClock(): number | null {
        try {
            const now = this.#now();
            return Number.isFinite(now) ? now : null;
        } catch {
            return null;
        }
    }

    #recordPollStart(): void {
        const startedAt = this.#readClock();
        this.#pollExecuting = true;
        this.#activePollStartedAt = startedAt;
        this.#lastActivePollClockAt = startedAt;
        this.#pollTimingUnreliable = startedAt === null;
    }

    #recordPollSettlement(): void {
        this.#pollExecuting = false;
        this.#activePollStartedAt = null;
        this.#lastActivePollClockAt = null;
        this.#pollTimingUnreliable = false;
    }

    /** Settle only after every poll admitted before watcher shutdown has finished its physical work. */
    drain(): Promise<void> {
        return this.#pollTail;
    }

    /** Save the cursor; a failure is reported once through the health status and retried on every poll. */
    async #saveCursor(cursor: Cursor): Promise<void> {
        try {
            await this.#cursorStore.save(cursor);
            if (this.#cursorSaveFailed) this.#logger.info("read path: cursor.json saved again");
            this.#cursorSaveFailed = false;
        } catch (error) {
            if (!this.#cursorSaveFailed) {
                this.#logger.warn(
                    "read path: cursor.json could not be saved; new messages are still sent once each, " +
                        "but a restart before it is saved sends the messages since the last save again; " +
                        `retrying on every poll; ${formatSafeErrorMetadata(error)}`
                );
            }
            this.#cursorSaveFailed = true;
        }
    }

    /** Count one processing fault for a row and return its consecutive fault count. Bounded. */
    #noteRowFault(rowId: number): number {
        const count = (this.#rowFaults.get(rowId) ?? 0) + 1;
        this.#rowFaults.delete(rowId); // re-insert, so the least recently faulted row is first to drop
        this.#rowFaults.set(rowId, count);
        while (this.#rowFaults.size > MESSAGE_ROW_FAULTS_MAX) {
            const oldest = this.#rowFaults.keys().next().value;
            if (oldest === undefined) break;
            this.#rowFaults.delete(oldest);
        }
        return count;
    }

    async #pollOnce(): Promise<number> {
        const previous = this.#cursor;
        // A transient chat.db read failure (SQLITE_BUSY/IOERR while Messages is writing) must degrade
        // to "no message changes this tick" + a log, never throw out of poll (audit F19). We do NOT
        // return early: deletion detection below uses an INDEPENDENT cursor/table, so a persistent
        // message-read fault must not permanently disable it (Finding 3). On failure the message marks
        // stay at `previous` (cursor = previous, rows = []), so the next watcher tick re-reads the same
        // message delta — no loss — while deletions can still advance maxDeleteDate this tick.
        let rows: Record<string, unknown>[] = [];
        let cursor: Cursor = previous;
        let messageCursorChanged = false;
        try {
            const result = this.#reader.readSince(previous);
            rows = result.rows;
            cursor = result.cursor;
            messageCursorChanged = result.cursorChanged;
            this.#messageReadFailed = false;
        } catch (e) {
            this.#messageReadFailed = true;
            this.#logger.error(
                `imessage poll message read failed; message cursor unchanged; ${formatSafeErrorMetadata(e)}`
            );
        }

        let suppressed = 0;
        let emitted = 0;
        const readRowIds: number[] = [];
        for (const row of rows) {
            const rowId = asNumber(row["ROWID"]);
            try {
                // Apple "Send Later" (schema-gaps P2): a still-PENDING scheduled row was INSERTed with a
                // FUTURE date and hasn't sent — emitting it would surface/notify a message from the
                // future. Suppress it here (the cursor still advances past its ROWID). When it later
                // sends, schedule_state leaves {1,2} (observed on-time transition: 2 → 3), its durably
                // tracked ROWID is re-read on each poll until terminal, then emits once as
                // updated-message (ROWID is below the high-water mark); the app upserts it. Raw is_sent
                // is already 1 pending and is deliberately ignored. See cursor.ts for the
                // equal-date/restart-safe never-miss and never-re-emit proof.
                if (isPendingScheduled(row)) {
                    suppressed++;
                    continue;
                }
                const isNew = rowId > previous.lastRowId;
                this.#bus.emit(isNew ? "new-message" : "updated-message", row);
                emitted++;
                // An incoming message whose read date moved past the old mark was read on the Mac or
                // another Apple device; collect it so the phone can clear that chat's unread state.
                // Note: a chat left open in a Messages window on the Mac marks each new message read
                // the moment it arrives, so the phone then sees those messages as already read (as
                // Apple's own devices do).
                if (
                    row["is_from_me"] === 0 &&
                    row["is_read"] === 1 &&
                    asNumber(row["date_read"]) > previous.maxDateRead &&
                    rowId > 0
                ) {
                    readRowIds.push(rowId);
                }
            } catch (error) {
                // The bus isolates its subscribers, so a fault here is in the listener's own work on
                // this row. The first time, the poll fails with the message cursor unchanged and the
                // next poll reads the same rows again; a row that faults again is skipped and the
                // cursor moves past it, so one bad row cannot stall every later message. Only the
                // ROWID is logged, never the row.
                if (this.#noteRowFault(rowId) >= MESSAGE_ROW_FAULT_SKIP_THRESHOLD) {
                    this.#logger.warn(
                        "imessage poll skipped a message row after repeated processing faults; " +
                            `ROWID=${rowId}; ${formatSafeErrorMetadata(error)}`
                    );
                    continue;
                }
                this.#logger.error(
                    "imessage poll message processing failed; message cursor unchanged; retrying next poll; " +
                        `ROWID=${rowId}; ${formatSafeErrorMetadata(error)}`
                );
                throw error;
            }
        }
        // Every row was processed or deliberately skipped, so the next fault starts a fresh count.
        this.#rowFaults.clear();
        // One `chat-read-status-changed` per chat that is now read through its newest incoming
        // message. A failed lookup only loses this live hint: the app still gets the per-message
        // updates above, and its next sync carries the read state.
        if (readRowIds.length > 0) {
            try {
                for (const chat of this.#reader.chatsReadThrough(readRowIds)) {
                    this.#bus.emit("chat-read-status-changed", { ...chat, read: true });
                }
            } catch (e) {
                this.#logger.warn(`imessage poll read-status lookup failed; ${formatSafeErrorMetadata(e)}`);
            }
        }

        // Deletion detection, same tick. Ordered AFTER the message EMIT so a deletion-read failure
        // can't drop message events — but it runs even when the message READ above failed (its cursor
        // is independent, Finding 3). Reads from the SAME start-of-poll cursor (the deletion mark is
        // independent of the message ROWID/date marks) and only advances maxDeleteDate. Degrades to
        // "no deletions" when there is no ledger read or it throws (transient chat.db busy, or a failed
        // ledger save) — never propagates out of poll (invariant 5, audit F19).
        let nextCursor = cursor;
        let deletedCount = 0;
        if (this.#observeMessageState) {
            // Message sync is retried on every poll, so log only when it stops and when it comes back.
            try {
                this.#observeMessageState();
                if (this.#messageStateReadFailed) this.#logger.info("message sync recovered");
                this.#messageStateReadFailed = false;
            } catch (error) {
                if (!this.#messageStateReadFailed) {
                    this.#logger.warn(
                        "message sync is unavailable; messages are still delivered; retrying on every poll " +
                            `(a failed sync save needs a Gator restart); ${formatSafeErrorMetadata(error)}`
                    );
                }
                this.#messageStateReadFailed = true;
            }
        }
        // The shared deletion ledger first saves what is in Recently Deleted (nothing on older macOS),
        // then returns the rows newer than the mark, oldest first, and the mark moves to the newest.
        // So each deletion is sent once, and again only if the message is recovered and deleted again
        // (a later delete_date). On first run or upgrade the mark is seeded to the newest deletion
        // already in chat.db, so history does not replay (if that seed read fails, the mark falls back
        // to 0 and history replays once). A row that first appears at or below the mark
        // is not sent here (`>`, like the message dates), but the ledger keeps it for the catch-up
        // route (GET /api/v1/message/deleted with ledger=1). A failed read leaves the mark unchanged,
        // so the next poll retries.
        if (this.#readObservedDeletions) {
            try {
                const del = this.#readObservedDeletions(previous);
                for (const d of del.rows) this.#bus.emit("message-deleted", d);
                deletedCount = del.rows.length;
                nextCursor = { ...nextCursor, maxDeleteDate: del.maxDeleteDate };
                this.#deletionReadFailed = false;
            } catch (e) {
                this.#deletionReadFailed = true;
                this.#logger.error(
                    `imessage poll deletion read failed; deletion cursor unchanged; ${formatSafeErrorMetadata(e)}`
                );
            }
        }

        const changed = rows.length > 0 || messageCursorChanged || deletedCount > 0;
        // After a failed save, retry it on every poll, even one with no changes. Otherwise a
        // cursor.json fixed while Gator runs keeps its old position until the next message, and a
        // restart before then sends everything since that old position again.
        if (changed || this.#cursorSaveFailed) {
            // Keep the new position in memory even when the save fails. These rows were already sent,
            // so keeping the old position would send them again on every poll (every 5 seconds while
            // the disk is full). The save is retried on every poll. Until it works, a restart starts
            // from the last saved position and sends those messages once more, which is better than
            // losing them.
            await this.#saveCursor(nextCursor);
            this.#cursor = nextCursor;
            this.#logger.debug(
                `imessage poll completed; changes_emitted=${emitted} ` +
                    `pending_suppressed=${suppressed} deletions_emitted=${deletedCount}`
            );
        }
        return rows.length + deletedCount;
    }
}
