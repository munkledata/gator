import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, and, desc, isNull } from "drizzle-orm";
import {
    rcsConversationsTable,
    rcsMessagesTable,
    rcsAttachmentsTable,
    rcsReactionsTable,
    rcsCursorTable
} from "./rcsTables";
import type {
    RcsSidecarAttachment,
    RcsSidecarConversation,
    RcsSidecarMessage,
    RcsSidecarReaction
} from "./rcsTypes";

/** A stored attachment plus the message it belongs to (Prompt 6's media route needs the pair). */
export interface StoredRcsAttachment extends RcsSidecarAttachment {
    messageId: string;
}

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
             );`
        );
        this.#db = drizzle(sqlite);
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
