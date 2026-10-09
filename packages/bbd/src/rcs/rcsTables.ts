import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

/**
 * The RCS cache schema (a dedicated `rcs.db` beside `config.db`), in Drizzle.
 *
 * This is a growing, mutable message CACHE — deliberately kept OUT of `config.db`, which
 * holds the server password + secret residual and is chmod-0600 / VACUUM-compacted /
 * backup-excluded for that reason. RCS message text + attachment metadata is neither
 * config nor secret and would bloat that lifecycle, so it lives in its own file. The phone
 * is the real datastore; this cache keeps history queryable while the phone naps and is
 * what Prompt 6 serves through the frozen v1 read endpoints.
 */

/** One Google Messages conversation (SMS or RCS — no type filtering). */
export const rcsConversationsTable = sqliteTable("rcs_conversations", {
    id: text("id").primaryKey(),
    /** "SMS" | "RCS" | "UNKNOWN". */
    type: text("type").notNull(),
    name: text("name"),
    /** JSON array of the other participants (display names / formatted numbers). */
    participantsJson: text("participants_json").notNull(),
    isGroup: integer("is_group").notNull(),
    snippet: text("snippet"),
    lastTsMs: integer("last_ts_ms").notNull(),
    unread: integer("unread").notNull(),
    /** Server-controlled first-cache time; phone timestamps are not trusted for retention. */
    cachedAtMs: integer("cached_at_ms").notNull().default(0)
});

/**
 * One message. Upserted by `id`: a message can arrive multiple times as its status advances
 * (sending → sent → delivered → read), so an upsert updates status/text/dates in place.
 */
export const rcsMessagesTable = sqliteTable("rcs_messages", {
    id: text("id").primaryKey(),
    convId: text("conv_id").notNull(),
    sender: text("sender").notNull(),
    senderIsMe: integer("sender_is_me").notNull(),
    text: text("text"),
    tsMs: integer("ts_ms").notNull(),
    /** "SMS" | "MMS" | "RCS". */
    type: text("type").notNull(),
    /** Collapsed status: sending|sent|delivered|read|failed|received. */
    status: text("status").notNull(),
    /** Raw libgm status name (diagnostics; the v1 contract has no error field). */
    statusRaw: text("status_raw"),
    isMms: integer("is_mms").notNull(),
    /** Versioned server correlation for an outbound physical attempt; never exposed as message content. */
    outboundCorrelation: text("outbound_correlation"),
    /** Paired-phone identity that owns outboundCorrelation's message-id namespace. */
    outboundCorrelationPhoneId: text("outbound_correlation_phone_id"),
    /** Server-controlled first-cache time; duplicate/sweep delivery never extends retention. */
    cachedAtMs: integer("cached_at_ms").notNull().default(0)
});

/** One media part. Keyed on (messageId, mediaID) — a message can carry several. */
export const rcsAttachmentsTable = sqliteTable(
    "rcs_attachments",
    {
        messageId: text("message_id").notNull(),
        mediaId: text("media_id").notNull(),
        mimeType: text("mime_type"),
        fileName: text("file_name"),
        sizeBytes: integer("size_bytes"),
        /** std-base64; needed to download+decrypt the bytes (Prompt 6). */
        decryptionKey: text("decryption_key")
    },
    t => ({ pk: primaryKey({ columns: [t.messageId, t.mediaId] }) })
);

/**
 * The last-seen reaction snapshot per message (Prompt 9). The sidecar carries reactions as a
 * FULL current-state list on each message frame — not add/remove deltas — so the listener diffs
 * the incoming snapshot against this stored one to synthesize add/remove reaction events. Keyed
 * on (messageId, sender, emoji): one row per active reaction; a removed reaction's row is deleted.
 */
export const rcsReactionsTable = sqliteTable(
    "rcs_reactions",
    {
        messageId: text("message_id").notNull(),
        sender: text("sender").notNull(),
        emoji: text("emoji").notNull()
    },
    t => ({ pk: primaryKey({ columns: [t.messageId, t.sender, t.emoji] }) })
);

/** Per-conversation backfill bookkeeping: the paging cursor + whether the bound was reached. */
export const rcsCursorTable = sqliteTable("rcs_cursor", {
    convId: text("conv_id").primaryKey(),
    /** Opaque sidecar paging cursor (null once fully backfilled or never paged). */
    cursor: text("cursor"),
    backfilledComplete: integer("backfilled_complete").notNull()
});

/**
 * FORWARD currency — "how current are we with the phone, per conversation?"
 *
 * Deliberately a SEPARATE table from {@link rcsCursorTable}, which answers the opposite
 * question ("how far BACK have we walked?"). Conflating the two is the original bug: a
 * `backfilled_complete` flag correctly describing the past ("we reached the oldest message the
 * phone holds") was used to skip the conversation forever, turning a statement about history
 * into a permanent decision about the future. The forward sweep reads only this table and never
 * `rcs_cursor`; the backward backfill writes only `rcs_cursor` and never this one.
 *
 * The watermark is the numeric Google messageID, NOT the timestamp. Measured on prod's 4,496
 * rows: id order agrees with time order on 499/499 adjacent pairs among the 500 newest, but on
 * only 912 of 4,495 pairs globally — 831 rows carry ids > 15000 with 1970 timestamps, two have
 * ts_ms = 0, and ids 15996/15997 share a second. Id is safe for live arrivals; the timestamp is
 * kept for diagnostics and as the degraded fallback when the sidecar sends no `latestMessageID`.
 */
export const rcsSyncStateTable = sqliteTable("rcs_sync_state", {
    convId: text("conv_id").primaryKey(),
    /** Scopes the watermark to one pairing — a re-pair means a different id space entirely. */
    phoneId: text("phone_id").notNull().default(""),
    /**
     * Numeric messageID high-water: a sweep has PROVEN we hold every message up to this id. Only a
     * clean sweep raises it; a live message stored above it is not proof of the ids beneath.
     */
    hwMsgId: integer("hw_msg_id").notNull().default(0),
    /** Diagnostics + degraded fallback only. Never the primary gap test — see above. */
    hwTsMs: integer("hw_ts_ms").notNull().default(0),
    /** `Conversation.latestMessageID` as last reported by discovery. */
    convLatestId: text("conv_latest_id").notNull().default(""),
    /** `Conversation.lastMessageTimestamp` as last reported by discovery. */
    convTsMs: integer("conv_ts_ms").notNull().default(0),
    sweptAt: integer("swept_at").notNull().default(0),
    /** Last watermark-IGNORING re-walk from page 1. The only thing that finds interior holes. */
    deepSweptAt: integer("deep_swept_at").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    /** Backoff only — NEVER a terminal state. Nothing here may mean "give up forever". */
    nextAttemptAt: integer("next_attempt_at").notNull().default(0),
    /** ''|clean|capped|error|cooldown */
    outcome: text("outcome").notNull().default(""),
    lastError: text("last_error"),
    /**
     * Where a CAPPED walk stopped, so the next sweep RESUMES instead of restarting at the head.
     *
     * Without it, `capped` is a fixpoint: the watermark deliberately does not advance on a capped
     * outcome, so every input to the gate is identical next tick and the same full-cost 6-page
     * walk is re-issued every 60s forever — measured at 18 page fetches/minute at the
     * 3-conversations-per-tick ceiling, inserting nothing after the first pass. Worse, a
     * permanently-capped conversation never leaves the never-swept ordering class, so it holds a
     * sweep slot indefinitely and STARVES every other conversation. That is the same
     * permanent-skip failure as setCursor(convId, null, true), reached through queue starvation.
     */
    gapCursor: text("gap_cursor")
});

/**
 * The app-facing journal — "what has this server learned, and in what order?"
 *
 * A monotonic per-message sequence so a client can ask "everything since N" instead of relying
 * on having been connected at the right instant. `seq` is UNIQUE, so a message appears exactly
 * once; re-journalling a changed message MOVES it to the head rather than duplicating it.
 */
export const rcsIngestLogTable = sqliteTable("rcs_ingest_log", {
    msgId: text("msg_id").primaryKey(),
    seq: integer("seq").notNull()
});

/**
 * Tiny key/value sidecar for the journal counter (`seq`), the per-file `generation` uuid, and
 * the one-shot `seeded` marker.
 *
 * `generation` exists so a deleted or restored `rcs.db` cannot silently suppress everything: a
 * new file mints a new uuid, and a client whose stored generation no longer matches knows to
 * reset its cursor rather than trusting a sequence number from a different history.
 */
export const rcsMetaTable = sqliteTable("rcs_meta", {
    k: text("k").primaryKey(),
    v: text("v").notNull()
});
