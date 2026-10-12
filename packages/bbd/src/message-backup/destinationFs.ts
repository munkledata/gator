import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * File-safety checks shared by the message-backup writers that save files on the backup
 * destination: the manifest writer (manifest.ts), the conversation export
 * (ConversationExporter.ts), the chat.db snapshot (ChatDbSnapshotter.ts) and the attachment
 * copier (AttachmentCopier.ts). The snapshot also uses some of them on its local scratch copy of
 * chat.db, the file it copies from. The manifest writer saves the manifest and the backup
 * information, and the conversation export saves each conversation file, with
 * writeFileAtomically, at the end of this file. The writers pass their own wording for these
 * checks' failures: the manifest writer and the conversation export pass AtomicWriteErrors
 * (FileCheckErrors plus one more text) and the snapshot passes FileCheckErrors for the file
 * checks, and all four pass DirectoryCheckErrors (OpenDirectoryErrors for openPinnedDirectory)
 * for the pinned-folder checks; the conversation export also passes a notRealPathError. The
 * only error text this file sets itself is noFollowFlags' default,
 * "No-follow file opens are unavailable.", which the first three writers used before they shared
 * this file; the attachment copier passes its own text instead.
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

// Pinned folders: every writer holds its destination folders open while it works, so that later
// checks can prove each folder's path still names the same folder.

/** A folder held open, so later checks can prove that its path still names that same folder. */
export interface PinnedDirectory {
    /**
     * The path the writer asked for. Every check resolves it again and requires canonicalPath.
     * Undefined for folders opened with openPinnedRealPath, whose checks look only at canonicalPath.
     */
    requestedPath: string | undefined;
    /** The folder's real path (no symbolic links or aliases), where it was opened. */
    canonicalPath: string;
    identity: PathIdentity;
    handle: FileHandle;
}

/** One writer's wording for each failure the pinned-folder checks report. */
export interface DirectoryCheckErrors {
    /** The open folder or the folder at canonicalPath is not a real directory. */
    notDirectory: string;
    /**
     * When opening: the open folder and the folder at canonicalPath are different folders. When
     * checking again: either one is no longer the pinned folder, or requestedPath no longer
     * resolves to canonicalPath.
     */
    changed: string;
}

/** The wording for openPinnedDirectory, which reports one more failure with its own text. */
export interface OpenDirectoryErrors extends DirectoryCheckErrors {
    /** Once the folder is open, requestedPath no longer resolves to canonicalPath. */
    moved: string;
}

/**
 * The rules for reaching one folder, which each writer states where it calls openPinnedDirectory.
 * - create: make the folder, and any missing folders above it, first (mkdir -p).
 * - missingIsNull: return null when the folder does not exist, instead of throwing.
 * - allowAlias true: the path may pass through symbolic links or aliases (such as
 *   /var -> /private/var), its last part included.
 * - allowAlias false: the path must already be the folder's real path and end in a real
 *   directory, not a symbolic link; notRealPathError is thrown before anything is opened when
 *   it does not.
 */
export type PinnedDirectoryRules =
    | { create: boolean; missingIsNull: boolean; allowAlias: true }
    | { create: boolean; missingIsNull: boolean; allowAlias: false; notRealPathError: string };

/**
 * Open the folder that requestedPath names, at its real path, and pin it. Every later check
 * (assertPinnedDirectory) resolves requestedPath again and requires the same real path.
 */
export async function openPinnedDirectory(
    requestedPath: string,
    rules: PinnedDirectoryRules,
    errors: OpenDirectoryErrors
): Promise<PinnedDirectory | null> {
    if (rules.create) await fsp.mkdir(requestedPath, { recursive: true });

    let canonicalPath: string;
    try {
        canonicalPath = await fsp.realpath(requestedPath);
    } catch (error) {
        if (rules.missingIsNull && isMissing(error)) return null;
        throw error;
    }
    if (!rules.allowAlias) {
        const requestedStats = await fsp.lstat(requestedPath, { bigint: true });
        if (
            !requestedStats.isDirectory() ||
            requestedStats.isSymbolicLink() ||
            canonicalPath !== path.resolve(requestedPath)
        ) {
            throw new Error(rules.notRealPathError);
        }
    }
    return openAndPin(canonicalPath, requestedPath, errors);
}

/**
 * Open the folder at canonicalPath, which is already a real path, and pin it. Later checks look
 * only at canonicalPath and never resolve a requested path again. noFollowError replaces
 * noFollowFlags' default error text.
 */
export async function openPinnedRealPath(
    canonicalPath: string,
    errors: DirectoryCheckErrors,
    noFollowError?: string
): Promise<PinnedDirectory> {
    return openAndPin(canonicalPath, undefined, errors, noFollowError);
}

/**
 * Throw unless the pinned folder is still a real directory at canonicalPath with the identity it
 * was opened with, and requestedPath (when there is one) still resolves to canonicalPath.
 */
export async function assertPinnedDirectory(directory: PinnedDirectory, errors: DirectoryCheckErrors): Promise<void> {
    const [descriptorStats, pathStats, currentCanonicalPath] = await Promise.all([
        directory.handle.stat({ bigint: true }),
        fsp.lstat(directory.canonicalPath, { bigint: true }),
        // Without a requestedPath there is nothing to resolve again.
        directory.requestedPath === undefined ? directory.canonicalPath : fsp.realpath(directory.requestedPath)
    ]);
    if (!descriptorStats.isDirectory() || !pathStats.isDirectory() || pathStats.isSymbolicLink()) {
        throw new Error(errors.notDirectory);
    }
    if (
        currentCanonicalPath !== directory.canonicalPath ||
        !sameIdentity(directory.identity, identityOf(descriptorStats)) ||
        !sameIdentity(directory.identity, identityOf(pathStats))
    ) {
        throw new Error(errors.changed);
    }
}

/**
 * Open canonicalPath without following symbolic links, then check that the open folder and the
 * folder at canonicalPath are the same real directory and, with a requestedPath, that it still
 * resolves to canonicalPath. The folder is closed again when a check fails.
 */
async function openAndPin(
    canonicalPath: string,
    requestedPath: string | undefined,
    errors: DirectoryCheckErrors & { moved?: string },
    noFollowError?: string
): Promise<PinnedDirectory> {
    const handle = await fsp.open(
        canonicalPath,
        noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_DIRECTORY, noFollowError)
    );
    try {
        const [descriptorStats, pathStats, currentCanonicalPath] = await Promise.all([
            handle.stat({ bigint: true }),
            fsp.lstat(canonicalPath, { bigint: true }),
            // Without a requestedPath there is nothing to resolve again.
            requestedPath === undefined ? canonicalPath : fsp.realpath(requestedPath)
        ]);
        if (!descriptorStats.isDirectory() || !pathStats.isDirectory() || pathStats.isSymbolicLink()) {
            throw new Error(errors.notDirectory);
        }
        // Only a folder opened with a requestedPath can fail this check, and only
        // openPinnedDirectory passes one, always with its `moved` text.
        if (currentCanonicalPath !== canonicalPath) throw new Error(errors.moved);
        const identity = identityOf(descriptorStats);
        if (!sameIdentity(identity, identityOf(pathStats))) throw new Error(errors.changed);
        return { requestedPath, canonicalPath, identity, handle };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

// Saving one small file.

/** One writer's wording for writeFileAtomically's failures. */
export interface AtomicWriteErrors extends FileCheckErrors {
    /** The newly created stage file was not empty. */
    stageNotEmpty: string;
}

/**
 * Thrown by writeFileAtomically when the rename fails, or when a check or the folder's fsync after
 * the rename fails: the new file may or may not be at its final name. It has no text of its own.
 */
export class WriteOutcomeUnknownError extends Error {}

/** What writeFileAtomically saves, where, and the caller's rules for it. */
export interface AtomicWrite {
    /** The pinned folder the file is saved in. The caller opens it and closes it. */
    directory: PinnedDirectory;
    /** The caller's check that its pinned folders, `directory` included, are unchanged. */
    assertDirectories: () => Promise<void>;
    /** The final file name, directly inside `directory`. */
    targetName: string;
    /** The stage file's name, directly inside `directory`. The caller makes it random. */
    stageName: string;
    bytes: Buffer;
    errors: AtomicWriteErrors;
    /**
     * true adds the checks that the conversation export makes and the manifest writer does not:
     * assertDirectories before anything else, assertDirectories again just before the stage's
     * fsync, and, after the folder's fsync, the check that the final name still holds our file
     * followed by assertDirectories once more.
     */
    extraChecks: boolean;
    /** Called after the stage is closed, before the checks that come just before the rename. */
    beforeRename?: (stagePath: string, targetPath: string) => void | Promise<void>;
}

const STAGE_FILE_MODE = 0o600;

/**
 * Save `bytes` under targetName: write them to a new stage file, force them to disk (fsync), and
 * rename the stage over the final name, checking at each step that the files and folders are
 * still the expected ones. When something fails before the rename, the final name is not touched,
 * the stage is closed and, once its identity is known, removed if it is still our file
 * (removeIfOwned), and the error is thrown as it is. When the rename, or a check or the folder's
 * fsync after it, fails, WriteOutcomeUnknownError is thrown.
 */
export async function writeFileAtomically(write: AtomicWrite): Promise<void> {
    const { directory, assertDirectories, bytes, errors } = write;
    const targetPath = path.join(directory.canonicalPath, write.targetName);
    const stagePath = path.join(directory.canonicalPath, write.stageName);
    const size = BigInt(bytes.byteLength);
    let stageHandle: FileHandle | undefined;
    let stageIdentity: PathIdentity | undefined;
    let renamed = false;
    try {
        if (write.extraChecks) await assertDirectories();
        const existingIdentity = await replaceableTargetIdentity(targetPath, errors);
        stageHandle = await fsp.open(
            stagePath,
            noFollowFlags(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NONBLOCK),
            STAGE_FILE_MODE
        );
        const openedStats = await stageHandle.stat({ bigint: true });
        assertSingleLinkFile(openedStats, errors);
        if (openedStats.size !== 0n) throw new Error(errors.stageNotEmpty);
        stageIdentity = identityOf(openedStats);
        await assertHandleMatchesPath(stagePath, stageHandle, stageIdentity, 0n, errors);

        await writeComplete(stageHandle, bytes, errors);
        stageIdentity = await identityAfterWrite(stageHandle);
        await assertHandleMatchesPath(stagePath, stageHandle, stageIdentity, size, errors);
        if (write.extraChecks) await assertDirectories();
        await stageHandle.sync();
        await assertHandleMatchesPath(stagePath, stageHandle, stageIdentity, size, errors);
        await assertDirectories();

        const completedHandle = stageHandle;
        stageHandle = undefined;
        await completedHandle.close();

        await write.beforeRename?.(stagePath, targetPath);
        await assertDirectories();
        await assertOwnedPath(stagePath, stageIdentity, size, errors);
        await assertTargetUnchanged(targetPath, existingIdentity, errors);

        // Node does not expose descriptor-relative renameat(2), so the final pathname checks
        // and rename are necessarily sequential. Random exclusive direct-child temps and
        // post-rename identity verification keep that remaining interval narrow and detectable.
        try {
            await fsp.rename(stagePath, targetPath);
        } catch {
            throw new WriteOutcomeUnknownError();
        }
        renamed = true;

        try {
            await assertOwnedPath(targetPath, stageIdentity, size, errors);
            await assertDirectories();
            await directory.handle.sync();
            if (write.extraChecks) {
                await assertOwnedPath(targetPath, stageIdentity, size, errors);
                await assertDirectories();
            }
        } catch {
            throw new WriteOutcomeUnknownError();
        }
    } finally {
        // A write that succeeded has closed and renamed its stage, so only a failed write has
        // anything to clean up here. Its failure is the error the caller gets, so errors while
        // cleaning up are ignored.
        if (stageHandle) {
            if (stageIdentity) stageIdentity = await identityForCleanup(stageHandle, stageIdentity);
            await stageHandle.close().catch(() => undefined);
        }
        if (!renamed && stageIdentity) {
            await removeIfOwned(stagePath, stageIdentity).catch(() => undefined);
        }
    }
}
