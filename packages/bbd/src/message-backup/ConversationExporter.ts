import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { types as utilTypes } from "node:util";
import type DatabaseType from "better-sqlite3";
import { withSafeErrorCode } from "../core/safeError";
import { ChatReader } from "../data/imessage/ChatReader";
import { AttachmentReader } from "../data/imessage/AttachmentReader";
import { hasRecoverableMessageIdentity, introspectSchema, type IMessageSchema } from "../data/imessage/schema";
import { serializeChat } from "../serialize/chatSerializer";
import { serializeMessage } from "../serialize/messageSerializer";
import type { BackupManifest, ChatExportState } from "./manifest";

export interface ExportResult {
    exported: number;
    skipped: number;
}

const MESSAGE_PAGE = 500;
const CONVERSATION_FILE_MODE = 0o600;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const EXPORT_SAVE_ERROR = "Conversation export could not be safely saved.";
const EXPORT_OUTCOME_UNKNOWN_ERROR = "Conversation export save outcome could not be confirmed.";
const INVALID_CHAT_STATE_ROW_ERROR = "Conversation export chat state is invalid.";
const VISIBLE_MESSAGE_ROW_IDS_DIGEST_DOMAIN = Buffer.from("gator-visible-message-rowids-v1\0", "utf8");

type FileHandle = Awaited<ReturnType<typeof fsp.open>>;

interface PathIdentity {
    dev: string;
    ino: string;
}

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
        if (value === null || typeof value !== "object" || utilTypes.isProxy(value) || Array.isArray(value)) {
            throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
        }
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
            throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
        }

        const keys = Reflect.ownKeys(value);
        if (keys.length !== 2 || !keys.includes("maxDate") || !keys.includes("n")) {
            throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
        }
        const maxDateDescriptor = Object.getOwnPropertyDescriptor(value, "maxDate");
        const countDescriptor = Object.getOwnPropertyDescriptor(value, "n");
        if (
            !maxDateDescriptor ||
            !Object.hasOwn(maxDateDescriptor, "value") ||
            !countDescriptor ||
            !Object.hasOwn(countDescriptor, "value")
        ) {
            throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
        }

        const maxMessageDate = maxDateDescriptor.value;
        const messageCount = countDescriptor.value;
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
            if (raw === null || typeof raw !== "object" || utilTypes.isProxy(raw) || Array.isArray(raw)) {
                throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
            }
            const keys = Reflect.ownKeys(raw);
            const descriptor = Object.getOwnPropertyDescriptor(raw, "rowId");
            if (
                keys.length !== 1 ||
                keys[0] !== "rowId" ||
                !descriptor ||
                !Object.hasOwn(descriptor, "value") ||
                typeof descriptor.value !== "bigint"
            ) {
                throw new Error(INVALID_CHAT_STATE_ROW_ERROR);
            }
            const encoded = Buffer.allocUnsafe(8);
            encoded.writeBigInt64BE(descriptor.value);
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
        assertSafeRegularFile(openedStats);
        expectedIdentity = identityOf(openedStats);
        expectedSize = openedStats.size;
        await assertSafeFilePath(targetPath, handle, expectedIdentity, expectedSize);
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
        await assertSafeFilePath(targetPath, handle, expectedIdentity, expectedSize);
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

    await assertOwnedPath(targetPath, expectedIdentity, expectedSize);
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
        const existingIdentity = await replaceableFinalIdentity(targetPath);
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
        assertSafeRegularFile(openedStats);
        if (openedStats.size !== 0n) throw new Error("Conversation stage was not empty.");
        temporaryIdentity = identityOf(openedStats);
        await assertSafeFilePath(temporaryPath, temporaryHandle, temporaryIdentity, 0n);

        await writeComplete(temporaryHandle, payload);
        // exFAT and FAT give a new, empty file a placeholder inode number that changes on its first
        // write. Take the identity again from our own open descriptor now that the file holds its
        // data; the next check still proves the path names that same file.
        temporaryIdentity = identityOf(await temporaryHandle.stat({ bigint: true }));
        await assertSafeFilePath(temporaryPath, temporaryHandle, temporaryIdentity, BigInt(payload.byteLength));
        await assertConversationDestination(destination);
        await temporaryHandle.sync();
        await assertSafeFilePath(temporaryPath, temporaryHandle, temporaryIdentity, BigInt(payload.byteLength));
        await assertConversationDestination(destination);

        const completedHandle = temporaryHandle;
        temporaryHandle = undefined;
        await completedHandle.close();

        await assertConversationDestination(destination);
        await assertOwnedPath(temporaryPath, temporaryIdentity, BigInt(payload.byteLength));
        await assertFinalUnchanged(targetPath, existingIdentity);
        try {
            await fsp.rename(temporaryPath, targetPath);
        } catch {
            throw new ConversationExportOutcomeUnknownError();
        }
        renamed = true;

        try {
            await assertOwnedPath(targetPath, temporaryIdentity, BigInt(payload.byteLength));
            await assertConversationDestination(destination);
            await destination.conversations.handle.sync();
            await assertOwnedPath(targetPath, temporaryIdentity, BigInt(payload.byteLength));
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
        if (temporaryIdentity) {
            // A write that failed part-way can change the placeholder inode on exFAT and FAT.
            // Refresh it from our own descriptor so the cleanup below still finds our file.
            try {
                temporaryIdentity = identityOf(await ownedHandle.stat({ bigint: true }));
            } catch {
                // Keep the last known identity.
            }
        }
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

async function writeComplete(handle: FileHandle, payload: Buffer): Promise<void> {
    let offset = 0;
    while (offset < payload.byteLength) {
        const { bytesWritten } = await handle.write(payload, offset, payload.byteLength - offset, offset);
        if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > payload.byteLength - offset) {
            throw new Error("Conversation write did not make valid progress.");
        }
        offset += bytesWritten;
    }
}

async function replaceableFinalIdentity(targetPath: string): Promise<PathIdentity | null> {
    try {
        const stats = await fsp.lstat(targetPath, { bigint: true });
        assertSafeRegularFile(stats);
        return identityOf(stats);
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

async function assertFinalUnchanged(targetPath: string, expected: PathIdentity | null): Promise<void> {
    try {
        const stats = await fsp.lstat(targetPath, { bigint: true });
        assertSafeRegularFile(stats);
        if (expected === null || !sameIdentity(expected, identityOf(stats))) {
            throw new Error("Conversation final changed identity.");
        }
    } catch (error) {
        if (isMissing(error) && expected === null) return;
        throw error;
    }
}

async function assertSafeFilePath(
    filePath: string,
    handle: FileHandle,
    expected: PathIdentity,
    expectedSize: bigint
): Promise<void> {
    const [descriptorStats, pathStats] = await Promise.all([
        handle.stat({ bigint: true }),
        fsp.lstat(filePath, { bigint: true })
    ]);
    assertSafeRegularFile(descriptorStats);
    assertSafeRegularFile(pathStats);
    if (
        !sameIdentity(expected, identityOf(descriptorStats)) ||
        !sameIdentity(expected, identityOf(pathStats)) ||
        descriptorStats.size !== expectedSize ||
        pathStats.size !== expectedSize
    ) {
        throw new Error("Conversation stage changed identity.");
    }
}

async function assertOwnedPath(filePath: string, expected: PathIdentity, expectedSize: bigint): Promise<void> {
    const stats = await fsp.lstat(filePath, { bigint: true });
    assertSafeRegularFile(stats);
    if (!sameIdentity(expected, identityOf(stats)) || stats.size !== expectedSize) {
        throw new Error("Conversation file changed identity.");
    }
}

async function removeIfOwned(filePath: string, expected: PathIdentity): Promise<void> {
    try {
        const stats = await fsp.lstat(filePath, { bigint: true });
        if (
            stats.isFile() &&
            !stats.isSymbolicLink() &&
            stats.nlink === 1n &&
            sameIdentity(expected, identityOf(stats))
        ) {
            await fsp.unlink(filePath);
        }
    } catch (error) {
        if (!isMissing(error)) throw error;
    }
}

function assertDirectory(stats: fs.BigIntStats): void {
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("Conversation destination is not a real directory.");
    }
}

function assertSafeRegularFile(stats: fs.BigIntStats): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
        throw new Error("Conversation file is not a regular single-link file.");
    }
}

function noFollowFlags(flags: number): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error("No-follow file opens are unavailable.");
    }
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

function identityOf(stats: { dev: bigint | number; ino: bigint | number }): PathIdentity {
    return { dev: String(stats.dev), ino: String(stats.ino) };
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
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
