import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
    ensureOwnerOnlyDirectory,
    ownerOnlyFileStats,
    removeOwnerOnlyFile
} from "../core/ownerOnlyFs";
import { withSafeErrorCode } from "../core/safeError";

/**
 * Produces a consistent standalone snapshot of the live Apple chat.db.
 *
 * Uses SQLite's Online Backup API (better-sqlite3 `db.backup()`) on a fresh dedicated
 * read-only connection: the backup only reads source pages and transparently restarts
 * if Messages.app writes mid-copy, so the result is a single valid .db file with the
 * WAL merged in. A raw `cp` of a live WAL database can be torn — never do that.
 *
 * The snapshot is always written to LOCAL temp space first, then descriptor-copied into
 * a random exclusive staging file at the destination and renamed into place. SQLite never
 * writes pages directly over a network mount (slow, and backup restarts would amplify it),
 * and a half-copied file on the destination never looks like a valid snapshot.
 */
export class ChatDbSnapshotter {
    readonly #chatDbPath: string;
    readonly #tmpDir: string;

    /** @param tmpDir Local scratch dir (under userData) for the intermediate snapshot. */
    constructor(chatDbPath: string, tmpDir: string) {
        this.#chatDbPath = chatDbPath;
        this.#tmpDir = tmpDir;
    }

    /**
     * Snapshot chat.db into `destDir/<name>` and return the bytes written.
     * Throws a friendly error when chat.db is unreadable (usually missing Full Disk Access).
     */
    async snapshot(destDir: string, name: string): Promise<{ name: string; bytes: number }> {
        let scratch: ReturnType<typeof ensureOwnerOnlyDirectory> | undefined;
        let temporaryName = "";
        let localSnapshotIdentity: PathIdentity | undefined;
        let result: { name: string; bytes: number } | undefined;
        let primaryError: unknown;
        let cleanupOutcomeUnknown = false;
        try {
            assertDirectFileName(name);
            scratch = ensureOwnerOnlyDirectory(this.#tmpDir);
            await fsp.mkdir(destDir, { recursive: true });
            // Keep SQLite away from a predictable pathname: better-sqlite3.backup follows an
            // existing symlink. A bounded random direct child needs no pre-delete gap and is
            // independent of the public final snapshot name.
            temporaryName = `.chat-db-snapshot.${process.pid}.${randomUUID()}.tmp`;
            const localTmp = path.join(scratch.path, temporaryName);

            let db: InstanceType<typeof Database> | null = null;
            try {
                try {
                    db = new Database(this.#chatDbPath, { readonly: true, fileMustExist: true });
                } catch {
                    throw new SourceAccessError(
                        "Cannot open the Messages database — is Full Disk Access granted?"
                    );
                }
                await db.backup(localTmp);
            } finally {
                db?.close();
            }
            const snapshotStats = ownerOnlyFileStats(scratch, temporaryName);
            if (snapshotStats === null) {
                throw new Error("Messages database snapshot was not created");
            }
            localSnapshotIdentity = identityOf(snapshotStats);
            const bytes = await copySnapshotFile(
                localTmp,
                path.join(destDir, name),
                { identity: localSnapshotIdentity, size: snapshotStats.size }
            );
            result = { name, bytes };
        } catch (error) {
            primaryError = error;
        }

        if (scratch && temporaryName && localSnapshotIdentity) {
            try {
                if (!removeScratchFileIfOwned(scratch, temporaryName, localSnapshotIdentity)) {
                    cleanupOutcomeUnknown = true;
                }
            } catch (error) {
                if (primaryError === undefined && result) cleanupOutcomeUnknown = true;
                else primaryError ??= error;
            }
        }
        if (primaryError !== undefined) throw publicSnapshotError(primaryError);
        if (!result) throw new Error(SNAPSHOT_SAVE_ERROR);
        if (cleanupOutcomeUnknown) throw new Error(SNAPSHOT_CLEANUP_OUTCOME_UNKNOWN_ERROR);
        return result;
    }
}

const COPY_BUFFER_BYTES = 1024 * 1024;
const DESTINATION_FILE_MODE = 0o600;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const SNAPSHOT_SAVE_ERROR = "Messages database snapshot could not be safely saved.";
const SNAPSHOT_OUTCOME_UNKNOWN_ERROR =
    "Messages database snapshot save outcome could not be confirmed.";
const SNAPSHOT_CLEANUP_OUTCOME_UNKNOWN_ERROR =
    "Messages database snapshot was saved, but temporary-file cleanup could not be confirmed.";

type FileHandle = Awaited<ReturnType<typeof fsp.open>>;

interface PathIdentity {
    dev: string;
    ino: string;
}

interface PinnedDestinationRoot {
    requestedPath: string;
    canonicalPath: string;
    identity: PathIdentity;
    handle: FileHandle;
}

interface OpenSourceFile {
    handle: FileHandle;
    identity: PathIdentity;
    size: bigint;
}

interface ExpectedSourceFile {
    identity: PathIdentity;
    size: bigint;
}

/** Gator could not open the Messages database, usually because Full Disk Access is missing. */
export class SourceAccessError extends Error {}
class SnapshotOutcomeUnknownError extends Error {}

/**
 * Constant-memory, descriptor-owned atomic copy retained as a callable compatibility API.
 * Existing destinations must be safe regular single-link files; they are replaced only after
 * the random exclusive stage has been completely written and flushed.
 */
export async function copyFileStreaming(src: string, dest: string): Promise<void> {
    try {
        await copySnapshotFile(src, dest);
    } catch (error) {
        throw publicSnapshotError(error);
    }
}

async function copySnapshotFile(
    src: string,
    dest: string,
    expectedSource?: ExpectedSourceFile
): Promise<number> {
    let root: PinnedDestinationRoot | undefined;
    let sourceHandle: FileHandle | undefined;
    let temporaryHandle: FileHandle | undefined;
    let temporaryPath = "";
    let temporaryIdentity: PathIdentity | undefined;
    let renamed = false;
    let copiedBytes = 0;
    let primaryError: unknown;
    let closeError: unknown;

    try {
        const destinationName = path.basename(dest);
        assertDirectFileName(destinationName);
        const requestedRoot = path.dirname(dest);
        root = await openPinnedDestinationRoot(requestedRoot);
        const destinationPath = path.join(root.canonicalPath, destinationName);
        const existingIdentity = await replaceableDestinationIdentity(destinationPath);

        const source = await openVerifiedSource(src, expectedSource);
        sourceHandle = source.handle;
        copiedBytes = safeFileSize(source.size);

        temporaryPath = path.join(
            root.canonicalPath,
            `.${destinationName}.${process.pid}.${randomUUID()}.partial`
        );
        temporaryHandle = await fsp.open(
            temporaryPath,
            noFollowFlags(
                fs.constants.O_WRONLY |
                    fs.constants.O_CREAT |
                    fs.constants.O_EXCL |
                    fs.constants.O_NONBLOCK
            ),
            DESTINATION_FILE_MODE
        );
        const openedStats = await temporaryHandle.stat({ bigint: true });
        assertSafeRegularFile(openedStats);
        if (openedStats.size !== 0n) throw new Error("Snapshot staging file was not empty.");
        temporaryIdentity = identityOf(openedStats);
        await assertSafeFilePath(temporaryPath, temporaryHandle, temporaryIdentity, 0n);

        await copyComplete(sourceHandle, temporaryHandle, copiedBytes);
        await assertSafeSource(src, sourceHandle, source.identity, source.size);
        // exFAT and FAT give a new, empty file a placeholder inode number that changes on its first
        // write. Take the identity again from our own open descriptor now that the file holds its
        // data; the next check still proves the path names that same file.
        temporaryIdentity = identityOf(await temporaryHandle.stat({ bigint: true }));
        await assertSafeFilePath(
            temporaryPath,
            temporaryHandle,
            temporaryIdentity,
            source.size
        );
        await temporaryHandle.sync();
        await assertSafeSource(src, sourceHandle, source.identity, source.size);
        await assertSafeFilePath(
            temporaryPath,
            temporaryHandle,
            temporaryIdentity,
            source.size
        );
        await assertPinnedDestinationRoot(root);

        const completedSourceHandle = sourceHandle;
        sourceHandle = undefined;
        await completedSourceHandle.close();
        const completedTemporaryHandle = temporaryHandle;
        temporaryHandle = undefined;
        await completedTemporaryHandle.close();

        await assertPinnedDestinationRoot(root);
        await assertOwnedPath(temporaryPath, temporaryIdentity, source.size);
        await assertDestinationUnchanged(destinationPath, existingIdentity);

        // Node has no descriptor-relative renameat(2). The identity checks immediately around
        // this call narrow and detect pathname replacement; a rejected rename remains ambiguous
        // because a network filesystem may have committed it before reporting failure.
        try {
            await fsp.rename(temporaryPath, destinationPath);
        } catch {
            throw new SnapshotOutcomeUnknownError();
        }
        renamed = true;

        try {
            await assertOwnedPath(destinationPath, temporaryIdentity, source.size);
            await assertPinnedDestinationRoot(root);
            await root.handle.sync();
            await assertOwnedPath(destinationPath, temporaryIdentity, source.size);
            await assertPinnedDestinationRoot(root);
        } catch {
            throw new SnapshotOutcomeUnknownError();
        }
    } catch (error) {
        primaryError = error;
    }

    if (sourceHandle) {
        const ownedHandle = sourceHandle;
        // The local now owns the sole close; invalidate the outer cleanup slot first.
        // eslint-disable-next-line no-useless-assignment
        sourceHandle = undefined;
        try {
            await ownedHandle.close();
        } catch (error) {
            closeError ??= error;
        }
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
    if (root) {
        try {
            await root.handle.close();
        } catch (error) {
            closeError ??= error;
        }
    }

    if (primaryError !== undefined) throw primaryError;
    if (closeError !== undefined) {
        if (renamed) throw new SnapshotOutcomeUnknownError();
        throw closeError;
    }
    return copiedBytes;
}

async function openPinnedDestinationRoot(requestedPath: string): Promise<PinnedDestinationRoot> {
    await fsp.mkdir(requestedPath, { recursive: true });
    const canonicalPath = await fsp.realpath(requestedPath);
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
        if (
            !descriptorStats.isDirectory() ||
            !pathStats.isDirectory() ||
            pathStats.isSymbolicLink() ||
            currentCanonicalPath !== canonicalPath
        ) {
            throw new Error("Snapshot destination root is not stable.");
        }
        const identity = identityOf(descriptorStats);
        if (!sameIdentity(identity, identityOf(pathStats))) {
            throw new Error("Snapshot destination root changed identity.");
        }
        return { requestedPath, canonicalPath, identity, handle };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

async function assertPinnedDestinationRoot(root: PinnedDestinationRoot): Promise<void> {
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
        throw new Error("Snapshot destination root changed identity.");
    }
}

async function openVerifiedSource(src: string, expected?: ExpectedSourceFile): Promise<OpenSourceFile> {
    const pathStats = await fsp.lstat(src, { bigint: true });
    assertSafeRegularFile(pathStats);
    const handle = await fsp.open(
        src,
        noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    );
    try {
        const descriptorStats = await handle.stat({ bigint: true });
        assertSafeRegularFile(descriptorStats);
        const identity = identityOf(descriptorStats);
        if (
            !sameIdentity(identity, identityOf(pathStats)) ||
            descriptorStats.size !== pathStats.size ||
            (expected !== undefined &&
                (!sameIdentity(expected.identity, identity) || descriptorStats.size !== expected.size))
        ) {
            throw new Error("Snapshot source changed identity.");
        }
        safeFileSize(descriptorStats.size);
        return { handle, identity, size: descriptorStats.size };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

async function assertSafeSource(
    src: string,
    handle: FileHandle,
    expected: PathIdentity,
    expectedSize: bigint
): Promise<void> {
    const [descriptorStats, pathStats] = await Promise.all([
        handle.stat({ bigint: true }),
        fsp.lstat(src, { bigint: true })
    ]);
    assertSafeRegularFile(descriptorStats);
    assertSafeRegularFile(pathStats);
    if (
        !sameIdentity(expected, identityOf(descriptorStats)) ||
        !sameIdentity(expected, identityOf(pathStats)) ||
        descriptorStats.size !== expectedSize ||
        pathStats.size !== expectedSize
    ) {
        throw new Error("Snapshot source changed while it was copied.");
    }
}

async function copyComplete(source: FileHandle, destination: FileHandle, expectedSize: number): Promise<void> {
    const buffer = Buffer.allocUnsafe(Math.min(COPY_BUFFER_BYTES, Math.max(expectedSize, 1)));
    let offset = 0;
    while (offset < expectedSize) {
        const requested = Math.min(buffer.byteLength, expectedSize - offset);
        const { bytesRead } = await source.read(buffer, 0, requested, offset);
        if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0 || bytesRead > requested) {
            throw new Error("Snapshot read did not make valid progress.");
        }

        let chunkOffset = 0;
        while (chunkOffset < bytesRead) {
            const { bytesWritten } = await destination.write(
                buffer,
                chunkOffset,
                bytesRead - chunkOffset,
                offset + chunkOffset
            );
            if (
                !Number.isSafeInteger(bytesWritten) ||
                bytesWritten <= 0 ||
                bytesWritten > bytesRead - chunkOffset
            ) {
                throw new Error("Snapshot write did not make valid progress.");
            }
            chunkOffset += bytesWritten;
        }
        offset += bytesRead;
    }
}

async function replaceableDestinationIdentity(destinationPath: string): Promise<PathIdentity | null> {
    try {
        const stats = await fsp.lstat(destinationPath, { bigint: true });
        assertSafeRegularFile(stats);
        return identityOf(stats);
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

async function assertDestinationUnchanged(
    destinationPath: string,
    expected: PathIdentity | null
): Promise<void> {
    try {
        const stats = await fsp.lstat(destinationPath, { bigint: true });
        assertSafeRegularFile(stats);
        if (!expected || !sameIdentity(expected, identityOf(stats))) {
            throw new Error("Snapshot destination changed identity.");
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
        throw new Error("Snapshot staging file changed identity.");
    }
}

async function assertOwnedPath(filePath: string, expected: PathIdentity, expectedSize: bigint): Promise<void> {
    const stats = await fsp.lstat(filePath, { bigint: true });
    assertSafeRegularFile(stats);
    if (!sameIdentity(expected, identityOf(stats)) || stats.size !== expectedSize) {
        throw new Error("Snapshot file changed identity.");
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

function removeScratchFileIfOwned(
    directory: ReturnType<typeof ensureOwnerOnlyDirectory>,
    fileName: string,
    expected: PathIdentity
): boolean {
    const filePath = path.join(directory.path, fileName);
    let pathStats: fs.BigIntStats;
    try {
        pathStats = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
        if (isMissing(error)) return false;
        throw error;
    }
    if (
        !pathStats.isFile() ||
        pathStats.isSymbolicLink() ||
        pathStats.nlink !== 1n ||
        !sameIdentity(expected, identityOf(pathStats))
    ) {
        return false;
    }
    return removeOwnerOnlyFile(directory, fileName);
}

function assertSafeRegularFile(stats: fs.BigIntStats): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
        throw new Error("Snapshot file is not a regular single-link file.");
    }
}

function assertDirectFileName(fileName: string): void {
    if (!fileName || fileName === "." || fileName === ".." || path.basename(fileName) !== fileName) {
        throw new Error("Snapshot name must be one direct path segment.");
    }
}

function safeFileSize(size: bigint): number {
    if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("Snapshot size is outside the supported range.");
    }
    return Number(size);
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

function publicSnapshotError(error: unknown): Error {
    if (error instanceof SourceAccessError) return error;
    if (error instanceof SnapshotOutcomeUnknownError) {
        return withSafeErrorCode(new Error(SNAPSHOT_OUTCOME_UNKNOWN_ERROR), error);
    }
    return withSafeErrorCode(new Error(SNAPSHOT_SAVE_ERROR), error);
}
