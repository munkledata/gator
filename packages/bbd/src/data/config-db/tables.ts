import { sqliteTable, text, integer, primaryKey } from "drizzle-orm/sqlite-core";

/**
 * The writable config database (config.db) schema, in Drizzle.
 *
 * This replaces the legacy TypeORM `ServerRepository`. It is a *separate* connection
 * from the read-only Apple chat.db. Drizzle gives typed, code-first migrations for
 * the one DB the server actually owns and mutates.
 */

/** Whole-config blob (a single row, key="config", value=JSON). */
export const configTable = sqliteTable("config", {
    key: text("key").primaryKey(),
    value: text("value").notNull()
});

/**
 * Registered client devices. The `provider` discriminator + JSON `registration`
 * model the pluggable push contract: UnifiedPush stores `{ endpoint }`, FCM stores
 * `{ token }`, Web Push stores `{ subscription }`. The legacy table only held FCM
 * tokens.
 */
export const devicesTable = sqliteTable("devices", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    provider: text("provider", { enum: ["unifiedpush", "fcm", "webpush"] }).notNull(),
    /** Provider-specific registration, JSON-encoded. */
    registration: text("registration").notNull(),
    createdAt: integer("created_at").notNull(),
    lastActiveAt: integer("last_active_at")
});

/** Registered webhooks (URL + event filter + optional signing secret). */
/**
 * Client backup blobs (theme + settings) the server persists verbatim for cross-device sync.
 * Keyed by (kind, name); `data` is opaque client JSON — never the server's own config.
 */
export const backupsTable = sqliteTable(
    "backups",
    {
        kind: text("kind", { enum: ["theme", "settings"] }).notNull(),
        name: text("name").notNull(),
        data: text("data").notNull(),
        createdAt: integer("created_at").notNull(),
        updatedAt: integer("updated_at").notNull()
    },
    t => ({ pk: primaryKey({ columns: [t.kind, t.name] }) })
);

export const webhooksTable = sqliteTable("webhooks", {
    id: text("id").primaryKey(),
    url: text("url").notNull(),
    /** JSON array of event types, or ["*"]. */
    events: text("events").notNull(),
    secret: text("secret"),
    createdAt: integer("created_at").notNull()
});

/**
 * Message-backup run history (message-backup/): one row per backup attempt so the
 * dashboard can show outcomes and the scheduler can compute the next due time from
 * persisted timestamps. Pruned to the newest ~50 rows on insert. NOT related to the
 * `backups` table above (client theme/settings blobs).
 */
export const messageBackupRunsTable = sqliteTable("message_backup_runs", {
    id: text("id").primaryKey(),
    trigger: text("trigger", { enum: ["manual", "scheduled"] }).notNull(),
    // `running` rows found at startup were orphaned by a crash → marked failed ("interrupted").
    status: text("status", { enum: ["running", "success", "failed"] }).notNull(),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    error: text("error"),
    chatsExported: integer("chats_exported"),
    attachmentsCopied: integer("attachments_copied"),
    bytesCopied: integer("bytes_copied"),
    snapshotName: text("snapshot_name")
});

/** Scheduled (future-dated) messages — must survive restarts, hence persisted here. */
export const scheduledMessagesTable = sqliteTable("scheduled_messages", {
    id: text("id").primaryKey(),
    chatGuid: text("chat_guid").notNull(),
    text: text("text").notNull(),
    scheduledFor: integer("scheduled_for").notNull(),
    // `sending` is the in-flight claim used to prevent overlapping-tick double-sends (audit F11).
    status: text("status", { enum: ["pending", "sending", "sent", "failed"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    error: text("error"),
    // Recurrence (JSON: { type, interval, intervalType }) + carried send fidelity. Added after the
    // base table shipped, so DrizzleScheduledMessageStore ALTERs them in idempotently on open.
    schedule: text("schedule"),
    subject: text("subject"),
    method: text("method"),
    effectId: text("effect_id"),
    selectedMessageGuid: text("selected_message_guid"),
    partIndex: integer("part_index"),
    sentAt: integer("sent_at"),
    // Optional attachment (#557): the file name (also exposed on the wire) and its base64 bytes
    // (kept server-side, fetched only at send time). Added after the base table shipped → ALTERed in.
    attachmentName: text("attachment_name"),
    attachmentData: text("attachment_data")
});
