import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { withSafeErrorCode } from "../core/safeError";
import {
    isMissing,
    openForRead,
    openNewFile,
    removeQuietly,
    withFile,
    writeComplete,
    writeFileAtomically,
    WriteOutcomeUnknownError,
    type FileHandle
} from "./destinationFs";

/**
 * The incremental-state manifest, stored ON THE DESTINATION (`attachments-manifest.json`
 * at the backup root). Destination-authoritative by design: wiping or switching the
 * destination naturally triggers a full re-copy/re-export, and no local state can go
 * stale against the share. One file doubles as:
 *  - per-attachment copy state (guid -> relative path + size + source digest) for incremental copying;
 *  - per-chat export state (guid -> max message date + count) for skip-unchanged exports.
 *
 * A missing or bounded, ordinary corrupt manifest degrades to "empty" — all copies/exports are
 * idempotent overwrites, so the worst case is redundant work. A manifest that is not a regular
 * file, or that cannot be read, fails the run instead of being treated as absence.
 */

export interface ChatExportState {
    maxMessageDate: number;
    messageCount: number;
    /** Present on schemas that expose Recently Deleted membership; missing legacy values refresh once. */
    visibleMessageRowIdsSha256?: string;
    /** Digest of the actual stable exported content (excludes exportedAt). */
    contentSha256?: string;
    /** Exact saved bytes, checked before an unchanged export may be skipped. */
    payloadSha256?: string;
    payloadBytes?: number;
}

export interface AttachmentCopyState {
    /** Path relative to the backup's attachments/ dir. */
    path: string;
    size: number;
    /** Digest of the verified source bytes copied into this archive entry. */
    sha256?: string;
}

export interface BackupManifest {
    version: 1;
    chats: Record<string, ChatExportState>;
    attachments: Record<string, AttachmentCopyState>;
}

export interface BackupInfoSummary {
    finishedAt: number;
    snapshotName: string;
    snapshotBytes: number;
    chatsExported: number;
    chatsSkipped: number;
    attachmentsCopied: number;
    attachmentsMissing: number;
    bytesCopied: number;
}

export const MANIFEST_NAME = "attachments-manifest.json";
export const BACKUP_INFO_NAME = "backup-info.json";
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const LOAD_ERROR = "Backup manifest could not be safely read.";
const SAVE_ERROR = "Backup manifest could not be safely saved.";
const SAVE_OUTCOME_UNKNOWN_ERROR = "Backup manifest save outcome could not be confirmed.";
const BACKUP_INFO_SAVE_ERROR = "Backup information could not be safely saved.";
const BACKUP_INFO_SAVE_OUTCOME_UNKNOWN_ERROR = "Backup information save outcome could not be confirmed.";
const BACKUP_DESTINATION_PROBE_ERROR = "Backup destination could not be safely tested.";
const BACKUP_DESTINATION_PROBE_OUTCOME_UNKNOWN_ERROR = "Backup destination test outcome could not be confirmed.";
const BACKUP_DESTINATION_PROBE_BYTES = Buffer.from("gator-backup-destination-probe", "utf8");

export function emptyManifest(): BackupManifest {
    return { version: 1, chats: {}, attachments: {} };
}

export async function loadManifest(backupRoot: string): Promise<BackupManifest> {
    try {
        const bytes = await readManifestBytes(backupRoot);
        return bytes === null ? emptyManifest() : parseManifest(bytes);
    } catch (error) {
        throw withSafeErrorCode(new Error(LOAD_ERROR), error);
    }
}

/** Save the manifest through a partial file and a rename (destinationFs.ts), inside the backup root. */
export async function saveManifest(backupRoot: string, manifest: BackupManifest): Promise<void> {
    try {
        const serialized = JSON.stringify(manifest);
        if (typeof serialized !== "string") throw new Error("Manifest serialization failed.");
        const bytes = Buffer.from(serialized, "utf8");
        if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new Error("Manifest exceeds its size limit.");
        await saveInBackupRoot(backupRoot, MANIFEST_NAME, bytes);
    } catch (error) {
        throw publicSaveError(error, SAVE_ERROR, SAVE_OUTCOME_UNKNOWN_ERROR);
    }
}

/** Save the fixed eight-field human-readable backup summary beside the manifest. */
export async function saveBackupInfo(backupRoot: string, summary: BackupInfoSummary): Promise<void> {
    try {
        const serialized = JSON.stringify(summary, null, 2);
        if (typeof serialized !== "string") throw new Error("Backup information serialization failed.");
        await saveInBackupRoot(backupRoot, BACKUP_INFO_NAME, Buffer.from(serialized, "utf8"));
    } catch (error) {
        throw publicSaveError(error, BACKUP_INFO_SAVE_ERROR, BACKUP_INFO_SAVE_OUTCOME_UNKNOWN_ERROR);
    }
}

/**
 * Prove that the backup root takes the writes a real backup makes: create a random probe file,
 * write it, fsync it and remove it again. A failure to remove it is reported separately, because
 * the probe may then still be there.
 */
export async function probeBackupDestination(backupRoot: string): Promise<void> {
    let probePath = "";
    let probe: FileHandle | undefined;
    let removing = false;
    try {
        const root = await backupRootPath(backupRoot);
        probePath = path.join(root, `.gator-write-test.${process.pid}.${randomBytes(16).toString("hex")}.probe`);
        probe = await openNewFile(probePath);
        await writeComplete(probe, BACKUP_DESTINATION_PROBE_BYTES);
        await probe.sync();
        const written = probe;
        probe = undefined;
        await written.close();
        removing = true;
        await fsp.unlink(probePath);
    } catch (error) {
        if (probe) await probe.close().catch(() => undefined);
        if (probePath && !removing) await removeQuietly(probePath);
        throw withSafeErrorCode(
            new Error(removing ? BACKUP_DESTINATION_PROBE_OUTCOME_UNKNOWN_ERROR : BACKUP_DESTINATION_PROBE_ERROR),
            error
        );
    }
}

/**
 * The backup root's real path, created when missing. The path the owner configured may pass
 * through symbolic links or aliases such as /var -> /private/var; everything below it is opened
 * without following links.
 */
async function backupRootPath(backupRoot: string): Promise<string> {
    await fsp.mkdir(backupRoot, { recursive: true });
    return fsp.realpath(backupRoot);
}

async function saveInBackupRoot(backupRoot: string, name: string, bytes: Buffer): Promise<void> {
    await writeFileAtomically(await backupRootPath(backupRoot), name, stage => writeComplete(stage, bytes));
}

function publicSaveError(error: unknown, saveError: string, outcomeUnknownError: string): Error {
    const message = error instanceof WriteOutcomeUnknownError ? outcomeUnknownError : saveError;
    return withSafeErrorCode(new Error(message), error);
}

/** The manifest's bytes, or null when there is no backup root or no manifest yet. */
async function readManifestBytes(backupRoot: string): Promise<Buffer | null> {
    let handle: FileHandle;
    try {
        handle = await openForRead(path.join(await fsp.realpath(backupRoot), MANIFEST_NAME));
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
    return withFile(handle, async file => {
        const stats = await file.stat({ bigint: true });
        if (!stats.isFile()) throw new Error("Manifest is not a regular file.");
        if (stats.size > BigInt(MAX_MANIFEST_BYTES)) throw new Error("Manifest exceeds its size limit.");
        return readExactly(file, Number(stats.size));
    });
}

async function readExactly(handle: FileHandle, size: number): Promise<Buffer> {
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (bytesRead <= 0) throw new Error("Manifest ended before its size.");
        offset += bytesRead;
    }
    return bytes;
}

function parseManifest(bytes: Buffer): BackupManifest {
    try {
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const value: unknown = JSON.parse(raw);
        if (
            !isPlainRecord(value) ||
            value.version !== 1 ||
            !isPlainRecord(value.chats) ||
            !isPlainRecord(value.attachments)
        ) {
            return emptyManifest();
        }

        const chats: Record<string, ChatExportState> = {};
        for (const [guid, state] of Object.entries(value.chats)) {
            if (!isPlainRecord(state)) return emptyManifest();
            const messageCount = state.messageCount;
            if (
                typeof state.maxMessageDate !== "number" ||
                !Number.isFinite(state.maxMessageDate) ||
                typeof messageCount !== "number" ||
                !Number.isSafeInteger(messageCount) ||
                messageCount < 0
            ) {
                return emptyManifest();
            }
            const chat: ChatExportState = {
                maxMessageDate: state.maxMessageDate,
                messageCount
            };
            if (
                typeof state.visibleMessageRowIdsSha256 === "string" &&
                SHA256_PATTERN.test(state.visibleMessageRowIdsSha256)
            ) {
                chat.visibleMessageRowIdsSha256 = state.visibleMessageRowIdsSha256;
            }
            if (
                typeof state.contentSha256 === "string" &&
                SHA256_PATTERN.test(state.contentSha256) &&
                typeof state.payloadSha256 === "string" &&
                SHA256_PATTERN.test(state.payloadSha256) &&
                typeof state.payloadBytes === "number" &&
                Number.isSafeInteger(state.payloadBytes) &&
                state.payloadBytes > 0
            ) {
                chat.contentSha256 = state.contentSha256;
                chat.payloadSha256 = state.payloadSha256;
                chat.payloadBytes = state.payloadBytes;
            }
            defineRecordValue(chats, guid, chat);
        }

        const attachments: Record<string, AttachmentCopyState> = {};
        for (const [guid, state] of Object.entries(value.attachments)) {
            if (!isPlainRecord(state)) return emptyManifest();
            const size = state.size;
            if (typeof state.path !== "string" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
                return emptyManifest();
            }
            const attachment: AttachmentCopyState = { path: state.path, size };
            if (typeof state.sha256 === "string" && SHA256_PATTERN.test(state.sha256)) {
                attachment.sha256 = state.sha256;
            }
            defineRecordValue(attachments, guid, attachment);
        }
        return { version: 1, chats, attachments };
    } catch {
        return emptyManifest();
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function defineRecordValue<T>(record: Record<string, T>, key: string, value: T): void {
    Object.defineProperty(record, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value
    });
}
