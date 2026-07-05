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
    unread: integer("unread").notNull()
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
    isMms: integer("is_mms").notNull()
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
