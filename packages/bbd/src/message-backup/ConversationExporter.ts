import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type DatabaseType from "better-sqlite3";
import { ChatReader } from "../data/imessage/ChatReader";
import { AttachmentReader } from "../data/imessage/AttachmentReader";
import { introspectSchema, type IMessageSchema } from "../data/imessage/schema";
import { serializeChat } from "../serialize/chatSerializer";
import { serializeMessage } from "../serialize/messageSerializer";
import type { BackupManifest } from "./manifest";

export interface ExportResult {
    exported: number;
    skipped: number;
}

const MESSAGE_PAGE = 500;

/**
 * Writes one human-readable JSON file per conversation into
 * `<backupRoot>/conversations/`, reusing the live API's readers and serializers so the
 * export matches the documented wire shape (dates in Unix ms, decoded message text,
 * attachment metadata whose `guid` locates the file under `attachments/`).
 *
 * Incrementality is skip-unchanged: each chat's `{maxMessageDate, messageCount}` is
 * recorded in the destination manifest, and a chat is re-exported (full rewrite of its
 * one file) only when either differs. Idempotent and self-healing — deleting a JSON on
 * the share just means it's rebuilt next time the chat changes or the manifest resets.
 */
export class ConversationExporter {
    readonly #db: DatabaseType.Database;
    readonly #schema: IMessageSchema;
    readonly #reader: ChatReader;
    readonly #attachments: AttachmentReader;

    constructor(db: DatabaseType.Database) {
        this.#db = db;
        this.#schema = introspectSchema(db);
        this.#reader = new ChatReader(db, this.#schema);
        this.#attachments = new AttachmentReader(db, this.#schema.attachment);
    }

    async exportChanged(
        backupRoot: string,
        manifest: BackupManifest,
        opts: { nowMs?: number } = {}
    ): Promise<ExportResult> {
        const destDir = path.join(backupRoot, "conversations");
        await fsp.mkdir(destDir, { recursive: true });

        const result: ExportResult = { exported: 0, skipped: 0 };
        for (const chatRow of this.#allChats()) {
            const guid = typeof chatRow["guid"] === "string" ? (chatRow["guid"] as string) : null;
            if (!guid) continue;

            const state = this.#chatState(guid);
            const known = manifest.chats[guid];
            if (known && known.maxMessageDate === state.maxMessageDate && known.messageCount === state.messageCount) {
                result.skipped++;
                continue;
            }

            await this.#exportChat(destDir, chatRow, guid, opts.nowMs ?? Date.now());
            manifest.chats[guid] = state;
            result.exported++;
        }
        return result;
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

    /** The chat's change fingerprint: message count + newest Apple-epoch message date. */
    #chatState(guid: string): { maxMessageDate: number; messageCount: number } {
        const dateExpr = this.#schema.message.has("date") ? "COALESCE(MAX(message.date), 0)" : "0";
        const row = this.#db
            .prepare(
                `SELECT COUNT(*) AS n, ${dateExpr} AS maxDate FROM message ` +
                    `JOIN chat_message_join cmj ON cmj.message_id = message.ROWID ` +
                    `JOIN chat ON chat.ROWID = cmj.chat_id WHERE chat.guid = @guid`
            )
            .get({ guid }) as { n: number; maxDate: number };
        return { maxMessageDate: Number(row.maxDate), messageCount: Number(row.n) };
    }

    async #exportChat(destDir: string, chatRow: Record<string, unknown>, guid: string, nowMs: number): Promise<void> {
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
            return serializeMessage(row, { attachments: attachmentsByGuid.get(mguid) ?? [] });
        });

        const doc = {
            exportedAt: nowMs,
            chat: serializeChat(chatRow, { participants }),
            messages
        };

        const target = path.join(destDir, chatFileName(chatRow, guid));
        const partial = `${target}.partial`;
        await fsp.writeFile(partial, JSON.stringify(doc, null, 2), "utf8");
        await fsp.rename(partial, target);
    }
}

/**
 * A readable, filesystem-safe file name: the display name or chat identifier with
 * anything outside [A-Za-z0-9._-] replaced by "_", plus a short guid hash so two
 * chats with the same name can never collide.
 */
export function chatFileName(chatRow: Record<string, unknown>, guid: string): string {
    const base =
        (typeof chatRow["display_name"] === "string" && (chatRow["display_name"] as string).trim()) ||
        (typeof chatRow["chat_identifier"] === "string" && (chatRow["chat_identifier"] as string)) ||
        "chat";
    // Leading dots would make hidden files (".._.._etc_passwd" from a hostile name).
    const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80) || "chat";
    const hash = createHash("sha1").update(guid).digest("hex").slice(0, 8);
    return `${safe}-${hash}.json`;
}
