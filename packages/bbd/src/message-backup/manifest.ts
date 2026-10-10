import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";

/**
 * The incremental-state manifest, stored ON THE DESTINATION (`attachments-manifest.json`
 * at the backup root). Destination-authoritative by design: wiping or switching the
 * destination naturally triggers a full re-copy/re-export, and no local state can go
 * stale against the share. One file doubles as:
 *  - per-attachment copy state (guid -> relative path + size + source digest) for incremental copying;
 *  - per-chat export state (guid -> max message date + count) for skip-unchanged exports.
 *
 * A missing or bounded, ordinary corrupt manifest degrades to "empty" — all
 * copies/exports are idempotent overwrites, so the worst case is redundant work. Unsafe
 * filesystem objects and unverifiable I/O fail closed instead of being treated as absence.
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

export interface ManifestSaveHooks {
    /** Narrow seam for deterministic pre-rename root-identity tests. */
    beforeRename?: (paths: ManifestSavePaths) => void | Promise<void>;
}

export interface ManifestSavePaths {
    canonicalRoot: string;
    temporaryPath: string;
    targetPath: string;
}

export const MANIFEST_NAME = "attachments-manifest.json";
export const BACKUP_INFO_NAME = "backup-info.json";
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

const READ_CHUNK_BYTES = 64 * 1024;
const MANIFEST_FILE_MODE = 0o600;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const LOAD_ERROR = "Backup manifest could not be safely read.";
const SAVE_ERROR = "Backup manifest could not be safely saved.";
const SAVE_OUTCOME_UNKNOWN_ERROR = "Backup manifest save outcome could not be confirmed.";
const BACKUP_INFO_SAVE_ERROR = "Backup information could not be safely saved.";
const BACKUP_INFO_SAVE_OUTCOME_UNKNOWN_ERROR = "Backup information save outcome could not be confirmed.";
const BACKUP_DESTINATION_PROBE_ERROR = "Backup destination could not be safely tested.";
const BACKUP_DESTINATION_PROBE_OUTCOME_UNKNOWN_ERROR = "Backup destination test outcome could not be confirmed.";
const BACKUP_DESTINATION_PROBE_BYTES = Buffer.from("gator-backup-destination-probe", "utf8");

type FileHandle = Awaited<ReturnType<typeof fsp.open>>;

interface PathIdentity {
    dev: string;
    ino: string;
}

interface PinnedRoot {
    requestedPath: string;
    canonicalPath: string;
    identity: PathIdentity;
    handle: FileHandle;
}

class SaveOutcomeUnknownError extends Error {}
class ProbeOutcomeUnknownError extends Error {}

export function emptyManifest(): BackupManifest {
    return { version: 1, chats: {}, attachments: {} };
}

export async function loadManifest(backupRoot: string): Promise<BackupManifest> {
    try {
        const bytes = await readManifestSnapshot(backupRoot);
        if (bytes === null) return emptyManifest();
        return parseManifest(bytes);
    } catch {
        throw new Error(LOAD_ERROR);
    }
}

/**
 * Persist one bounded descriptor-backed snapshot, then atomically replace the final name.
 * A successful rename is followed by a directory sync so success also means the directory
 * entry was durably requested. If that final sync fails, the visible outcome is unknown.
 */
export async function saveManifest(
    backupRoot: string,
    manifest: BackupManifest,
    hooks: ManifestSaveHooks = {}
): Promise<void> {
    try {
        const serialized = JSON.stringify(manifest);
        if (typeof serialized !== "string") throw new Error("Manifest serialization failed.");
        const bytes = Buffer.from(serialized, "utf8");
        if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new Error("Manifest exceeds its size limit.");
        await writeDestinationSnapshot(backupRoot, MANIFEST_NAME, bytes, hooks);
    } catch (error) {
        // eslint-disable-next-line preserve-caught-error -- Fixed backup errors must not retain sensitive filesystem details.
        if (error instanceof SaveOutcomeUnknownError) throw new Error(SAVE_OUTCOME_UNKNOWN_ERROR);
        // eslint-disable-next-line preserve-caught-error -- Fixed backup errors must not retain sensitive filesystem details.
        throw new Error(SAVE_ERROR);
    }
}

/** Persist the fixed eight-field human-readable backup summary beside the manifest. */
export async function saveBackupInfo(
    backupRoot: string,
    summary: BackupInfoSummary,
    hooks: ManifestSaveHooks = {}
): Promise<void> {
    try {
        const serialized = JSON.stringify(summary, null, 2);
        if (typeof serialized !== "string") throw new Error("Backup information serialization failed.");
        await writeDestinationSnapshot(backupRoot, BACKUP_INFO_NAME, Buffer.from(serialized, "utf8"), hooks);
    } catch (error) {
        if (error instanceof SaveOutcomeUnknownError) {
            // eslint-disable-next-line preserve-caught-error -- Fixed backup errors must not retain sensitive filesystem details.
            throw new Error(BACKUP_INFO_SAVE_OUTCOME_UNKNOWN_ERROR);
        }
        // eslint-disable-next-line preserve-caught-error -- Fixed backup errors must not retain sensitive filesystem details.
        throw new Error(BACKUP_INFO_SAVE_ERROR);
    }
}

/**
 * Prove that the backup root supports the descriptor operations used by real backup writes without
 * opening or replacing the legacy predictable probe name. The random probe is removed before this
 * resolves; any ambiguity after removal starts is reported separately from a pre-removal failure.
 */
export async function probeBackupDestination(backupRoot: string): Promise<void> {
    try {
        await writeBackupDestinationProbe(backupRoot);
    } catch (error) {
        if (error instanceof ProbeOutcomeUnknownError) {
            // eslint-disable-next-line preserve-caught-error -- Fixed backup errors must not retain sensitive filesystem details.
            throw new Error(BACKUP_DESTINATION_PROBE_OUTCOME_UNKNOWN_ERROR);
        }
        // eslint-disable-next-line preserve-caught-error -- Fixed backup errors must not retain sensitive filesystem details.
        throw new Error(BACKUP_DESTINATION_PROBE_ERROR);
    }
}

async function readManifestSnapshot(backupRoot: string): Promise<Buffer | null> {
    const root = await openPinnedRoot(backupRoot, false);
    if (!root) return null;

    const targetPath = path.join(root.canonicalPath, MANIFEST_NAME);
    let targetHandle: FileHandle | undefined;
    let primaryError: unknown;
    try {
        let pathStats: fs.BigIntStats;
        try {
            pathStats = await fsp.lstat(targetPath, { bigint: true });
        } catch (error) {
            if (isMissing(error)) {
                await assertPinnedRoot(root);
                return null;
            }
            throw error;
        }
        assertSafeRegularManifest(pathStats);
        if (pathStats.size > BigInt(MAX_MANIFEST_BYTES)) throw new Error("Manifest exceeds its size limit.");

        targetHandle = await fsp.open(targetPath, noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
        const openedStats = await targetHandle.stat({ bigint: true });
        assertSafeRegularManifest(openedStats);
        if (openedStats.size > BigInt(MAX_MANIFEST_BYTES)) {
            throw new Error("Manifest exceeds its size limit.");
        }
        if (!sameManifestSnapshot(pathStats, openedStats)) {
            throw new Error("Manifest changed while it was being opened.");
        }

        const size = Number(openedStats.size);
        const bytes = await readExactManifest(targetHandle, size);
        const betweenStats = await targetHandle.stat({ bigint: true });
        assertSafeRegularManifest(betweenStats);
        if (!sameManifestSnapshot(openedStats, betweenStats)) {
            throw new Error("Manifest changed while it was being read.");
        }
        await confirmExactManifest(targetHandle, bytes);
        const [finalDescriptorStats, finalPathStats] = await Promise.all([
            targetHandle.stat({ bigint: true }),
            fsp.lstat(targetPath, { bigint: true })
        ]);
        assertSafeRegularManifest(finalDescriptorStats);
        assertSafeRegularManifest(finalPathStats);
        if (
            !sameManifestSnapshot(openedStats, finalDescriptorStats) ||
            !sameManifestSnapshot(openedStats, finalPathStats)
        ) {
            throw new Error("Manifest changed while it was being read.");
        }
        await assertPinnedRoot(root);
        return bytes;
    } catch (error) {
        primaryError = error;
        throw error;
    } finally {
        let closeError: unknown;
        if (targetHandle) {
            try {
                await targetHandle.close();
            } catch (error) {
                closeError = error;
            }
        }
        try {
            await root.handle.close();
        } catch (error) {
            closeError ??= error;
        }
        // eslint-disable-next-line no-unsafe-finally -- A close error surfaces only when no primary read failure exists.
        if (primaryError === undefined && closeError !== undefined) throw closeError;
    }
}

async function writeDestinationSnapshot(
    backupRoot: string,
    targetName: string,
    bytes: Buffer,
    hooks: ManifestSaveHooks
): Promise<void> {
    if (path.basename(targetName) !== targetName || targetName === "." || targetName === "..") {
        throw new Error("Backup destination name must be one direct child.");
    }
    const root = await openPinnedRoot(backupRoot, true);
    if (!root) throw new Error("Backup root was not created.");

    const targetPath = path.join(root.canonicalPath, targetName);
    let existingIdentity: PathIdentity | null;
    let temporaryPath = "";
    let temporaryHandle: FileHandle | undefined;
    let temporaryIdentity: PathIdentity | undefined;
    let renamed = false;
    let primaryError: unknown;
    try {
        existingIdentity = await replaceableFinalIdentity(targetPath);
        temporaryPath = path.join(
            root.canonicalPath,
            `.${targetName}.${process.pid}.${randomBytes(16).toString("hex")}.partial`
        );
        temporaryHandle = await fsp.open(
            temporaryPath,
            noFollowFlags(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NONBLOCK),
            MANIFEST_FILE_MODE
        );
        const openedStats = await temporaryHandle.stat({ bigint: true });
        assertSafeRegularManifest(openedStats);
        if (openedStats.size !== 0n) throw new Error("Temporary manifest was not empty.");
        temporaryIdentity = identityOf(openedStats);
        await assertSafePathIdentity(temporaryPath, temporaryHandle, temporaryIdentity, 0n);

        await writeComplete(temporaryHandle, bytes);
        // exFAT and FAT give a new, empty file a placeholder inode number that changes on its first
        // write. Take the identity again from our own open descriptor now that the file holds its
        // data; the next check still proves the path names that same file.
        temporaryIdentity = identityOf(await temporaryHandle.stat({ bigint: true }));
        await assertSafePathIdentity(temporaryPath, temporaryHandle, temporaryIdentity, BigInt(bytes.byteLength));
        await temporaryHandle.sync();
        await assertSafePathIdentity(temporaryPath, temporaryHandle, temporaryIdentity, BigInt(bytes.byteLength));
        await assertPinnedRoot(root);

        const completedTemporaryHandle = temporaryHandle;
        temporaryHandle = undefined;
        await completedTemporaryHandle.close();

        await hooks.beforeRename?.({
            canonicalRoot: root.canonicalPath,
            temporaryPath,
            targetPath
        });
        await assertPinnedRoot(root);
        await assertOwnedPath(temporaryPath, temporaryIdentity, BigInt(bytes.byteLength));
        await assertFinalUnchanged(targetPath, existingIdentity);

        // Node does not expose descriptor-relative renameat(2), so the final pathname checks
        // and rename are necessarily sequential. Random exclusive direct-child temps and
        // post-rename identity verification keep that remaining interval narrow and detectable.
        try {
            await fsp.rename(temporaryPath, targetPath);
        } catch {
            throw new SaveOutcomeUnknownError();
        }
        renamed = true;

        try {
            await assertOwnedPath(targetPath, temporaryIdentity, BigInt(bytes.byteLength));
            await assertPinnedRoot(root);
            await root.handle.sync();
        } catch {
            throw new SaveOutcomeUnknownError();
        }
    } catch (error) {
        primaryError = error;
        throw error;
    } finally {
        if (temporaryHandle) {
            if (temporaryIdentity) {
                // A write that failed part-way can change the placeholder inode on exFAT and FAT.
                // Refresh it from our own descriptor so the cleanup below still finds our file.
                try {
                    temporaryIdentity = identityOf(await temporaryHandle.stat({ bigint: true }));
                } catch {
                    // Keep the last known identity.
                }
            }
            try {
                await temporaryHandle.close();
            } catch (error) {
                if (primaryError === undefined) primaryError = error;
            }
        }
        if (!renamed && temporaryIdentity) {
            await removeIfOwned(temporaryPath, temporaryIdentity).catch(() => undefined);
        }
        try {
            await root.handle.close();
        } catch (error) {
            if (primaryError === undefined) primaryError = error;
        }
        if (primaryError !== undefined && !(primaryError instanceof SaveOutcomeUnknownError)) {
            // The active throw already carries a primary error. This branch only makes a close
            // failure observable on an otherwise successful path.
        }
    }
    if (primaryError !== undefined) throw primaryError;
}

async function writeBackupDestinationProbe(backupRoot: string): Promise<void> {
    const root = await openPinnedRoot(backupRoot, true);
    if (!root) throw new Error("Backup root was not created.");

    let probePath = "";
    let probeHandle: FileHandle | undefined;
    let probeIdentity: PathIdentity | undefined;
    let removalDispatched = false;
    let removalConfirmed = false;
    let primaryError: unknown;

    try {
        probePath = path.join(
            root.canonicalPath,
            `.gator-write-test.${process.pid}.${randomBytes(16).toString("hex")}.probe`
        );
        probeHandle = await fsp.open(
            probePath,
            noFollowFlags(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NONBLOCK),
            MANIFEST_FILE_MODE
        );
        const openedStats = await probeHandle.stat({ bigint: true });
        assertSafeRegularManifest(openedStats);
        if (openedStats.size !== 0n) throw new Error("Backup destination probe was not empty.");
        probeIdentity = identityOf(openedStats);
        await assertSafePathIdentity(probePath, probeHandle, probeIdentity, 0n);

        await writeComplete(probeHandle, BACKUP_DESTINATION_PROBE_BYTES);
        // exFAT and FAT give a new, empty file a placeholder inode number that changes on its first
        // write. Take the identity again from our own open descriptor now that the file holds its
        // data; the next check still proves the path names that same file.
        probeIdentity = identityOf(await probeHandle.stat({ bigint: true }));
        const expectedSize = BigInt(BACKUP_DESTINATION_PROBE_BYTES.byteLength);
        await assertSafePathIdentity(probePath, probeHandle, probeIdentity, expectedSize);
        await probeHandle.sync();
        await assertSafePathIdentity(probePath, probeHandle, probeIdentity, expectedSize);
        await assertPinnedRoot(root);

        const completedProbeHandle = probeHandle;
        probeHandle = undefined;
        await completedProbeHandle.close();

        await assertPinnedRoot(root);
        await assertOwnedPath(probePath, probeIdentity, expectedSize);
        removalDispatched = true;
        try {
            await fsp.unlink(probePath);
        } catch {
            throw new ProbeOutcomeUnknownError();
        }
        try {
            await assertPathMissing(probePath);
            await assertPinnedRoot(root);
            await root.handle.sync();
            await assertPathMissing(probePath);
            await assertPinnedRoot(root);
            removalConfirmed = true;
        } catch {
            throw new ProbeOutcomeUnknownError();
        }
    } catch (error) {
        primaryError = error;
    }

    if (probeHandle) {
        const ownedProbeHandle = probeHandle;
        // The local now owns the sole close; invalidate the outer cleanup slot first.
        // eslint-disable-next-line no-useless-assignment
        probeHandle = undefined;
        if (probeIdentity) {
            // A write that failed part-way can change the placeholder inode on exFAT and FAT.
            // Refresh it from our own descriptor so the cleanup below still finds our file.
            try {
                probeIdentity = identityOf(await ownedProbeHandle.stat({ bigint: true }));
            } catch {
                // Keep the last known identity.
            }
        }
        try {
            await ownedProbeHandle.close();
        } catch (error) {
            primaryError ??= error;
        }
    }

    if (!removalConfirmed && !removalDispatched && probeIdentity) {
        try {
            await removeIfOwned(probePath, probeIdentity);
            await assertPathMissing(probePath);
            await assertPinnedRoot(root);
            await root.handle.sync();
            await assertPathMissing(probePath);
            await assertPinnedRoot(root);
        } catch (error) {
            primaryError ??= error;
        }
    }

    try {
        await root.handle.close();
    } catch (error) {
        primaryError ??= error;
    }
    if (primaryError !== undefined) throw primaryError;
}

async function openPinnedRoot(backupRoot: string, create: boolean): Promise<PinnedRoot | null> {
    if (create) await fsp.mkdir(backupRoot, { recursive: true });

    let canonicalPath: string;
    try {
        canonicalPath = await fsp.realpath(backupRoot);
    } catch (error) {
        if (!create && isMissing(error)) return null;
        throw error;
    }
    const handle = await fsp.open(canonicalPath, noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_DIRECTORY));
    try {
        const [descriptorStats, pathStats, currentCanonicalPath] = await Promise.all([
            handle.stat({ bigint: true }),
            fsp.lstat(canonicalPath, { bigint: true }),
            fsp.realpath(backupRoot)
        ]);
        if (
            !descriptorStats.isDirectory() ||
            !pathStats.isDirectory() ||
            pathStats.isSymbolicLink() ||
            currentCanonicalPath !== canonicalPath
        ) {
            throw new Error("Backup root is not stable.");
        }
        const identity = identityOf(descriptorStats);
        if (!sameIdentity(identity, identityOf(pathStats))) throw new Error("Backup root changed identity.");
        return { requestedPath: backupRoot, canonicalPath, identity, handle };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

async function assertPinnedRoot(root: PinnedRoot): Promise<void> {
    const [descriptorStats, pathStats, currentCanonicalPath] = await Promise.all([
        root.handle.stat({ bigint: true }),
        fsp.lstat(root.canonicalPath, { bigint: true }),
        fsp.realpath(root.requestedPath)
    ]);
    if (
        !descriptorStats.isDirectory() ||
        !pathStats.isDirectory() ||
        pathStats.isSymbolicLink() ||
        currentCanonicalPath !== root.canonicalPath ||
        !sameIdentity(root.identity, identityOf(descriptorStats)) ||
        !sameIdentity(root.identity, identityOf(pathStats))
    ) {
        throw new Error("Backup root changed identity.");
    }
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

async function readExactManifest(handle: FileHandle, size: number): Promise<Buffer> {
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
        const requested = Math.min(READ_CHUNK_BYTES, size - offset);
        const { bytesRead } = await handle.read(bytes, offset, requested, offset);
        if (bytesRead <= 0) throw new Error("Manifest ended before its captured size.");
        offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, size)).bytesRead !== 0) {
        throw new Error("Manifest grew while it was being read.");
    }
    return bytes;
}

async function confirmExactManifest(handle: FileHandle, expected: Buffer): Promise<void> {
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let offset = 0;
    while (offset < expected.byteLength) {
        const requested = Math.min(buffer.byteLength, expected.byteLength - offset);
        const { bytesRead } = await handle.read(buffer, 0, requested, offset);
        if (bytesRead <= 0) throw new Error("Manifest ended during snapshot confirmation.");
        if (!buffer.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) {
            throw new Error("Manifest bytes changed during snapshot confirmation.");
        }
        offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, expected.byteLength)).bytesRead !== 0) {
        throw new Error("Manifest grew during snapshot confirmation.");
    }
}

async function writeComplete(handle: FileHandle, bytes: Buffer): Promise<void> {
    let offset = 0;
    while (offset < bytes.byteLength) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
        if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > bytes.byteLength - offset) {
            throw new Error("Manifest write did not make valid progress.");
        }
        offset += bytesWritten;
    }
}

async function replaceableFinalIdentity(targetPath: string): Promise<PathIdentity | null> {
    try {
        const stats = await fsp.lstat(targetPath, { bigint: true });
        assertSafeRegularManifest(stats);
        return identityOf(stats);
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

async function assertFinalUnchanged(targetPath: string, expected: PathIdentity | null): Promise<void> {
    try {
        const stats = await fsp.lstat(targetPath, { bigint: true });
        assertSafeRegularManifest(stats);
        if (!expected || !sameIdentity(expected, identityOf(stats)))
            throw new Error("Manifest target changed identity.");
    } catch (error) {
        if (isMissing(error) && expected === null) return;
        throw error;
    }
}

async function assertSafePathIdentity(
    filePath: string,
    handle: FileHandle,
    expected: PathIdentity,
    expectedSize: bigint
): Promise<void> {
    const [descriptorStats, pathStats] = await Promise.all([
        handle.stat({ bigint: true }),
        fsp.lstat(filePath, { bigint: true })
    ]);
    assertSafeRegularManifest(descriptorStats);
    assertSafeRegularManifest(pathStats);
    if (
        !sameIdentity(expected, identityOf(descriptorStats)) ||
        !sameIdentity(expected, identityOf(pathStats)) ||
        descriptorStats.size !== expectedSize ||
        pathStats.size !== expectedSize
    ) {
        throw new Error("Manifest temporary file changed identity.");
    }
}

async function assertOwnedPath(filePath: string, expected: PathIdentity, expectedSize: bigint): Promise<void> {
    const stats = await fsp.lstat(filePath, { bigint: true });
    assertSafeRegularManifest(stats);
    if (!sameIdentity(expected, identityOf(stats)) || stats.size !== expectedSize) {
        throw new Error("Manifest file changed identity.");
    }
}

function assertSafeRegularManifest(stats: fs.BigIntStats): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
        throw new Error("Manifest is not a regular single-link file.");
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

async function assertPathMissing(filePath: string): Promise<void> {
    try {
        await fsp.lstat(filePath, { bigint: true });
    } catch (error) {
        if (isMissing(error)) return;
        throw error;
    }
    throw new Error("Backup destination probe still exists.");
}

function noFollowFlags(flags: number): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") throw new Error("No-follow file opens are unavailable.");
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

function identityOf(stats: { dev: bigint | number; ino: bigint | number }): PathIdentity {
    return { dev: String(stats.dev), ino: String(stats.ino) };
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function sameManifestSnapshot(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return (
        sameIdentity(identityOf(left), identityOf(right)) &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs
    );
}

function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}
