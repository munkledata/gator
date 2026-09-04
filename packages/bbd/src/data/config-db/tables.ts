import { sqliteTable, text, integer, primaryKey, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * The writable config database (config.db) schema, in Drizzle.
 *
 * This replaces the legacy TypeORM `ServerRepository`. It is a *separate* connection
 * from the read-only Apple chat.db. These declarations give stores typed queries;
 * ApplicationDatabase owns the connection and the ordered migration ledger.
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
    lastActiveAt: integer("last_active_at"),
    /** AES-GCM envelope around the device's random FCM key; the data key remains in Keychain. */
    pushEncryptionKeyEnvelope: text("push_encryption_key_envelope")
});

/**
 * Locally approved device credentials. `verifier` is a SHA-256 digest of a random 256-bit bearer;
 * the usable bearer is returned once and is never persisted by the daemon.
 */
export const deviceCredentialsTable = sqliteTable(
    "device_credentials",
    {
        id: text("id").primaryKey(),
        deviceId: text("device_id").notNull(),
        name: text("name").notNull(),
        verifier: text("verifier").notNull(),
        scopes: text("scopes").notNull(),
        createdAt: integer("created_at").notNull(),
        lastUsedAt: integer("last_used_at"),
        revokedAt: integer("revoked_at")
    },
    table => ({
        verifierUnique: uniqueIndex("device_credentials_verifier_unique").on(table.verifier),
        deviceUnique: uniqueIndex("device_credentials_device_unique").on(table.deviceId)
    })
);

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
        updatedAt: integer("updated_at").notNull(),
        /** Opaque 128-bit token used for conditional overwrite/delete fencing. */
        revision: text("revision").notNull()
    },
    t => ({ pk: primaryKey({ columns: [t.kind, t.name] }) })
);

export const webhooksTable = sqliteTable("webhooks", {
    id: text("id").primaryKey(),
    url: text("url").notNull(),
    /** JSON array of event types, or ["*"]. */
    events: text("events").notNull(),
    /** Legacy plaintext source retained only until the asynchronous vault migration commits. */
    secret: text("secret"),
    createdAt: integer("created_at").notNull(),
    /** AES-GCM envelope; the data key remains in the macOS Keychain. */
    secretEnvelope: text("secret_envelope"),
    /** Approximate settlement time of the latest matched attempt, throttled to one write/minute. */
    lastUsedAt: integer("last_used_at")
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
    // base table shipped, so the versioned ApplicationDatabase migration adds them atomically.
    schedule: text("schedule"),
    subject: text("subject"),
    method: text("method"),
    effectId: text("effect_id"),
    selectedMessageGuid: text("selected_message_guid"),
    partIndex: integer("part_index"),
    sentAt: integer("sent_at"),
    // Optional attachment (#557): the file name (also exposed on the wire) and its base64 bytes
    // (kept server-side, fetched only at send time). The application migration adds both columns.
    attachmentName: text("attachment_name"),
    attachmentData: text("attachment_data")
});
