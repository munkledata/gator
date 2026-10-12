import fs from "node:fs";
import fsp from "node:fs/promises";

/**
 * File-safety checks shared by the message-backup writers that save files on the backup
 * destination: the manifest writer (manifest.ts), the conversation export
 * (ConversationExporter.ts), the chat.db snapshot (ChatDbSnapshotter.ts) and the attachment
 * copier (AttachmentCopier.ts). The snapshot also uses some of them on its local scratch copy of
 * chat.db, the file it copies from. The manifest writer, the conversation export and the
 * snapshot pass their own FileCheckErrors for these checks' failures. The only error text this
 * file sets itself is noFollowFlags' default, "No-follow file opens are unavailable.", which
 * those three writers used before they shared this file; the attachment copier passes its own
 * text instead.
 *
 * Keep calling the filesystem through the default `fsp` import and the FileHandle it returns:
 * the backup tests inject failures by replacing properties on those objects (for example
 * fsp.unlink and a handle's write).
 */

export type FileHandle = Awaited<ReturnType<typeof fsp.open>>;

/** A file's device and inode numbers. */
export interface PathIdentity {
    dev: string;
    ino: string;
}

/** One writer's wording for each failure these checks report. */
export interface FileCheckErrors {
    /** assertSingleLinkFile: not a regular file with exactly one link. */
    notSingleLinkFile: string;
    /** assertHandleMatchesPath: the open file or its path is not the expected file with the expected size. */
    handleAndPathDiffer: string;
    /** assertOwnedPath: the path does not name the expected file with the expected size. */
    ownedFileChanged: string;
    /** assertTargetUnchanged: the final name changed since replaceableTargetIdentity looked. */
    targetChanged: string;
    /** writeComplete: a write made no valid progress. */
    writeMadeNoProgress: string;
}

const MACOS_O_NOFOLLOW_ANY = 0x20000000;

/**
 * Add the open flag that refuses symbolic links: O_NOFOLLOW_ANY on macOS (a link anywhere in
 * the path) and O_NOFOLLOW elsewhere (a link as the last part of the path). Throws
 * `unavailableError` when this platform has no O_NOFOLLOW.
 */
export function noFollowFlags(flags: number, unavailableError = "No-follow file opens are unavailable."): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error(unavailableError);
    }
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

export function identityOf(stats: { dev: bigint | number; ino: bigint | number }): PathIdentity {
    return { dev: String(stats.dev), ino: String(stats.ino) };
}

export function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

/** True when a filesystem call failed because the path does not exist (ENOENT). */
export function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Throw unless `stats` describe a regular file, not a symbolic link, with exactly one link. */
export function assertSingleLinkFile(stats: fs.BigIntStats, errors: FileCheckErrors): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
        throw new Error(errors.notSingleLinkFile);
    }
}

/**
 * Throw unless our open descriptor and `filePath` both pass assertSingleLinkFile and both name
 * the file `expected` with size `expectedSize`.
 */
export async function assertHandleMatchesPath(
    filePath: string,
    handle: FileHandle,
    expected: PathIdentity,
    expectedSize: bigint,
    errors: FileCheckErrors
): Promise<void> {
    const [descriptorStats, pathStats] = await Promise.all([
        handle.stat({ bigint: true }),
        fsp.lstat(filePath, { bigint: true })
    ]);
    assertSingleLinkFile(descriptorStats, errors);
    assertSingleLinkFile(pathStats, errors);
    if (
        !sameIdentity(expected, identityOf(descriptorStats)) ||
        !sameIdentity(expected, identityOf(pathStats)) ||
        descriptorStats.size !== expectedSize ||
        pathStats.size !== expectedSize
    ) {
        throw new Error(errors.handleAndPathDiffer);
    }
}

/** Throw unless `filePath` passes assertSingleLinkFile and names the file `expected` with size `expectedSize`. */
export async function assertOwnedPath(
    filePath: string,
    expected: PathIdentity,
    expectedSize: bigint,
    errors: FileCheckErrors
): Promise<void> {
    const stats = await fsp.lstat(filePath, { bigint: true });
    assertSingleLinkFile(stats, errors);
    if (!sameIdentity(expected, identityOf(stats)) || stats.size !== expectedSize) {
        throw new Error(errors.ownedFileChanged);
    }
}

/**
 * The identity of the file at the final name before a writer replaces it, or null when nothing
 * is there. Throws when the name holds anything that fails assertSingleLinkFile, or when it
 * cannot be checked.
 */
export async function replaceableTargetIdentity(
    targetPath: string,
    errors: FileCheckErrors
): Promise<PathIdentity | null> {
    try {
        const stats = await fsp.lstat(targetPath, { bigint: true });
        assertSingleLinkFile(stats, errors);
        return identityOf(stats);
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

/**
 * Just before the rename: throw unless the final name still holds the file that
 * replaceableTargetIdentity found, or still holds nothing when it found nothing.
 */
export async function assertTargetUnchanged(
    targetPath: string,
    expected: PathIdentity | null,
    errors: FileCheckErrors
): Promise<void> {
    try {
        const stats = await fsp.lstat(targetPath, { bigint: true });
        assertSingleLinkFile(stats, errors);
        if (expected === null || !sameIdentity(expected, identityOf(stats))) {
            throw new Error(errors.targetChanged);
        }
    } catch (error) {
        if (isMissing(error) && expected === null) return;
        throw error;
    }
}

/**
 * Remove `filePath` only while it is still our file: a regular single-link file with identity
 * `expected`. Anything else at that name is left alone, and a missing file is not an error.
 */
export async function removeIfOwned(filePath: string, expected: PathIdentity): Promise<void> {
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

/** Write all of `bytes` from offset 0, repeating short writes until every byte is written. */
export async function writeComplete(handle: FileHandle, bytes: Buffer, errors: FileCheckErrors): Promise<void> {
    let offset = 0;
    while (offset < bytes.byteLength) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
        if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > bytes.byteLength - offset) {
            throw new Error(errors.writeMadeNoProgress);
        }
        offset += bytesWritten;
    }
}

// exFAT and FAT give a new, empty file a placeholder inode number that changes on its first
// write, and a write that failed part-way can change it too. So the writers take the identity
// again from their own open descriptor after writing, and again before cleaning up after a
// failed write. An empty file's number also changes when it is renamed, so the attachment
// copier, which keeps its file open through the rename, takes the identity again after the
// rename too. The path checks that follow still prove the path names that same file.

/**
 * Our open file's identity after a write (the attachment copier also calls it after its rename).
 * An error reading the descriptor is thrown.
 */
export async function identityAfterWrite(handle: FileHandle): Promise<PathIdentity> {
    return identityOf(await handle.stat({ bigint: true }));
}

/**
 * Our open file's identity before cleanup, so removeIfOwned still finds our file. If the
 * descriptor cannot be read, the last known identity is kept.
 */
export async function identityForCleanup(handle: FileHandle, lastKnown: PathIdentity): Promise<PathIdentity> {
    try {
        return identityOf(await handle.stat({ bigint: true }));
    } catch {
        return lastKnown;
    }
}
