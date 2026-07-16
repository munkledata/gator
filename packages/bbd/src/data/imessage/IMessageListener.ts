import type { EventBus } from "../../core/bus";
import type { Logger } from "../../core/logger";
import type { DomainEvents } from "../../events";
import type { MessageReader } from "./MessageReader";
import type { DeletedMessageReader } from "./DeletedMessageReader";
import { type Cursor, INITIAL_CURSOR } from "./cursor";
import { isPendingScheduled } from "./appleConstants";

/** Persistence for the detection cursor (e.g. a row in the config DB). */
export interface CursorStore {
    load(): Promise<Cursor>;
    save(cursor: Cursor): Promise<void>;
}

const asNumber = (v: unknown): number => (typeof v === "number" ? v : 0);

/**
 * Turns chat.db deltas into domain events.
 *
 * On each `poll()` (driven by the watcher), it reads everything new/updated since
 * the persisted cursor and emits `new-message` for fresh inserts (ROWID beyond the
 * previous high-water mark) and `updated-message` for rows that came back because a
 * tracked date advanced (edit, unsend, delivery/read receipt). The cursor is then
 * advanced and persisted, so a restart resumes exactly where it left off. This is
 * the same event surface the legacy `IMessageListener` exposed, so downstream
 * (the serializer, sinks) is unaffected.
 *
 * When a {@link DeletedMessageReader} is supplied (macOS 13+), the SAME tick also detects
 * "Recently Deleted" rows and emits `message-deleted` — deletions leave no trace in the
 * insert/update cursor, so this is the only way clients learn a message was removed (P6).
 */
export class IMessageListener {
    readonly #reader: MessageReader;
    readonly #deletedReader: DeletedMessageReader | undefined;
    readonly #cursorStore: CursorStore;
    readonly #bus: EventBus<DomainEvents>;
    readonly #logger: Logger;
    #cursor: Cursor = INITIAL_CURSOR;

    constructor(
        reader: MessageReader,
        cursorStore: CursorStore,
        bus: EventBus<DomainEvents>,
        logger: Logger,
        deletedReader?: DeletedMessageReader
    ) {
        this.#reader = reader;
        this.#cursorStore = cursorStore;
        this.#bus = bus;
        this.#logger = logger.child({ component: "IMessageListener" });
        this.#deletedReader = deletedReader;
    }

    async init(): Promise<void> {
        this.#cursor = await this.#cursorStore.load();
    }

    get cursor(): Cursor {
        return this.#cursor;
    }

    /** Read the delta since the cursor, emit events, advance + persist the cursor. */
    async poll(): Promise<number> {
        const previous = this.#cursor;
        // A transient chat.db read failure (SQLITE_BUSY/IOERR while Messages is writing) must degrade
        // to "no message changes this tick" + a log, never throw out of poll (audit F19). We do NOT
        // return early: deletion detection below uses an INDEPENDENT cursor/table, so a persistent
        // message-read fault must not permanently disable it (Finding 3). On failure the message marks
        // stay at `previous` (cursor = previous, rows = []), so the next watcher tick re-reads the same
        // message delta — no loss — while deletions can still advance maxDeleteDate this tick.
        let rows: Record<string, unknown>[] = [];
        let cursor: Cursor = previous;
        try {
            const result = this.#reader.readSince(previous);
            rows = result.rows;
            cursor = result.cursor;
        } catch (e) {
            this.#logger.error("readSince failed; skipping message changes this poll (message marks unchanged)", e);
        }

        let suppressed = 0;
        for (const row of rows) {
            // Apple "Send Later" (schema-gaps P2): a still-PENDING scheduled row was INSERTed with a
            // FUTURE date and hasn't sent — emitting it would surface/notify a message from the future.
            // Suppress it here (the cursor still advanced past its ROWID). When it later sends, is_sent
            // flips to 1 → isPendingScheduled false → it re-qualifies via the date clause and emits as
            // updated-message (its ROWID is already below the high-water mark); the app upserts on
            // updated-message. See cursor.ts advanceCursor for the full never-miss/never-re-emit proof.
            if (isPendingScheduled(row)) {
                suppressed++;
                continue;
            }
            const isNew = asNumber(row["ROWID"]) > previous.lastRowId;
            this.#bus.emit(isNew ? "new-message" : "updated-message", row);
        }

        // Deletion detection, same tick. Ordered AFTER the message EMIT so a deletion-read failure
        // can't drop message events — but it runs even when the message READ above failed (its cursor
        // is independent, Finding 3). Reads from the SAME start-of-poll cursor (the deletion mark is
        // independent of the message ROWID/date marks) and only advances maxDeleteDate. Degrades to
        // "no deletions" when the reader is absent (older macOS / degraded read path) or throws
        // (transient chat.db busy) — never propagates out of poll (invariant 5, audit F19).
        let nextCursor = cursor;
        let deletedCount = 0;
        if (this.#deletedReader) {
            try {
                const del = this.#deletedReader.readSince(previous);
                for (const d of del.rows) this.#bus.emit("message-deleted", d);
                deletedCount = del.rows.length;
                nextCursor = { ...nextCursor, maxDeleteDate: del.maxDeleteDate };
            } catch (e) {
                this.#logger.error("deletion read failed; skipping deletions this poll (cursor unchanged)", e);
            }
        }

        if (rows.length > 0 || deletedCount > 0) {
            this.#cursor = nextCursor;
            await this.#cursorStore.save(nextCursor);
            this.#logger.debug(
                `emitted ${rows.length - suppressed} change(s) (${suppressed} pending Send-Later suppressed) + ` +
                    `${deletedCount} deletion(s); cursor at ROWID ${nextCursor.lastRowId}`
            );
        }
        return rows.length + deletedCount;
    }
}
