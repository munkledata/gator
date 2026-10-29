import type DatabaseType from "better-sqlite3";
import { appleDateToUnixMs, isPendingScheduled } from "./appleConstants";
import { attributedBodyText } from "./attributedBody";
import { parseMessageSummaryMetadata } from "./messageSummaryInfo";
import { hasMessageAttachmentIdentity, hasRecoverableMessageIdentity, type ColumnSet } from "./schema";
import {
    APPLE_SCREENING_MESSAGE_COLUMNS,
    appleScreeningEnabled,
    WANTED_MESSAGE_COLUMNS,
    type AppleScreeningGate
} from "./MessageReader";
import { WANTED_HANDLE_COLUMNS } from "./HandleReader";

/** Chat columns we'd like; projected to what the macOS version actually has. */
export const WANTED_CHAT_COLUMNS: readonly string[] = [
    "ROWID",
    "guid",
    "chat_identifier",
    "service_name",
    "display_name",
    "style",
    "is_archived",
    "group_id",
    "room_name",
    "last_addressed_handle",
    // Apple/Cocoa-nanosecond timestamp of the newest message the user has read on the Mac.
    // Older macOS may lack it — ColumnSet.project drops it there, so the SELECT never references
    // a missing column and serializeChat omits the wire key entirely for those rows.
    "last_read_message_timestamp",
    // NSKeyedArchiver/bplist BLOB; carries the synced transcript-background (macOS 26)
    // under `backgroundChannelGUID` — serializeChat extracts just that GUID from it.
    "properties"
];

/**
 * Apple's Messages screening column on `chat` (1 = Messages moved the chat out of its main list).
 * Kept out of {@link WANTED_CHAT_COLUMNS}: added only while `exposeAppleScreening` is on, so
 * serializeChat (which emits `isFiltered` only when the row carries the key) stays byte-identical
 * while it is off.
 */
export const APPLE_SCREENING_CHAT_COLUMNS: readonly string[] = ["is_filtered"];

export interface GetChatsParams {
    limit?: number;
    offset?: number;
}

export interface GetChatMessagesParams {
    chatGuid: string;
    limit?: number;
    offset?: number;
}

export type ImessageAccountDetection =
    { status: "detected"; address: string } | { status: "not_detected" } | { status: "unavailable" };

/** Apple permits editing a sent iMessage for fifteen minutes from its original send time. */
export const IMESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000;
/** Conservative admission window for the narrower remote-unsend command. */
export const IMESSAGE_UNSEND_WINDOW_MS = 2 * 60 * 1000;

/**
 * Read-only chat/message queries over chat.db, the read counterpart used by the
 * migrated `get-chats` / `get-chat-messages` operations. Like {@link MessageReader}:
 * raw prepared SQL, columns projected to what exists, all user input bound as
 * parameters (the `chatGuid` is `@chatGuid`, never interpolated).
 */
export class ChatReader {
    readonly #db: DatabaseType.Database;
    readonly #chat: ColumnSet;
    readonly #message: ColumnSet;
    readonly #handle: ColumnSet | undefined;
    readonly #chatCols: string[];
    readonly #messageCols: string[];
    readonly #handleCols: string[];
    readonly #hasRecoverableMessageJoin: boolean;
    readonly #hasMessageAttachmentJoin: boolean;
    readonly #chatScreeningCols: string[];
    readonly #messageScreeningCols: string[];
    readonly #exposeAppleScreening: AppleScreeningGate | undefined;

    constructor(
        db: DatabaseType.Database,
        schema: { chat: ColumnSet; message: ColumnSet; handle?: ColumnSet },
        options: { exposeAppleScreening?: AppleScreeningGate } = {}
    ) {
        this.#db = db;
        this.#chat = schema.chat;
        this.#message = schema.message;
        this.#handle = schema.handle;
        this.#chatCols = this.#chat.project(WANTED_CHAT_COLUMNS);
        this.#messageCols = this.#message.project(WANTED_MESSAGE_COLUMNS);
        this.#handleCols = this.#handle ? this.#handle.project(WANTED_HANDLE_COLUMNS) : [];
        this.#hasRecoverableMessageJoin = hasRecoverableMessageIdentity(db);
        this.#hasMessageAttachmentJoin = hasMessageAttachmentIdentity(db);
        this.#chatScreeningCols = this.#chat.project(APPLE_SCREENING_CHAT_COLUMNS);
        this.#messageScreeningCols = this.#message.project(APPLE_SCREENING_MESSAGE_COLUMNS);
        this.#exposeAppleScreening = options.exposeAppleScreening;
    }

    /** The chat SELECT list, plus the screening column while `exposeAppleScreening` is on. */
    #chatSelect(): string {
        const columns = appleScreeningEnabled(this.#exposeAppleScreening)
            ? [...this.#chatCols, ...this.#chatScreeningCols]
            : this.#chatCols;
        return columns.map(c => `chat.${c}`).join(", ");
    }

    /** The message SELECT list, plus the screening column while `exposeAppleScreening` is on. */
    #messageSelect(): string {
        const columns = appleScreeningEnabled(this.#exposeAppleScreening)
            ? [...this.#messageCols, ...this.#messageScreeningCols]
            : this.#messageCols;
        return columns.map(c => `message.${c}`).join(", ");
    }

    #visibleMessagePredicate(alias: "message" | "m2"): string {
        return this.#hasRecoverableMessageJoin
            ? `NOT EXISTS (SELECT 1 FROM chat_recoverable_message_join crmj WHERE crmj.message_id = ${alias}.ROWID)`
            : "1 = 1";
    }

    /** Read the Mac's current iMessage account identity without changing persisted config. */
    detectImessageAccount(): ImessageAccountDetection {
        try {
            const row = this.#db
                .prepare(
                    "SELECT account_login FROM chat WHERE account_login LIKE 'E:%@%' AND account_login != 'E:' ORDER BY ROWID DESC LIMIT 1"
                )
                .get() as { account_login?: string } | undefined;
            const v = row?.account_login;
            if (!v) return { status: "not_detected" };
            return { status: "detected", address: v.startsWith("E:") ? v.slice(2) : v };
        } catch {
            return { status: "unavailable" };
        }
    }

    getChats(params: GetChatsParams = {}): Record<string, unknown>[] {
        // No chat columns => the chat table isn't present (degraded/empty DB) — return [].
        if (this.#chatCols.length === 0) return [];
        const cols = this.#chatSelect();
        const sql = `SELECT ${cols} FROM chat ORDER BY chat.ROWID DESC LIMIT @limit OFFSET @offset`;
        return this.#db.prepare(sql).all({ limit: params.limit ?? 1000, offset: params.offset ?? 0 }) as Record<
            string,
            unknown
        >[];
    }

    /**
     * Read a single chat by GUID (includes its ROWID for participant hydration). Backs the
     * `get-chat` read op and the group-management action ops' read-back-the-updated-chat.
     * Returns undefined when the guid isn't found (or the chat table is absent/degraded).
     * The guid is bound as `@guid` (never interpolated).
     */
    getChatByGuid(guid: string): Record<string, unknown> | undefined {
        if (this.#chatCols.length === 0) return undefined;
        const cols = this.#chatSelect();
        const sql = `SELECT ${cols} FROM chat WHERE chat.guid = @guid LIMIT 1`;
        return this.#db.prepare(sql).get({ guid }) as Record<string, unknown> | undefined;
    }

    /** Prove that one exact, visible message GUID belongs to one exact chat GUID. */
    hasMessageInChat(chatGuid: string, messageGuid: string): boolean {
        if (!this.#chat.has("guid") || !this.#message.has("guid")) return false;
        const sql =
            `SELECT 1 FROM message ` +
            `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
            `JOIN chat ON chat.ROWID = cmj.chat_id ` +
            `WHERE chat.guid = @chatGuid AND message.guid = @messageGuid ` +
            `AND ${this.#visibleMessagePredicate("message")} LIMIT 1`;
        return this.#db.prepare(sql).get({ chatGuid, messageGuid }) !== undefined;
    }

    /**
     * Prove the server-side half of the narrow edit target before dispatch. The native helper
     * repeats this check at mutation time because chat.db can change after this read.
     */
    isMessageEligibleForEdit(
        chatGuid: string,
        messageGuid: string,
        nowUnixMs: number,
        chatKind: "direct" | "group" = "direct"
    ): boolean {
        const requiredChatColumns = ["guid", "service_name", "style"] as const;
        const requiredMessageColumns = [
            "ROWID",
            "guid",
            "text",
            "date",
            "date_retracted",
            "is_from_me",
            "is_sent",
            "is_audio_message",
            "item_type",
            "associated_message_type",
            "balloon_bundle_id",
            "part_count"
        ] as const;
        if (
            !Number.isFinite(nowUnixMs) ||
            !requiredChatColumns.every(column => this.#chat.has(column)) ||
            !requiredMessageColumns.every(column => this.#message.has(column)) ||
            !this.#hasMessageAttachmentJoin
        ) {
            return false;
        }

        const optionalColumns = [
            "subject",
            "attributedBody",
            "message_summary_info",
            "schedule_type",
            "schedule_state"
        ].filter(column => this.#message.has(column));
        const columns = [...requiredMessageColumns, ...optionalColumns]
            .map(column => `message.${column}`)
            .join(", ");
        const sql =
            `SELECT ${columns} FROM message ` +
            `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
            `JOIN chat ON chat.ROWID = cmj.chat_id ` +
            `WHERE chat.guid = @chatGuid AND chat.service_name = 'iMessage' ` +
            // FP-006 group edit/unsend prove a group (43); the reviewed path stays one-to-one (45).
            `AND typeof(chat.style) = 'integer' AND chat.style = ${chatKind === "group" ? 43 : 45} ` +
            `AND message.guid = @messageGuid AND ${this.#visibleMessagePredicate("message")} ` +
            `AND NOT EXISTS (` +
            `SELECT 1 FROM message_attachment_join maj WHERE maj.message_id = message.ROWID` +
            `) LIMIT 2`;
        const rows = this.#db.prepare(sql).all({ chatGuid, messageGuid }) as Record<string, unknown>[];
        if (rows.length !== 1) return false;

        const row = rows[0]!;
        const createdAt = appleDateToUnixMs(typeof row["date"] === "number" ? row["date"] : null);
        if (
            createdAt === null ||
            createdAt > nowUnixMs ||
            nowUnixMs - createdAt > IMESSAGE_EDIT_WINDOW_MS ||
            row["is_from_me"] !== 1 ||
            row["is_sent"] !== 1 ||
            (row["date_retracted"] !== null && row["date_retracted"] !== 0) ||
            row["is_audio_message"] !== 0 ||
            row["item_type"] !== 0 ||
            (row["associated_message_type"] !== null && row["associated_message_type"] !== 0) ||
            (row["balloon_bundle_id"] !== null && row["balloon_bundle_id"] !== "") ||
            (row["subject"] !== undefined && row["subject"] !== null && row["subject"] !== "") ||
            row["part_count"] !== 1 ||
            isPendingScheduled(row)
        ) {
            return false;
        }

        const rawText = typeof row["text"] === "string" && row["text"].length > 0 ? row["text"] : null;
        let currentText = rawText;
        if (currentText === null && row["attributedBody"] !== undefined) {
            try {
                currentText = attributedBodyText(row["attributedBody"]);
            } catch {
                return false;
            }
        }
        if (currentText === null || currentText.length === 0) return false;

        const rawSummary = row["message_summary_info"];
        if (rawSummary !== undefined && rawSummary !== null) {
            let summary;
            try {
                summary = parseMessageSummaryMetadata(rawSummary);
            } catch {
                return false;
            }
            if (
                summary === null ||
                (summary.hasRetractedPartField &&
                    (!summary.retractedPartIndexesComplete || summary.retractedPartIndexes.length > 0)) ||
                (summary.hasOriginalPartField &&
                    (!summary.originalPartIndexesComplete ||
                        summary.originalPartIndexes === null ||
                        summary.originalPartIndexes.length !== 1 ||
                        summary.originalPartIndexes[0] !== 0)) ||
                (summary.hasEditedPartField &&
                    (!summary.editedPartsComplete ||
                        Object.keys(summary.messageSummaryInfo?.editedParts ?? {}).some(key => key !== "0")))
            ) {
                return false;
            }
        }
        return true;
    }

    /** Prove the stricter, short-lived part-zero target admitted for remote unsend. */
    isMessageEligibleForUnsend(
        chatGuid: string,
        messageGuid: string,
        nowUnixMs: number,
        chatKind: "direct" | "group" = "direct"
    ): boolean {
        const requiredChatColumns = ["guid", "service_name", "style"] as const;
        const requiredMessageColumns = [
            "ROWID",
            "guid",
            "text",
            "attributedBody",
            "subject",
            "date",
            "date_retracted",
            "message_summary_info",
            "is_from_me",
            "is_sent",
            "error",
            "is_audio_message",
            "item_type",
            "associated_message_guid",
            "associated_message_type",
            "balloon_bundle_id",
            "expressive_send_style_id",
            "thread_originator_guid",
            "thread_originator_part",
            "part_count",
            "schedule_type",
            "schedule_state"
        ] as const;
        if (
            !Number.isFinite(nowUnixMs) ||
            !requiredChatColumns.every(column => this.#chat.has(column)) ||
            !requiredMessageColumns.every(column => this.#message.has(column)) ||
            !this.#hasMessageAttachmentJoin
        ) {
            return false;
        }

        const columns = requiredMessageColumns.map(column => `message.${column}`).join(", ");
        const sql =
            `SELECT ${columns} FROM message ` +
            `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
            `JOIN chat ON chat.ROWID = cmj.chat_id ` +
            `WHERE chat.guid = @chatGuid AND chat.service_name = 'iMessage' ` +
            // FP-006 group edit/unsend prove a group (43); the reviewed path stays one-to-one (45).
            `AND typeof(chat.style) = 'integer' AND chat.style = ${chatKind === "group" ? 43 : 45} ` +
            `AND message.guid = @messageGuid AND ${this.#visibleMessagePredicate("message")} ` +
            `AND NOT EXISTS (` +
            `SELECT 1 FROM message_attachment_join maj WHERE maj.message_id = message.ROWID` +
            `) LIMIT 2`;
        const rows = this.#db.prepare(sql).all({ chatGuid, messageGuid }) as Record<string, unknown>[];
        if (rows.length !== 1) return false;

        const row = rows[0]!;
        const createdAt = appleDateToUnixMs(typeof row["date"] === "number" ? row["date"] : null);
        const empty = (value: unknown): boolean => value === null || value === "";
        const zero = (value: unknown): boolean => value === null || value === 0;
        if (
            createdAt === null ||
            createdAt > nowUnixMs ||
            nowUnixMs - createdAt > IMESSAGE_UNSEND_WINDOW_MS ||
            row["is_from_me"] !== 1 ||
            row["is_sent"] !== 1 ||
            !zero(row["error"]) ||
            !zero(row["date_retracted"]) ||
            row["is_audio_message"] !== 0 ||
            row["item_type"] !== 0 ||
            !zero(row["associated_message_type"]) ||
            !empty(row["associated_message_guid"]) ||
            !empty(row["balloon_bundle_id"]) ||
            !empty(row["subject"]) ||
            !empty(row["expressive_send_style_id"]) ||
            !empty(row["thread_originator_guid"]) ||
            // macOS also populates reply_to_guid on ordinary non-threaded sends. It cannot
            // prove a quoted reply; require both actual thread-originator fields to be empty.
            !empty(row["thread_originator_part"]) ||
            row["part_count"] !== 1 ||
            !zero(row["schedule_type"]) ||
            !zero(row["schedule_state"])
        ) {
            return false;
        }

        const rawText = typeof row["text"] === "string" && row["text"].length > 0 ? row["text"] : null;
        let currentText = rawText;
        if (currentText === null) {
            try {
                currentText = attributedBodyText(row["attributedBody"]);
            } catch {
                return false;
            }
        }
        if (currentText === null || currentText.length === 0) return false;

        const rawSummary = row["message_summary_info"];
        if (rawSummary !== null) {
            let summary;
            try {
                summary = parseMessageSummaryMetadata(rawSummary);
            } catch {
                return false;
            }
            if (
                summary === null ||
                (summary.hasRetractedPartField &&
                    (!summary.retractedPartIndexesComplete || summary.retractedPartIndexes.length > 0)) ||
                (summary.hasOriginalPartField &&
                    (!summary.originalPartIndexesComplete ||
                        summary.originalPartIndexes === null ||
                        summary.originalPartIndexes.length !== 1 ||
                        summary.originalPartIndexes[0] !== 0)) ||
                (summary.hasEditedPartField &&
                    (!summary.editedPartsComplete ||
                        Object.keys(summary.messageSummaryInfo?.editedParts ?? {}).length > 0))
            ) {
                return false;
            }
        }
        return true;
    }

    /**
     * The raw `properties` BLOB for a chat guid (or null). Backs the chat-background route,
     * which extracts `backgroundChannelGUID` from it. The guid is bound as `@guid`.
     */
    getPropertiesBlob(guid: string): Buffer | null {
        if (!this.#chat.has("properties")) return null;
        const row = this.#db.prepare("SELECT properties FROM chat WHERE guid = @guid LIMIT 1").get({ guid }) as
            { properties?: unknown } | undefined;
        const p = row?.properties;
        return Buffer.isBuffer(p) ? p : null;
    }

    getChatMessages(params: GetChatMessagesParams): Record<string, unknown>[] {
        if (this.#messageCols.length === 0) return [];
        const cols = this.#messageSelect();
        const sql =
            `SELECT ${cols} FROM message ` +
            `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
            `JOIN chat ON chat.ROWID = cmj.chat_id ` +
            `WHERE chat.guid = @chatGuid AND ${this.#visibleMessagePredicate("message")} ` +
            `ORDER BY message.date DESC, message.ROWID DESC LIMIT @limit OFFSET @offset`;
        return this.#db
            .prepare(sql)
            .all({ chatGuid: params.chatGuid, limit: params.limit ?? 25, offset: params.offset ?? 0 }) as Record<
            string,
            unknown
        >[];
    }

    /**
     * Batched participant lookup for the `with: ["participants"]` chat-query hydration.
     * One query joins chat_handle_join (chat_id) → handle (ROWID) for all given chats,
     * avoiding the N+1 that a per-chat query would incur. The injected `chat_id`
     * (carried from the chat ROWID) keys the result; handle rows are returned raw for
     * {@link serializeHandle}. The chat_id is selected (not in WANTED_HANDLE_COLUMNS,
     * so it can't clash) purely to group the rows back onto their chat.
     */
    getParticipants(chatRowIds: number[]): Map<number, Record<string, unknown>[]> {
        const out = new Map<number, Record<string, unknown>[]>();
        if (chatRowIds.length === 0 || this.#handleCols.length === 0) return out;
        const placeholders = chatRowIds.map(() => "?").join(",");
        const cols = this.#handleCols.map(c => `handle.${c}`).join(", ");
        const sql =
            `SELECT chj.chat_id AS chat_id, ${cols} FROM handle ` +
            `JOIN chat_handle_join chj ON chj.handle_id = handle.ROWID ` +
            `WHERE chj.chat_id IN (${placeholders}) ORDER BY handle.ROWID ASC`;
        const rows = this.#db.prepare(sql).all(...chatRowIds) as Record<string, unknown>[];
        for (const row of rows) {
            const chatId = Number(row["chat_id"]);
            delete row["chat_id"]; // keep the handle row clean for serializeHandle
            const list = out.get(chatId);
            if (list) list.push(row);
            else out.set(chatId, [row]);
        }
        return out;
    }

    /**
     * Batched newest-message lookup for the `with: ["lastMessage"]` hydration. For each
     * chat we want exactly the most recent message (max `date`). A correlated subquery
     * selects the per-chat max-date message_id, so the join yields one row per chat in a
     * single query (no N+1). The injected `chat_id` keys the result; the message row is
     * returned raw for {@link serializeMessage}.
     */
    getLastMessages(chatRowIds: number[]): Map<number, Record<string, unknown>> {
        const out = new Map<number, Record<string, unknown>>();
        if (chatRowIds.length === 0 || this.#messageCols.length === 0) return out;
        const placeholders = chatRowIds.map(() => "?").join(",");
        const cols = this.#messageSelect();
        // Per-chat max date is computed ONCE via a grouped CTE, then joined back — NOT a
        // correlated subquery. The previous `message.date = (SELECT MAX(date) … WHERE
        // cmj2.chat_id = cmj.chat_id)` re-evaluated the whole-chat max for EVERY candidate row,
        // i.e. O(N²) per chat. On a large store (a 21k-message chat) that pegged the
        // single-threaded daemon at 100% CPU and ran for 90s+, timing the request out and
        // wedging every other caller — the `with: ["lastMessage"]` inbox hydration the app sends
        // on every chat list refresh. The CTE is one grouped index scan + an indexed join
        // (≈1000× faster: 90s → 0.08s on a 60k-message DB). Result is identical: the newest
        // message per chat, date ties broken by ROWID DESC + the first-wins dedup below.
        const sql =
            `WITH mx AS (` +
            `SELECT cmj2.chat_id AS cid, MAX(m2.date) AS d FROM message m2 ` +
            `JOIN chat_message_join cmj2 ON cmj2.message_id = m2.ROWID ` +
            `WHERE cmj2.chat_id IN (${placeholders}) AND ${this.#visibleMessagePredicate("m2")} ` +
            `GROUP BY cmj2.chat_id` +
            `) ` +
            `SELECT cmj.chat_id AS chat_id, ${cols} FROM message ` +
            `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
            `JOIN mx ON mx.cid = cmj.chat_id AND message.date = mx.d ` +
            `WHERE ${this.#visibleMessagePredicate("message")} ` +
            `ORDER BY message.ROWID DESC`;
        const rows = this.#db.prepare(sql).all(...chatRowIds) as Record<string, unknown>[];
        for (const row of rows) {
            const chatId = Number(row["chat_id"]);
            delete row["chat_id"]; // keep the message row clean for serializeMessage
            // Ties on date (rare): the ROWID-DESC order means the first row seen is the
            // newest by ROWID; keep it and ignore later duplicates for the same chat.
            if (!out.has(chatId)) out.set(chatId, row);
        }
        return out;
    }

    /**
     * Batched chat-per-message lookup for the `with: ["chats"]` incremental-sync
     * hydration. One query joins chat_message_join (message_id) → chat for all given
     * message ROWIDs, avoiding the N+1 a per-message query would incur. The selected
     * `cmj.message_id AS __mrowid` (a helper key that can't clash with chat columns)
     * groups the rows back onto their message; it's deleted before grouping so each raw
     * chat row stays clean for {@link serializeChat}. Keyed by message ROWID (the page
     * carries each message's ROWID). Version-safe: empty input or a degraded DB (no chat
     * columns) returns an empty Map. A message can belong to multiple chats, so the value
     * is a list (the app routes on `chats[0].guid`).
     */
    getChatsForMessages(messageRowIds: number[]): Map<number, Record<string, unknown>[]> {
        const out = new Map<number, Record<string, unknown>[]>();
        if (messageRowIds.length === 0 || this.#chatCols.length === 0) return out;
        const placeholders = messageRowIds.map(() => "?").join(",");
        const cols = this.#chatSelect();
        const sql =
            `SELECT cmj.message_id AS __mrowid, ${cols} FROM chat ` +
            `JOIN chat_message_join cmj ON cmj.chat_id = chat.ROWID ` +
            `WHERE cmj.message_id IN (${placeholders}) ORDER BY chat.ROWID ASC`;
        const rows = this.#db.prepare(sql).all(...messageRowIds) as Record<string, unknown>[];
        for (const row of rows) {
            const mRowId = Number(row["__mrowid"]);
            delete row["__mrowid"]; // keep the chat row clean for serializeChat
            const list = out.get(mRowId);
            if (list) list.push(row);
            else out.set(mRowId, [row]);
        }
        return out;
    }
}
