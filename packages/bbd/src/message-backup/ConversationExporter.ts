import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type DatabaseType from "better-sqlite3";
import { withSafeErrorCode } from "../core/safeError";
import { ChatReader } from "../data/imessage/ChatReader";
import { AttachmentReader } from "../data/imessage/AttachmentReader";
import { hasRecoverableMessageIdentity, introspectSchema, type IMessageSchema } from "../data/imessage/schema";
import { serializeChat } from "../serialize/chatSerializer";
import { serializeMessage } from "../serialize/messageSerializer";
import {
    ensureRealDirectory,
    handleReader,
    hashExactly,
    isMissing,
    openForRead,
    withFile,
    writeComplete,
    writeFileAtomically,
    WriteOutcomeUnknownError,
    type FileHandle
} from "./destinationFs";
import type { BackupManifest, ChatExportState } from "./manifest";

export interface ExportResult {
    exported: number;
    skipped: number;
}

const MESSAGE_PAGE = 500;
const EXPORT_SAVE_ERROR = "Conversation export could not be safely saved.";
const EXPORT_OUTCOME_UNKNOWN_ERROR = "Conversation export save outcome could not be confirmed.";
const INVALID_CHAT_STATE_ROW_ERROR = "Conversation export chat state is invalid.";
const CONVERSATIONS_DIRECTORY_ERROR = "Conversation destination is not a real directory.";
const CONVERSATION_FILE_ERROR = "Conversation file is not a regular file.";
const VISIBLE_MESSAGE_ROW_IDS_DIGEST_DOMAIN = Buffer.from("gator-visible-message-rowids-v1\0", "utf8");

function admitChatStateRow(value: unknown): { maxMessageDate: number; messageCount: number } {
    try {
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
            throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
        }
        const row = value as { maxDate: unknown; n: unknown };
        const maxMessageDate = row.maxDate;
        const messageCount = row.n;
        if (
            typeof maxMessageDate !== "number" ||
            !Number.isFinite(maxMessageDate) ||
            typeof messageCount !== "number" ||
            !Number.isSafeInteger(messageCount) ||
            messageCount < 0
        ) {
            throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
        }
        return { maxMessageDate, messageCount };
    } catch {
        throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
    }
}

/**
 * Writes one human-readable JSON file per conversation into
 * `<backupRoot>/conversations/`, reusing the live API's readers and serializers so the
 * export matches the documented wire shape (dates in Unix ms, decoded message text,
 * attachment metadata whose `guid` locates the file under `attachments/`).
 *
 * Incrementality is skip-unchanged: each chat's newest date, count, and (where Apple's schema
 * exposes Recently Deleted) digest of visible message ROWIDs are recorded in the destination
 * manifest. Digest the actual exported content in the same SQLite snapshot as the payload.
 * A matching digest skips a rewrite only when the destination still has its exact saved bytes.
 */
export class ConversationExporter {
    readonly #db: DatabaseType.Database;
    readonly #schema: IMessageSchema;
    readonly #reader: ChatReader;
    readonly #attachments: AttachmentReader;
    readonly #hasRecoverableMessageJoin: boolean;

    constructor(db: DatabaseType.Database) {
        this.#db = db;
        this.#schema = introspectSchema(db);
        this.#reader = new ChatReader(db, this.#schema);
        this.#attachments = new AttachmentReader(db, this.#schema.attachment);
        this.#hasRecoverableMessageJoin = hasRecoverableMessageIdentity(db);
    }

    async exportChanged(
        backupRoot: string,
        manifest: BackupManifest,
        opts: { nowMs?: number } = {}
    ): Promise<ExportResult> {
        // Chat states are applied to the manifest only once every conversation is saved, so a
        // failed export advances none of them.
        const pendingStates = new Map<string, ChatExportState>();
        let exported = 0;
        let skipped = 0;
        try {
            const conversations = await conversationsPath(backupRoot);
            for (const chatRow of this.#allChats()) {
                const guid = typeof chatRow["guid"] === "string" ? (chatRow["guid"] as string) : null;
                if (!guid) continue;

                const prepared = this.#prepareChatExport(guid, opts.nowMs ?? Date.now());
                if (!prepared) continue; // Chat disappeared since enumeration; no fabricated empty archive.
                const known = pendingStates.has(guid)
                    ? pendingStates.get(guid)
                    : Object.hasOwn(manifest.chats, guid)
                      ? manifest.chats[guid]
                      : undefined;
                if (
                    known &&
                    known.contentSha256 === prepared.state.contentSha256 &&
                    typeof known.payloadSha256 === "string" &&
                    typeof known.payloadBytes === "number" &&
                    (await hasVerifiedConversationFile(
                        path.join(conversations, prepared.fileName),
                        known.payloadSha256,
                        known.payloadBytes
                    ))
                ) {
                    skipped++;
                    continue;
                }

                await writeFileAtomically(conversations, prepared.fileName, stage =>
                    writeComplete(stage, prepared.payload)
                );
                pendingStates.set(guid, prepared.state);
                exported++;
            }
            for (const [guid, state] of pendingStates) {
                Object.defineProperty(manifest.chats, guid, {
                    configurable: true,
                    enumerable: true,
                    writable: true,
                    value: state
                });
            }
        } catch (error) {
            throw publicExportError(error);
        }
        return { exported, skipped };
    }

    #allChats(): Record<string, unknown>[] {
        const all: Record<string, unknown>[] = [];
        for (let offset = 0; ; offset += 1000) {
            const page = this.#reader.getChats({ limit: 1000, offset });
            all.push(...page);
            if (page.length < 1000) break;
        }
        return all;
    }

    /** The chat's change fingerprint, including exact visible membership when the schema exposes it. */
    #chatState(guid: string): ChatExportState {
        const dateExpr = this.#schema.message.has("date") ? "COALESCE(MAX(message.date), 0)" : "0";
        const visibleMessage = this.#hasRecoverableMessageJoin
            ? " AND NOT EXISTS (" +
              "SELECT 1 FROM chat_recoverable_message_join crmj WHERE crmj.message_id = message.ROWID" +
              ")"
            : "";
        const row = this.#db
            .prepare(
                `SELECT COUNT(*) AS n, ${dateExpr} AS maxDate FROM message ` +
                    `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
                    `JOIN chat ON chat.ROWID = cmj.chat_id WHERE chat.guid = @guid${visibleMessage}`
            )
            .get({ guid });
        const state: ChatExportState = admitChatStateRow(row);
        if (this.#hasRecoverableMessageJoin) {
            state.visibleMessageRowIdsSha256 = this.#visibleMessageRowIdsSha256(guid);
        }
        return state;
    }

    #visibleMessageRowIdsSha256(guid: string): string {
        const digest = createHash("sha256").update(VISIBLE_MESSAGE_ROW_IDS_DIGEST_DOMAIN);
        const rows = this.#db
            .prepare(
                `SELECT message.ROWID AS rowId FROM message ` +
                    `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
                    `JOIN chat ON chat.ROWID = cmj.chat_id WHERE chat.guid = @guid ` +
                    `AND NOT EXISTS (` +
                    `SELECT 1 FROM chat_recoverable_message_join crmj WHERE crmj.message_id = message.ROWID` +
                    `) ORDER BY message.ROWID`
            )
            .safeIntegers()
            .iterate({ guid });
        for (const raw of rows) {
            if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
                throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
            }
            const rowId = (raw as { rowId: unknown }).rowId;
            if (typeof rowId !== "bigint") {
                throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
            }
            const encoded = Buffer.allocUnsafe(8);
            encoded.writeBigInt64BE(rowId);
            digest.update(encoded);
        }
        return digest.digest("hex");
    }

    /** Pair the visible-message fingerprint and exported message reads in one short SQLite snapshot. */
    #prepareChatExport(
        guid: string,
        nowMs: number
    ): { state: ChatExportState; payload: Buffer; fileName: string } | null {
        const read = this.#db.transaction(() => {
            // Enumeration can precede an awaited file operation. Refresh mutable chat fields
            // inside the same read transaction as participants, messages and attachments.
            const chatRow = this.#reader.getChatByGuid(guid);
            if (!chatRow) return null;
            const state = this.#chatState(guid);
            const rowId = Number(chatRow["ROWID"]);
            const participants = this.#reader.getParticipants([rowId]).get(rowId) ?? [];

            // Page newest-first (the reader's order), then reverse to chronological.
            const rawMessages: Record<string, unknown>[] = [];
            for (let offset = 0; ; offset += MESSAGE_PAGE) {
                const page = this.#reader.getChatMessages({ chatGuid: guid, limit: MESSAGE_PAGE, offset });
                rawMessages.push(...page);
                if (page.length < MESSAGE_PAGE) break;
            }
            rawMessages.reverse();

            const attachmentsByGuid = this.#attachments.getMessageAttachmentsBatch(
                rawMessages.map(m => m["guid"]).filter((g): g is string => typeof g === "string")
            );
            const messages = rawMessages.map(row => {
                const mguid = typeof row["guid"] === "string" ? (row["guid"] as string) : "";
                // The backup copies stored attachment files, so describe them as stored (a voice
                // message stays CAF rather than the .m4a the download route serves).
                return serializeMessage(row, {
                    attachments: attachmentsByGuid.get(mguid) ?? [],
                    storedAttachmentTypes: true
                });
            });

            const content = {
                chat: serializeChat(chatRow, { participants }),
                messages
            };
            const payload = Buffer.from(JSON.stringify({ exportedAt: nowMs, ...content }, null, 2), "utf8");
            state.contentSha256 = createHash("sha256")
                .update("gator-conversation-content-v1\0")
                .update(JSON.stringify(content))
                .digest("hex");
            state.payloadSha256 = createHash("sha256").update(payload).digest("hex");
            state.payloadBytes = payload.length;
            return { state, payload, fileName: chatFileName(chatRow, guid) };
        });
        return read();
    }
}

/**
 * The real path of `<backupRoot>/conversations`, both created when missing. The configured root may
 * pass through links or aliases such as /var -> /private/var; conversations/ itself must be a real
 * folder, so a link planted there cannot send the export elsewhere.
 */
async function conversationsPath(backupRoot: string): Promise<string> {
    await fsp.mkdir(backupRoot, { recursive: true });
    const conversations = path.join(await fsp.realpath(backupRoot), "conversations");
    await ensureRealDirectory(conversations, CONVERSATIONS_DIRECTORY_ERROR);
    return conversations;
}

/**
 * True when the saved conversation file still has exactly the recorded size and digest. A missing
 * file is false (it is exported again); anything other than a regular file fails the run.
 */
async function hasVerifiedConversationFile(
    targetPath: string,
    expectedDigest: string,
    expectedBytes: number
): Promise<boolean> {
    let handle: FileHandle;
    try {
        handle = await openForRead(targetPath);
    } catch (error) {
        if (isMissing(error)) return false;
        throw error;
    }
    return withFile(handle, async file => {
        const stats = await file.stat({ bigint: true });
        if (!stats.isFile()) throw new Error(CONVERSATION_FILE_ERROR);
        if (stats.size !== BigInt(expectedBytes)) return false;
        return (await hashExactly(handleReader(file), expectedBytes)) === expectedDigest;
    });
}

function publicExportError(error: unknown): Error {
    return error instanceof WriteOutcomeUnknownError
        ? withSafeErrorCode(new Error(EXPORT_OUTCOME_UNKNOWN_ERROR), error)
        : withSafeErrorCode(new Error(EXPORT_SAVE_ERROR), error);
}

/**
 * A readable, filesystem-safe file name: the display name or chat identifier with
 * anything outside [A-Za-z0-9._-] replaced by "_", plus a short guid hash to make
 * collisions between chats with the same name unlikely.
 */
export function chatFileName(chatRow: Record<string, unknown>, guid: string): string {
    const base =
        (typeof chatRow["display_name"] === "string" && (chatRow["display_name"] as string).trim()) ||
        (typeof chatRow["chat_identifier"] === "string" && (chatRow["chat_identifier"] as string)) ||
        "chat";
    // Leading dots would make hidden files (".._.._etc_passwd" from a hostile name).
    const safe =
        base
            .replace(/[^A-Za-z0-9._-]/g, "_")
            .replace(/^\.+/, "")
            .slice(0, 80) || "chat";
    const hash = createHash("sha1").update(guid).digest("hex").slice(0, 8);
    return `${safe}-${hash}.json`;
}
