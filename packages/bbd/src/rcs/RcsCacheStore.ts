import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, and, desc, isNull } from "drizzle-orm";
import {
    rcsConversationsTable,
    rcsMessagesTable,
    rcsAttachmentsTable,
    rcsReactionsTable,
    rcsCursorTable,
    rcsSyncStateTable
} from "./rcsTables";
import type {
    RcsSidecarAttachment,
    RcsSidecarConversation,
    RcsSidecarMessage,
    RcsSidecarReaction
} from "./rcsTypes";
import { statusRank } from "./rcsGap";

/** A stored attachment plus the message it belongs to (Prompt 6's media route needs the pair). */
export interface StoredRcsAttachment extends RcsSidecarAttachment {
    messageId: string;
}

/** One row of `rcs_sync_state` — a conversation's FORWARD currency (see the table doc). */
export type RcsSyncState = typeof rcsSyncStateTable.$inferSelect;

/** Per-conversation backfill cursor state. */
export interface RcsCursorState {
    cursor: string | null;
    backfilledComplete: boolean;
}

/**
 * The RCS message cache (better-sqlite3 via Drizzle), mirroring the {@link DrizzleWebhookStore}
 * store-class pattern: own handle on a dedicated `rcs.db`, `CREATE TABLE IF NOT EXISTS`, typed
 * Drizzle queries. Typecheck-verified here; the unit tests exercise it against a `:memory:` /
 * temp-file DB (better-sqlite3 is available in tests). All writes are synchronous — no async
 * interleave — so upserts + the attachment replace need no explicit transaction.
 */
export class RcsCacheStore {
    readonly #db: BetterSQLite3Database;
    /** The raw handle, kept for the seeding + counter statements Drizzle can't express. */
    readonly #sqlite: Database.Database;

    constructor(dbPath: string) {
        const sqlite = new Database(dbPath);
        sqlite.pragma("journal_mode = WAL");
        sqlite.exec(
            `CREATE TABLE IF NOT EXISTS rcs_conversations (
                 id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, participants_json TEXT NOT NULL,
                 is_group INTEGER NOT NULL, snippet TEXT, last_ts_ms INTEGER NOT NULL, unread INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_rcs_messages_conv ON rcs_messages (conv_id, ts_ms);
             CREATE TABLE IF NOT EXISTS rcs_attachments (
                 message_id TEXT NOT NULL, media_id TEXT NOT NULL, mime_type TEXT, file_name TEXT,
                 size_bytes INTEGER, decryption_key TEXT, PRIMARY KEY (message_id, media_id)
             );
             CREATE TABLE IF NOT EXISTS rcs_reactions (
                 message_id TEXT NOT NULL, sender TEXT NOT NULL, emoji TEXT NOT NULL,
                 PRIMARY KEY (message_id, sender, emoji)
             );
             CREATE TABLE IF NOT EXISTS rcs_cursor (
                 conv_id TEXT PRIMARY KEY, cursor TEXT, backfilled_complete INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS rcs_sync_state (
                 conv_id         TEXT PRIMARY KEY,
                 phone_id        TEXT    NOT NULL DEFAULT '',
                 hw_msg_id       INTEGER NOT NULL DEFAULT 0,
                 hw_ts_ms        INTEGER NOT NULL DEFAULT 0,
                 conv_latest_id  TEXT    NOT NULL DEFAULT '',
                 conv_ts_ms      INTEGER NOT NULL DEFAULT 0,
                 swept_at        INTEGER NOT NULL DEFAULT 0,
                 deep_swept_at   INTEGER NOT NULL DEFAULT 0,
                 attempts        INTEGER NOT NULL DEFAULT 0,
                 next_attempt_at INTEGER NOT NULL DEFAULT 0,
                 outcome         TEXT    NOT NULL DEFAULT '',
                 last_error      TEXT,
                 gap_cursor      TEXT
             );
             CREATE INDEX IF NOT EXISTS idx_rcs_sync_due ON rcs_sync_state (next_attempt_at);
             CREATE TABLE IF NOT EXISTS rcs_ingest_log (
                 msg_id TEXT PRIMARY KEY,
                 seq    INTEGER NOT NULL
             );
             CREATE UNIQUE INDEX IF NOT EXISTS idx_rcs_ingest_seq ON rcs_ingest_log (seq);
             CREATE TABLE IF NOT EXISTS rcs_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`
        );
        this.#sqlite = sqlite;
        this.#db = drizzle(sqlite);
        this.#seedForwardState();
    }

    /**
     * One-shot seeding of the forward-currency tables from the history already on disk. Runs
     * inside the constructor, immediately after the DDL, and is a no-op on every later boot.
     *
     * GUARDED BY A `seeded` MARKER RATHER THAN RELYING ON `INSERT OR IGNORE` ALONE. The plan
     * called the raw statements self-idempotent, and for the rows they touch they are — but
     * re-running them is not merely wasteful, it is subtly WRONG. `rcs_ingest_log.seq` carries a
     * UNIQUE index, and the seed assigns `ROW_NUMBER()` over all of `rcs_messages`. On a second
     * run any message that reached `rcs_messages` WITHOUT a journal entry (the backward backfill
     * writes messages and deliberately does not journal them) would be handed a row number that
     * some existing row already owns, and `INSERT OR IGNORE` would swallow the collision — so the
     * message would be silently skipped rather than journalled. A marker makes "seed exactly once"
     * explicit instead of emergent.
     *
     * Everything here is additive: no existing table is read for anything but its contents, and
     * `rcs_cursor` is not touched, reset, or redefined.
     */
    #seedForwardState(): void {
        const already = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'seeded'").get() as
            | { v: string }
            | undefined;
        if (already) return;

        this.#sqlite.transaction(() => {
            // A uuid minted once per rcs.db FILE. If the file is deleted or restored from a
            // backup, a new uuid is minted and a client can tell its cursor is meaningless
            // instead of trusting a sequence number from a different history.
            this.#sqlite
                .prepare("INSERT OR IGNORE INTO rcs_meta (k, v) VALUES ('generation', ?)")
                .run(randomUUID());

            // Seed the journal from what we already hold, in (ts, id) order, so a client's first
            // pull starts at the head rather than replaying the entire cache as "new".
            this.#sqlite.exec(
                `INSERT OR IGNORE INTO rcs_ingest_log (msg_id, seq)
                   SELECT id, ROW_NUMBER() OVER (ORDER BY ts_ms, CAST(id AS INTEGER)) FROM rcs_messages;`
            );
            this.#sqlite.exec(
                `INSERT OR IGNORE INTO rcs_meta (k, v)
                   VALUES ('seq', (SELECT COALESCE(MAX(seq), 0) FROM rcs_ingest_log));`
            );

            // Seed watermarks from stored history so the first sweep is not a full re-page.
            this.#sqlite.exec(
                `INSERT OR IGNORE INTO rcs_sync_state (conv_id, hw_msg_id, hw_ts_ms)
                   SELECT conv_id, MAX(CAST(id AS INTEGER)), MAX(ts_ms) FROM rcs_messages GROUP BY conv_id;`
            );

            this.#sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('seeded', ?)").run(
                String(Date.now())
            );
        })();
    }

    // ---- conversations ----

    upsertConversation(conv: RcsSidecarConversation): void {
        const row = {
            id: conv.conversationID,
            type: conv.type,
            name: conv.name ? conv.name : null,
            participantsJson: JSON.stringify(conv.participants ?? []),
            isGroup: conv.isGroup ? 1 : 0,
            snippet: conv.lastMessageSnippet ? conv.lastMessageSnippet : null,
            lastTsMs: conv.lastMessageTimestampMs ?? 0,
            unread: conv.unread ? 1 : 0
        };
        this.#db
            .insert(rcsConversationsTable)
            .values(row)
            .onConflictDoUpdate({ target: rcsConversationsTable.id, set: row })
            .run();
    }

    upsertConversations(convs: readonly RcsSidecarConversation[]): void {
        for (const c of convs) this.upsertConversation(c);
    }

    getConversation(id: string): RcsSidecarConversation | undefined {
        const row = this.#db
            .select()
            .from(rcsConversationsTable)
            .where(eq(rcsConversationsTable.id, id))
            .get();
        return row ? rowToConversation(row) : undefined;
    }

    /**
     * Create conversation rows for any conv_id that has MESSAGES but no conversation — a
     * "message-first" thread that was only ever synthesized in memory and never persisted.
     *
     * Such a thread is invisible: `get-chats` serves from {@link listConversations}, so the app
     * never lists it no matter how many messages arrive. Verified in production on 2026-07-27,
     * where conversations `221`, `822` and `94` each had messages and no row — `822` being the
     * first-ever text from a new number, the exact "message I can see in Google Messages but not
     * in the app" complaint that started this whole audit.
     *
     * Runs once at listener start. Rebuilds each row from that thread's own newest message, which
     * is all the information we have; a later real conversation snapshot upserts over it.
     * Returns the ids repaired so the caller can log them (no silent repairs).
     */
    repairOrphanedConversations(): string[] {
        const orphans = this.#db
            .select({ convId: rcsMessagesTable.convId })
            .from(rcsMessagesTable)
            .leftJoin(rcsConversationsTable, eq(rcsConversationsTable.id, rcsMessagesTable.convId))
            .where(isNull(rcsConversationsTable.id))
            .groupBy(rcsMessagesTable.convId)
            .all();

        const repaired: string[] = [];
        for (const { convId } of orphans) {
            const newest = this.#db
                .select()
                .from(rcsMessagesTable)
                .where(eq(rcsMessagesTable.convId, convId))
                .orderBy(desc(rcsMessagesTable.tsMs))
                .get();
            if (!newest) continue;
            // Prefer a counterparty as the participant: our own address is not a useful title.
            const sender = this.#db
                .select()
                .from(rcsMessagesTable)
                .where(and(eq(rcsMessagesTable.convId, convId), eq(rcsMessagesTable.senderIsMe, 0)))
                .orderBy(desc(rcsMessagesTable.tsMs))
                .get();
            this.upsertConversation({
                conversationID: convId,
                type: newest.type,
                name: "",
                participants: sender ? [sender.sender] : [],
                isGroup: false,
                lastMessageSnippet: newest.text ?? "",
                lastMessageTimestampMs: newest.tsMs,
                unread: false
            });
            repaired.push(convId);
        }
        return repaired;
    }

    /** All conversations, most-recent first (Prompt 6's `get-chats`). */
    listConversations(): RcsSidecarConversation[] {
        return this.#db
            .select()
            .from(rcsConversationsTable)
            .orderBy(desc(rcsConversationsTable.lastTsMs))
            .all()
            .map(rowToConversation);
    }

    // ---- messages ----

    /**
     * Idempotent upsert by messageID. Returns `isNew:true` on a first insert, `false` when the
     * row already existed (a status/text advance) — the listener uses this to fan the event out
     * as `new-message` vs `updated-message`. Also returns `changed:true` when an EXISTING row's
     * status or text actually advanced, so the listener can push a status update (delivered/read/
     * edit) but SKIP a re-delivery that changed nothing but the reaction snapshot (reactions ride
     * on message frames and are relayed separately — pushing them would wake the device for nothing).
     */
    upsertMessage(msg: RcsSidecarMessage): { isNew: boolean; changed: boolean } {
        const existing = this.#db
            .select({ id: rcsMessagesTable.id, status: rcsMessagesTable.status, text: rcsMessagesTable.text })
            .from(rcsMessagesTable)
            .where(eq(rcsMessagesTable.id, msg.messageID))
            .get();
        const row = {
            id: msg.messageID,
            convId: msg.conversationID,
            sender: msg.sender,
            senderIsMe: msg.senderIsMe ? 1 : 0,
            text: msg.text ? msg.text : null,
            tsMs: msg.timestampMs ?? 0,
            type: msg.type,
            status: msg.status,
            statusRaw: msg.statusRaw ? msg.statusRaw : null,
            isMms: msg.type === "MMS" ? 1 : 0
        };
        this.#db
            .insert(rcsMessagesTable)
            .values(row)
            .onConflictDoUpdate({ target: rcsMessagesTable.id, set: row })
            .run();

        // MERGE this message's attachments per (messageId, mediaId) — do NOT wholesale
        // delete+reinsert. RCS media downloads/decrypts ASYNCHRONOUSLY in the sidecar, so an early
        // frame can carry a mediaID with no decryptionKey and a later status/text-only frame can
        // re-send it keyless (or omit it entirely). The old delete-then-reinsert dropped the learned
        // key, so the media route (`/rcs/attachment/:id/download`) then 404'd and the picture never
        // loaded ("some load, some don't"). COALESCE instead: an incoming null/empty field never
        // overwrites a stored non-null one, and we don't delete attachments a later frame omits.
        for (const att of msg.attachments ?? []) {
            if (!att.mediaID) continue;
            const prior = this.#db
                .select()
                .from(rcsAttachmentsTable)
                .where(and(eq(rcsAttachmentsTable.messageId, msg.messageID), eq(rcsAttachmentsTable.mediaId, att.mediaID)))
                .get();
            const merged = {
                messageId: msg.messageID,
                mediaId: att.mediaID,
                mimeType: att.mimeType ? att.mimeType : (prior?.mimeType ?? null),
                fileName: att.fileName ? att.fileName : (prior?.fileName ?? null),
                sizeBytes: typeof att.sizeBytes === "number" ? att.sizeBytes : (prior?.sizeBytes ?? null),
                decryptionKey: att.decryptionKey ? att.decryptionKey : (prior?.decryptionKey ?? null)
            };
            this.#db
                .insert(rcsAttachmentsTable)
                .values(merged)
                .onConflictDoUpdate({
                    target: [rcsAttachmentsTable.messageId, rcsAttachmentsTable.mediaId],
                    set: merged
                })
                .run();
        }
        const changed = existing != null && (existing.status !== row.status || existing.text !== row.text);
        return { isNew: existing == null, changed };
    }

    getMessage(id: string): RcsSidecarMessage | undefined {
        const row = this.#db.select().from(rcsMessagesTable).where(eq(rcsMessagesTable.id, id)).get();
        if (!row) return undefined;
        return rowToMessage(row, this.getAttachments(id));
    }

    /**
     * Messages for a conversation, oldest→newest. When `limit` is given, the MOST RECENT
     * `limit` are returned (still oldest→newest within that window) — the shape Prompt 6
     * pages for `get-chat-messages`.
     */
    listMessages(convId: string, limit?: number): RcsSidecarMessage[] {
        const q = this.#db
            .select()
            .from(rcsMessagesTable)
            .where(eq(rcsMessagesTable.convId, convId))
            .orderBy(desc(rcsMessagesTable.tsMs));
        const rows = (typeof limit === "number" ? q.limit(limit).all() : q.all()).reverse();
        return rows.map(r => rowToMessage(r, this.getAttachments(r.id)));
    }

    countMessages(convId?: string): number {
        const rows = convId
            ? this.#db
                  .select({ id: rcsMessagesTable.id })
                  .from(rcsMessagesTable)
                  .where(eq(rcsMessagesTable.convId, convId))
                  .all()
            : this.#db.select({ id: rcsMessagesTable.id }).from(rcsMessagesTable).all();
        return rows.length;
    }

    // ---- attachments ----

    getAttachments(messageId: string): RcsSidecarAttachment[] {
        return this.#db
            .select()
            .from(rcsAttachmentsTable)
            .where(eq(rcsAttachmentsTable.messageId, messageId))
            .all()
            .map(rowToAttachment);
    }

    /** Look up one attachment by its mediaID (Prompt 6's `GET /media/:mediaID` route). */
    getAttachmentByMediaId(mediaId: string): StoredRcsAttachment | undefined {
        const row = this.#db
            .select()
            .from(rcsAttachmentsTable)
            .where(eq(rcsAttachmentsTable.mediaId, mediaId))
            .get();
        return row ? { messageId: row.messageId, ...rowToAttachment(row) } : undefined;
    }

    // ---- reactions (Prompt 9 reaction-diffing) ----

    /** The last-stored reaction snapshot for a message (the diff baseline). Empty when unseen. */
    getReactions(messageId: string): RcsSidecarReaction[] {
        return this.#db
            .select({ sender: rcsReactionsTable.sender, emoji: rcsReactionsTable.emoji })
            .from(rcsReactionsTable)
            .where(eq(rcsReactionsTable.messageId, messageId))
            .all()
            .map(r => ({ sender: r.sender, emoji: r.emoji }));
    }

    /**
     * Replace a message's stored reaction snapshot wholesale (delete-then-insert). Called AFTER the
     * listener has diffed the incoming snapshot against {@link getReactions}, so the next frame
     * diffs against this state. Synchronous like every other write, so no transaction is needed.
     */
    replaceReactions(messageId: string, reactions: readonly RcsSidecarReaction[]): void {
        this.#db.delete(rcsReactionsTable).where(eq(rcsReactionsTable.messageId, messageId)).run();
        for (const r of reactions) {
            if (!r.emoji) continue;
            this.#db
                .insert(rcsReactionsTable)
                .values({ messageId, sender: r.sender ?? "", emoji: r.emoji })
                .onConflictDoNothing()
                .run();
        }
    }

    // ---- cursor ----

    getCursor(convId: string): RcsCursorState | undefined {
        const row = this.#db.select().from(rcsCursorTable).where(eq(rcsCursorTable.convId, convId)).get();
        if (!row) return undefined;
        return { cursor: row.cursor ?? null, backfilledComplete: row.backfilledComplete === 1 };
    }

    setCursor(convId: string, cursor: string | null, backfilledComplete: boolean): void {
        const row = {
            convId,
            cursor: cursor ?? null,
            backfilledComplete: backfilledComplete ? 1 : 0
        };
        this.#db
            .insert(rcsCursorTable)
            .values(row)
            .onConflictDoUpdate({ target: rcsCursorTable.convId, set: row })
            .run();
    }

    // ---- forward currency: the ingest journal ----

    /** The uuid minted for THIS `rcs.db` file. A client whose stored value differs must reset. */
    generation(): string {
        const row = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'generation'").get() as
            | { v: string }
            | undefined;
        return row?.v ?? "";
    }

    /** Current journal head. A client that has seen this seq is fully caught up. */
    currentSeq(): number {
        const row = this.#sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'seq'").get() as { v: string } | undefined;
        return row ? Number(row.v) || 0 : 0;
    }

    /**
     * Record that we learned something about `msgId`, returning its new seq.
     *
     * MOVES an already-journalled message to the head rather than duplicating it: a status change
     * (sent → delivered → read) is new information a client still needs, and `seq` is UNIQUE so a
     * message can only occupy one slot. Callers gate this on the upsert actually reporting
     * `isNew || changed`, so a re-delivered duplicate — the common case, since socket and FCM both
     * carry the same message — does not churn the journal or drag old rows to the head.
     */
    bumpIngestSeq(msgId: string): number {
        return this.#sqlite.transaction(() => {
            const next = this.currentSeq() + 1;
            this.#sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('seq', ?)").run(String(next));
            this.#sqlite
                .prepare(
                    `INSERT INTO rcs_ingest_log (msg_id, seq) VALUES (?, ?)
                     ON CONFLICT(msg_id) DO UPDATE SET seq = excluded.seq`
                )
                .run(msgId, next);
            return next;
        })();
    }

    /**
     * Message ids learned after `seq`, oldest-first, at most `limit`. The ordering is by `seq`,
     * not by timestamp — the point of the journal is "the order this server learned things",
     * which is the only order a resumable cursor can rely on.
     */
    listIngestedSince(seq: number, limit = 500): { msgId: string; seq: number }[] {
        return this.#sqlite
            .prepare("SELECT msg_id AS msgId, seq FROM rcs_ingest_log WHERE seq > ? ORDER BY seq ASC LIMIT ?")
            .all(seq, limit) as { msgId: string; seq: number }[];
    }

    // ---- forward currency: per-conversation watermarks ----

    getSyncState(convId: string): RcsSyncState | undefined {
        const row = this.#db
            .select()
            .from(rcsSyncStateTable)
            .where(eq(rcsSyncStateTable.convId, convId))
            .get();
        return row ? { ...row, lastError: row.lastError ?? null } : undefined;
    }

    listSyncStates(): RcsSyncState[] {
        return this.#db
            .select()
            .from(rcsSyncStateTable)
            .all()
            .map(row => ({ ...row, lastError: row.lastError ?? null }));
    }

    /**
     * Raise a conversation's high-water mark. MONOTONIC BY CONSTRUCTION — it can only ever move
     * forward, and only for the same `phoneId`.
     *
     * A watermark that could go backwards would silently re-open a gap the sweep had already
     * closed; one that could be lowered by a stale page would re-sweep forever. So the guard lives
     * in the SQL (`WHERE excluded.hw_msg_id > hw_msg_id`) rather than in a caller that might
     * forget it.
     *
     * A DIFFERENT known `phoneId` means a different id space entirely — a re-pair. Rather than
     * compare incomparable ids, the row resets to the new phone's value.
     *
     * AN EMPTY `phoneId` MEANS "THE CALLER DOES NOT KNOW", NEVER "A DIFFERENT PHONE". This
     * distinction is load-bearing and getting it wrong cost a real bug: the live path calls this
     * with no phone id (it has none — only the reconciler polls `/status`), while the reconciler's
     * `recordProbe` stamps the real one on the same row. With a naive `stored <> incoming` test,
     * `'p1' <> ''` is true, so the RE-PAIR RESET branch fired on ordinary live traffic and set the
     * watermark unconditionally — in either direction. Measured: probe stamps `p1`, a live message
     * id 12 arrives, and a watermark of 1600 becomes 12. Both operands must be non-empty and
     * genuinely different before a reset is considered.
     */
    advanceWatermark(convId: string, msgId: string, tsMs: number, phoneId = ""): void {
        const numeric = numericMessageId(msgId);
        if (numeric <= 0) return; // non-numeric ids can't participate in an ordering
        this.#sqlite
            .prepare(
                `INSERT INTO rcs_sync_state (conv_id, phone_id, hw_msg_id, hw_ts_ms)
                 VALUES (@conv, @phone, @id, @ts)
                 ON CONFLICT(conv_id) DO UPDATE SET
                     hw_msg_id = CASE WHEN @phone <> '' AND rcs_sync_state.phone_id <> ''
                                       AND rcs_sync_state.phone_id <> @phone THEN @id
                                      WHEN @id > rcs_sync_state.hw_msg_id THEN @id
                                      ELSE rcs_sync_state.hw_msg_id END,
                     hw_ts_ms  = CASE WHEN @phone <> '' AND rcs_sync_state.phone_id <> ''
                                       AND rcs_sync_state.phone_id <> @phone THEN @ts
                                      WHEN @id > rcs_sync_state.hw_msg_id THEN @ts
                                      ELSE rcs_sync_state.hw_ts_ms END,
                     -- An unknown ('') caller must never ERASE a known phone id either, or the
                     -- next call would see '' stored and the reset branch could never fire again.
                     phone_id  = CASE WHEN @phone <> '' THEN @phone ELSE rcs_sync_state.phone_id END`
            )
            .run({ conv: convId, phone: phoneId, id: numeric, ts: tsMs });
    }

    /**
     * Record what DISCOVERY saw for a conversation — the phone's own `latestMessageID` and
     * timestamp. Deliberately does NOT touch `hw_msg_id`: this is what the phone claims, not
     * what we have. Conflating the two would mark us current with messages we never stored,
     * which is precisely the failure this design exists to make impossible.
     */
    recordProbe(convId: string, latestMessageId: string, convTsMs: number, phoneId = ""): void {
        this.#sqlite
            .prepare(
                `INSERT INTO rcs_sync_state (conv_id, phone_id, conv_latest_id, conv_ts_ms)
                 VALUES (@conv, @phone, @latest, @ts)
                 ON CONFLICT(conv_id) DO UPDATE SET
                     conv_latest_id = @latest,
                     conv_ts_ms     = @ts,
                     phone_id       = CASE WHEN rcs_sync_state.phone_id = '' THEN @phone
                                           ELSE rcs_sync_state.phone_id END`
            )
            .run({ conv: convId, phone: phoneId, latest: latestMessageId, ts: convTsMs });
    }

    /**
     * Commit the outcome of one conversation's sweep.
     *
     * THE WATERMARK MOVES ON `clean` AND NOTHING ELSE. A capped or errored sweep did not prove
     * it read a contiguous run back to the previous watermark, so advancing would claim coverage
     * the sweep never achieved — and because the watermark is the gap gate, that claim is
     * permanent and silent. On those outcomes the next sweep deliberately re-covers exactly the
     * same ground.
     *
     * `outcome` is never terminal. Even `cooldown` is just a long backoff — see `backoffMs`.
     */
    recordSweep(
        convId: string,
        result: {
            outcome: "clean" | "capped" | "error" | "cooldown";
            newMax?: number;
            newMaxTsMs?: number;
            deep?: boolean;
            now: number;
            nextAttemptAt?: number;
            attempts?: number;
            error?: string | null;
            /** Where a capped walk stopped, so the next sweep resumes. Null clears it. */
            gapCursor?: string | null;
        }
    ): void {
        const advance = result.outcome === "clean" && typeof result.newMax === "number" && result.newMax > 0;
        this.#sqlite
            .prepare(
                `INSERT INTO rcs_sync_state (conv_id, hw_msg_id, hw_ts_ms, swept_at, deep_swept_at, attempts, next_attempt_at, outcome, last_error, gap_cursor)
                 VALUES (@conv, @newMax, @newTs, @now, @deepAt, @attempts, @nextAt, @outcome, @error, @gapCursor)
                 ON CONFLICT(conv_id) DO UPDATE SET
                     hw_msg_id       = CASE WHEN @advance = 1 AND @newMax > rcs_sync_state.hw_msg_id
                                            THEN @newMax ELSE rcs_sync_state.hw_msg_id END,
                     -- hw_ts_ms MUST rise with hw_msg_id. It is the DEGRADED gate's only input
                     -- (used when the sidecar sends no latestMessageID); left frozen, that gate
                     -- stays permanently satisfied and the conversation re-sweeps every tick.
                     hw_ts_ms        = CASE WHEN @advance = 1 AND @newMax > rcs_sync_state.hw_msg_id
                                             AND @newTs > rcs_sync_state.hw_ts_ms
                                            THEN @newTs ELSE rcs_sync_state.hw_ts_ms END,
                     swept_at        = @now,
                     deep_swept_at   = CASE WHEN @deep = 1 THEN @now ELSE rcs_sync_state.deep_swept_at END,
                     attempts        = @attempts,
                     next_attempt_at = @nextAt,
                     outcome         = @outcome,
                     last_error      = @error,
                     gap_cursor      = @gapCursor`
            )
            .run({
                conv: convId,
                newMax: advance ? (result.newMax ?? 0) : 0,
                newTs: advance ? (result.newMaxTsMs ?? 0) : 0,
                advance: advance ? 1 : 0,
                gapCursor: result.gapCursor ?? null,
                now: result.now,
                deep: result.deep ? 1 : 0,
                deepAt: result.deep ? result.now : 0,
                attempts: result.attempts ?? 0,
                nextAt: result.nextAttemptAt ?? 0,
                outcome: result.outcome,
                error: result.error ?? null
            });
    }

    /**
     * A sweep's variant of {@link upsertMessage}: identical write path, but it can never move a
     * message BACKWARD.
     *
     * A sweep re-reads history, and the phone can hand back a staler view of a message than the
     * live stream already gave us — a page reporting `sent` for something we know is `read`.
     * Applied raw, the user would watch read receipts vanish during a recovery, and a message
     * whose text the page omits would be blanked. So two guards, and only two:
     *
     *   - status (and its raw twin, which must stay consistent with it) only ever advances, by
     *     {@link statusRank};
     *   - non-empty stored text is never replaced by empty incoming text.
     *
     * It then DELEGATES to `upsertMessage`, so the live hot path stays literally byte-identical
     * and the attachment COALESCE merge — which is what stops a keyless re-delivery erasing a
     * learned decryption key — is shared rather than duplicated.
     */
    upsertMessageFromSweep(msg: RcsSidecarMessage): { isNew: boolean; changed: boolean } {
        const existing = this.#db
            .select({
                status: rcsMessagesTable.status,
                statusRaw: rcsMessagesTable.statusRaw,
                text: rcsMessagesTable.text,
                tsMs: rcsMessagesTable.tsMs,
                sender: rcsMessagesTable.sender,
                senderIsMe: rcsMessagesTable.senderIsMe
            })
            .from(rcsMessagesTable)
            .where(eq(rcsMessagesTable.id, msg.messageID))
            .get();
        if (!existing) return this.upsertMessage(msg);

        const guarded: RcsSidecarMessage = { ...msg };
        if (statusRank(msg.status) < statusRank(existing.status)) {
            guarded.status = existing.status;
            // statusRaw must travel with status or the two disagree and the raw value — which is
            // what the app's tombstone/error handling reads — describes a state we rejected.
            guarded.statusRaw = existing.statusRaw ?? "";
        }
        if (!msg.text && existing.text) guarded.text = existing.text;
        // EVERY field a stale page can degrade, not just the two obvious ones. A sweep page is a
        // re-read of history, and a partial row (missing timestamp, blank sender) would otherwise
        // overwrite good data — a timestamp of 0 in particular re-sorts the message to 1970 and
        // silently moves it in the conversation, which reads as data loss to the user.
        if (!msg.timestampMs && existing.tsMs) guarded.timestampMs = existing.tsMs;
        if (!msg.sender && existing.sender) guarded.sender = existing.sender;
        // senderIsMe false is indistinguishable from "absent" on the wire, so only ever let it
        // move false -> true; a from-me message misattributed as incoming changes who a bubble
        // belongs to.
        if (!msg.senderIsMe && existing.senderIsMe === 1) guarded.senderIsMe = true;
        return this.upsertMessage(guarded);
    }

    /**
     * Reset every watermark to 0 — used when `/status` reports a different `phoneID` than the one
     * the watermarks were recorded under. A new pairing means a new message-id space, so keeping
     * the old numbers would suppress sweeps for conversations we have nothing for.
     */
    resetWatermarksForPhone(phoneId: string): void {
        this.#sqlite
            .prepare("UPDATE rcs_sync_state SET hw_msg_id = 0, hw_ts_ms = 0, phone_id = ?")
            .run(phoneId);
    }
}

/**
 * Google message ids are decimal strings in practice (prod: all 4,496 numeric, 17..16000), but
 * the wire type is a string and nothing guarantees it. Returns 0 for anything that is not a
 * clean non-negative integer so callers can skip it rather than coerce `NaN` into a comparison.
 */
export function numericMessageId(id: string): number {
    if (!/^\d+$/.test(id)) return 0;
    const n = Number(id);
    return Number.isSafeInteger(n) ? n : 0;
}

function rowToConversation(row: typeof rcsConversationsTable.$inferSelect): RcsSidecarConversation {
    let participants: string[] = [];
    try {
        const parsed = JSON.parse(row.participantsJson);
        if (Array.isArray(parsed)) participants = parsed.map(String);
    } catch {
        participants = [];
    }
    return {
        conversationID: row.id,
        type: row.type,
        name: row.name ?? "",
        participants,
        isGroup: row.isGroup === 1,
        lastMessageSnippet: row.snippet ?? "",
        lastMessageTimestampMs: row.lastTsMs,
        unread: row.unread === 1
    };
}

function rowToMessage(
    row: typeof rcsMessagesTable.$inferSelect,
    attachments: RcsSidecarAttachment[]
): RcsSidecarMessage {
    return {
        messageID: row.id,
        conversationID: row.convId,
        sender: row.sender,
        senderIsMe: row.senderIsMe === 1,
        text: row.text ?? "",
        timestampMs: row.tsMs,
        type: row.type,
        status: row.status,
        statusRaw: row.statusRaw ?? "",
        isOld: false,
        attachments
    };
}

function rowToAttachment(row: typeof rcsAttachmentsTable.$inferSelect): RcsSidecarAttachment {
    const out: RcsSidecarAttachment = {
        mediaID: row.mediaId,
        mimeType: row.mimeType ?? "",
        fileName: row.fileName ?? ""
    };
    if (row.sizeBytes != null) out.sizeBytes = row.sizeBytes;
    if (row.decryptionKey != null) out.decryptionKey = row.decryptionKey;
    return out;
}
