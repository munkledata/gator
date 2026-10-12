import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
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
    assertHandleMatchesPath,
    assertOwnedPath,
    assertSingleLinkFile,
    assertTargetUnchanged,
    identityAfterWrite,
    identityForCleanup,
    identityOf,
    isMissing,
    noFollowFlags,
    removeIfOwned,
    replaceableTargetIdentity,
    sameIdentity,
    writeComplete,
    type FileCheckErrors,
    type FileHandle,
    type PathIdentity
} from "./destinationFs";
import type { BackupManifest, ChatExportState } from "./manifest";

export interface ExportResult {
    exported: number;
    skipped: number;
}

const MESSAGE_PAGE = 500;
const CONVERSATION_FILE_MODE = 0o600;
const EXPORT_SAVE_ERROR = "Conversation export could not be safely saved.";
const EXPORT_OUTCOME_UNKNOWN_ERROR = "Conversation export save outcome could not be confirmed.";
const INVALID_CHAT_STATE_ROW_ERROR = "Conversation export chat state is invalid.";
const VISIBLE_MESSAGE_ROW_IDS_DIGEST_DOMAIN = Buffer.from("gator-visible-message-rowids-v1\0", "utf8");

/** The conversation files' wording for the shared checks in destinationFs.ts. */
const CONVERSATION_FILE_ERRORS: FileCheckErrors = {
    notSingleLinkFile: "Conversation file is not a regular single-link file.",
    handleAndPathDiffer: "Conversation stage changed identity.",
    ownedFileChanged: "Conversation file changed identity.",
    targetChanged: "Conversation final changed identity.",
    writeMadeNoProgress: "Conversation write did not make valid progress."
};

interface PinnedDirectory {
    requestedPath: string;
    canonicalPath: string;
    identity: PathIdentity;
    handle: FileHandle;
}

interface ConversationDestination {
    root: PinnedDirectory;
    conversations: PinnedDirectory;
}

class ConversationExportOutcomeUnknownError extends Error {}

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
        let destination: ConversationDestination | undefined;
        const pendingStates = new Map<string, ChatExportState>();
        let exported = 0;
        let skipped = 0;
        let primaryError: unknown;
        try {
            destination = await openConversationDestination(backupRoot);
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
                const targetPath = path.join(destination.conversations.canonicalPath, prepared.fileName);
                if (
                    known &&
                    known.contentSha256 === prepared.state.contentSha256 &&
                    typeof known.payloadSha256 === "string" &&
                    typeof known.payloadBytes === "number" &&
                    (await hasVerifiedConversationFile(
                        destination,
                        targetPath,
                        known.payloadSha256,
                        known.payloadBytes
                    ))
                ) {
                    skipped++;
                    continue;
                }

                await commitConversationFile(destination, targetPath, prepared.payload);
                pendingStates.set(guid, prepared.state);
                exported++;
            }
        } catch (error) {
            primaryError = error;
        }

        if (destination) {
            try {
                await closeConversationDestination(destination);
            } catch (error) {
                primaryError ??= error;
            }
        }
        if (primaryError !== undefined) throw publicExportError(primaryError);
        try {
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
                return serializeMessage(row, { attachments: attachmentsByGuid.get(mguid) ?? [] });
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

async function openConversationDestination(backupRoot: string): Promise<ConversationDestination> {
    const requestedRoot = path.resolve(backupRoot);
    await fsp.mkdir(requestedRoot, { recursive: true });
    const root = await openPinnedDirectory(requestedRoot, true);
    let conversations: PinnedDirectory | undefined;
    try {
        await assertPinnedDirectory(root);
        const conversationsPath = path.join(root.canonicalPath, "conversations");
        let createdConversations = false;
        try {
            await fsp.mkdir(conversationsPath);
            createdConversations = true;
        } catch (error) {
            if (!isAlreadyExists(error)) throw error;
        }
        await assertPinnedDirectory(root);
        conversations = await openPinnedDirectory(conversationsPath, false);
        if (path.dirname(conversations.canonicalPath) !== root.canonicalPath) {
            throw new Error("Conversation destination is outside the backup root.");
        }
        const destination = { root, conversations };
        await assertConversationDestination(destination);
        if (createdConversations) {
            await root.handle.sync();
            await assertConversationDestination(destination);
        }
        return destination;
    } catch (error) {
        if (conversations) await conversations.handle.close().catch(() => undefined);
        await root.handle.close().catch(() => undefined);
        throw error;
    }
}

async function closeConversationDestination(destination: ConversationDestination): Promise<void> {
    let closeError: unknown;
    try {
        await destination.conversations.handle.close();
    } catch (error) {
        closeError ??= error;
    }
    try {
        await destination.root.handle.close();
    } catch (error) {
        closeError ??= error;
    }
    if (closeError !== undefined) throw closeError;
}

async function openPinnedDirectory(requestedPath: string, allowRequestedAlias: boolean): Promise<PinnedDirectory> {
    const canonicalPath = await fsp.realpath(requestedPath);
    if (!allowRequestedAlias) {
        const requestedStats = await fsp.lstat(requestedPath, { bigint: true });
        if (
            !requestedStats.isDirectory() ||
            requestedStats.isSymbolicLink() ||
            canonicalPath !== path.resolve(requestedPath)
        ) {
            throw new Error("Conversation destination directory is not a real direct child.");
        }
    }
    const handle = await fsp.open(
        canonicalPath,
        noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
    );
    try {
        const [descriptorStats, pathStats, currentCanonicalPath] = await Promise.all([
            handle.stat({ bigint: true }),
            fsp.lstat(canonicalPath, { bigint: true }),
            fsp.realpath(requestedPath)
        ]);
        assertDirectory(descriptorStats);
        assertDirectory(pathStats);
        const identity = identityOf(descriptorStats);
        if (currentCanonicalPath !== canonicalPath || !sameIdentity(identity, identityOf(pathStats))) {
            throw new Error("Conversation destination directory changed identity.");
        }
        return { requestedPath, canonicalPath, identity, handle };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

async function assertPinnedDirectory(directory: PinnedDirectory): Promise<void> {
    const [descriptorStats, pathStats, currentCanonicalPath] = await Promise.all([
        directory.handle.stat({ bigint: true }),
        fsp.lstat(directory.canonicalPath, { bigint: true }),
        fsp.realpath(directory.requestedPath)
    ]);
    assertDirectory(descriptorStats);
    assertDirectory(pathStats);
    if (
        currentCanonicalPath !== directory.canonicalPath ||
        !sameIdentity(directory.identity, identityOf(descriptorStats)) ||
        !sameIdentity(directory.identity, identityOf(pathStats))
    ) {
        throw new Error("Conversation destination directory changed identity.");
    }
}

async function assertConversationDestination(destination: ConversationDestination): Promise<void> {
    await assertPinnedDirectory(destination.root);
    await assertPinnedDirectory(destination.conversations);
    if (path.dirname(destination.conversations.canonicalPath) !== destination.root.canonicalPath) {
        throw new Error("Conversation destination left the backup root.");
    }
    await assertPinnedDirectory(destination.root);
}

async function hasVerifiedConversationFile(
    destination: ConversationDestination,
    targetPath: string,
    expectedDigest: string,
    expectedBytes: number
): Promise<boolean> {
    await assertConversationDestination(destination);

    let handle: FileHandle;
    try {
        handle = await fsp.open(targetPath, noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
    } catch (error) {
        if (isMissing(error)) {
            await assertConversationDestination(destination);
            return false;
        }
        throw error;
    }

    let expectedIdentity: PathIdentity | undefined;
    let expectedSize: bigint | undefined;
    let contentMatches = false;
    let primaryError: unknown;
    try {
        const openedStats = await handle.stat({ bigint: true });
        assertSingleLinkFile(openedStats, CONVERSATION_FILE_ERRORS);
        expectedIdentity = identityOf(openedStats);
        expectedSize = openedStats.size;
        await assertHandleMatchesPath(targetPath, handle, expectedIdentity, expectedSize, CONVERSATION_FILE_ERRORS);
        if (expectedSize === BigInt(expectedBytes)) {
            // Bound the read by the known payload size and use the held no-follow descriptor.
            const digest = createHash("sha256");
            const chunk = Buffer.allocUnsafe(64 * 1024);
            let offset = 0;
            while (offset < expectedBytes) {
                const { bytesRead } = await handle.read(
                    chunk,
                    0,
                    Math.min(chunk.length, expectedBytes - offset),
                    offset
                );
                if (bytesRead === 0) break;
                digest.update(chunk.subarray(0, bytesRead));
                offset += bytesRead;
            }
            contentMatches = offset === expectedBytes && digest.digest("hex") === expectedDigest;
        }
        await assertConversationDestination(destination);
        await assertHandleMatchesPath(targetPath, handle, expectedIdentity, expectedSize, CONVERSATION_FILE_ERRORS);
    } catch (error) {
        primaryError = error;
    }

    try {
        await handle.close();
    } catch (error) {
        primaryError ??= error;
    }
    if (primaryError !== undefined) throw primaryError;
    if (!expectedIdentity || expectedSize === undefined) {
        throw new Error("Conversation export identity was not established.");
    }

    await assertOwnedPath(targetPath, expectedIdentity, expectedSize, CONVERSATION_FILE_ERRORS);
    await assertConversationDestination(destination);
    return contentMatches;
}

async function commitConversationFile(
    destination: ConversationDestination,
    targetPath: string,
    payload: Buffer
): Promise<void> {
    let temporaryHandle: FileHandle | undefined;
    let temporaryPath = "";
    let temporaryIdentity: PathIdentity | undefined;
    let renamed = false;
    let primaryError: unknown;
    let closeError: unknown;

    try {
        await assertConversationDestination(destination);
        const existingIdentity = await replaceableTargetIdentity(targetPath, CONVERSATION_FILE_ERRORS);
        temporaryPath = path.join(
            destination.conversations.canonicalPath,
            `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.partial`
        );
        temporaryHandle = await fsp.open(
            temporaryPath,
            noFollowFlags(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NONBLOCK),
            CONVERSATION_FILE_MODE
        );
        const openedStats = await temporaryHandle.stat({ bigint: true });
        assertSingleLinkFile(openedStats, CONVERSATION_FILE_ERRORS);
        if (openedStats.size !== 0n) throw new Error("Conversation stage was not empty.");
        temporaryIdentity = identityOf(openedStats);
        await assertHandleMatchesPath(temporaryPath, temporaryHandle, temporaryIdentity, 0n, CONVERSATION_FILE_ERRORS);

        await writeComplete(temporaryHandle, payload, CONVERSATION_FILE_ERRORS);
        temporaryIdentity = await identityAfterWrite(temporaryHandle);
        await assertHandleMatchesPath(
            temporaryPath,
            temporaryHandle,
            temporaryIdentity,
            BigInt(payload.byteLength),
            CONVERSATION_FILE_ERRORS
        );
        await assertConversationDestination(destination);
        await temporaryHandle.sync();
        await assertHandleMatchesPath(
            temporaryPath,
            temporaryHandle,
            temporaryIdentity,
            BigInt(payload.byteLength),
            CONVERSATION_FILE_ERRORS
        );
        await assertConversationDestination(destination);

        const completedHandle = temporaryHandle;
        temporaryHandle = undefined;
        await completedHandle.close();

        await assertConversationDestination(destination);
        await assertOwnedPath(temporaryPath, temporaryIdentity, BigInt(payload.byteLength), CONVERSATION_FILE_ERRORS);
        await assertTargetUnchanged(targetPath, existingIdentity, CONVERSATION_FILE_ERRORS);
        try {
            await fsp.rename(temporaryPath, targetPath);
        } catch {
            throw new ConversationExportOutcomeUnknownError();
        }
        renamed = true;

        try {
            await assertOwnedPath(targetPath, temporaryIdentity, BigInt(payload.byteLength), CONVERSATION_FILE_ERRORS);
            await assertConversationDestination(destination);
            await destination.conversations.handle.sync();
            await assertOwnedPath(targetPath, temporaryIdentity, BigInt(payload.byteLength), CONVERSATION_FILE_ERRORS);
            await assertConversationDestination(destination);
        } catch {
            throw new ConversationExportOutcomeUnknownError();
        }
    } catch (error) {
        primaryError = error;
    }

    if (temporaryHandle) {
        const ownedHandle = temporaryHandle;
        // The local now owns the sole close; invalidate the outer cleanup slot first.
        // eslint-disable-next-line no-useless-assignment
        temporaryHandle = undefined;
        if (temporaryIdentity) temporaryIdentity = await identityForCleanup(ownedHandle, temporaryIdentity);
        try {
            await ownedHandle.close();
        } catch (error) {
            closeError ??= error;
        }
    }
    if (!renamed && temporaryIdentity) {
        try {
            await removeIfOwned(temporaryPath, temporaryIdentity);
        } catch (error) {
            closeError ??= error;
        }
    }
    if (primaryError !== undefined) throw primaryError;
    if (closeError !== undefined) {
        if (renamed) throw new ConversationExportOutcomeUnknownError();
        throw closeError;
    }
}

function assertDirectory(stats: fs.BigIntStats): void {
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("Conversation destination is not a real directory.");
    }
}

function isAlreadyExists(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "EEXIST";
}

function publicExportError(error: unknown): Error {
    return error instanceof ConversationExportOutcomeUnknownError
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
