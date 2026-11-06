import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * File helpers shared by the message-backup writers that save files on the backup destination:
 * the manifest writer (manifest.ts), the conversation export (ConversationExporter.ts), the chat.db
 * snapshot (ChatDbSnapshotter.ts) and the attachment copier (AttachmentCopier.ts).
 *
 * Every writer follows the same rules. It opens files without following symbolic links, creates
 * each new file as a random, exclusive `.<name>.<pid>.<uuid>.partial` file in the final folder with
 * mode 0600, writes it completely, fsyncs it, closes it and renames it over the final name, which
 * must be empty or hold a regular file. A failure before the rename leaves the final name untouched
 * and removes the partial file. The backup runs as the owner in the owner's own folders, so nothing
 * here re-checks a file's identity between system calls: another process of the same user is not
 * something these writers defend against.
 *
 * Keep calling the filesystem through the default `fsp` import and the FileHandle it returns: the
 * backup tests inject failures by replacing properties on those objects (for example fsp.rename
 * and a handle's sync).
 */

export type FileHandle = Awaited<ReturnType<typeof fsp.open>>;

const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const FILE_MODE = 0o600;
const COPY_BUFFER_BYTES = 1024 * 1024;
const DIRECT_CHILD_ERROR = "Backup file name must be one direct child.";
const NOT_REPLACEABLE_ERROR = "Backup destination holds something other than a regular file.";
const NO_PROGRESS_ERROR = "Backup write did not make valid progress.";

/**
 * Add the open flag that refuses symbolic links: O_NOFOLLOW_ANY on macOS (a link anywhere in the
 * path) and O_NOFOLLOW elsewhere (a link as the last part of the path). Throws when this platform
 * has no O_NOFOLLOW.
 */
export function noFollowFlags(flags: number): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") throw new Error("No-follow file opens are unavailable.");
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

/** True when a filesystem call failed because the path does not exist (ENOENT). */
export function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Throw unless `name` is one plain file name: no folder parts, not "." or "..". */
export function assertDirectChildName(name: string): void {
    if (!name || name === "." || name === ".." || path.basename(name) !== name) throw new Error(DIRECT_CHILD_ERROR);
}

/** The random, exclusive name a writer stages `targetName` under, directly inside the final folder. */
export function partialName(targetName: string): string {
    return `.${targetName}.${process.pid}.${randomUUID()}.partial`;
}

/** Matches the names partialName() produces, and nothing else. */
const PARTIAL_NAME_PATTERN = /^\..+\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.partial$/;

/**
 * Remove the partial files older than `maxAgeMs` from one folder (not its subfolders) and return
 * how many went. A partial file is what a crash, a sleep or an unmount in the middle of a write
 * leaves behind; nothing ever renames it, so it would hold its space forever. A younger one may
 * belong to a write still in progress and stays. Only regular files are removed (lstat, so a link
 * is never followed). Best effort: a folder that cannot be listed or a file that cannot be removed
 * is skipped, never reported as a backup failure.
 */
export async function pruneStalePartials(directoryPath: string, maxAgeMs: number, nowMs: number): Promise<number> {
    let names: string[];
    try {
        names = await fsp.readdir(directoryPath);
    } catch {
        return 0;
    }
    let removed = 0;
    for (const name of names) {
        if (!PARTIAL_NAME_PATTERN.test(name)) continue;
        const filePath = path.join(directoryPath, name);
        try {
            const stats = await fsp.lstat(filePath);
            if (!stats.isFile() || nowMs - stats.mtimeMs < maxAgeMs) continue;
            await fsp.unlink(filePath);
            removed++;
        } catch {
            // Gone already, or not removable: the next run tries again.
        }
    }
    return removed;
}

/**
 * Open an existing file for reading without following links. O_NONBLOCK, so that a FIFO planted
 * at the name cannot block the open; it has no effect on a regular file.
 */
export function openForRead(filePath: string): Promise<FileHandle> {
    return fsp.open(filePath, noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
}

/** Create a new file for writing: nothing may exist at the name yet, no links are followed, mode 0600. */
export function openNewFile(filePath: string): Promise<FileHandle> {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
    return fsp.open(filePath, noFollowFlags(flags), FILE_MODE);
}

/** Remove `filePath`, ignoring every error: cleanup after a failure that is already being reported. */
export async function removeQuietly(filePath: string): Promise<void> {
    await fsp.unlink(filePath).catch(() => undefined);
}

/**
 * Run `body` with an open file and close the file afterwards. A failure to close is reported only
 * when `body` itself succeeded; otherwise `body`'s error is the one the caller gets.
 */
export async function withFile<T>(handle: FileHandle, body: (handle: FileHandle) => Promise<T>): Promise<T> {
    let result: T;
    try {
        result = await body(handle);
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
    await handle.close();
    return result;
}

/**
 * Make sure `directoryPath` is a real folder, creating it when it is missing, and throw `error`
 * when something else is there. lstat reports a symbolic link as a link, never as the folder it
 * points to, so a link planted where a backup folder belongs is refused. Returns true when the
 * folder was already there.
 */
export async function ensureRealDirectory(directoryPath: string, error: string): Promise<boolean> {
    let existed = false;
    try {
        await fsp.mkdir(directoryPath);
    } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
        existed = true;
    }
    if (!(await fsp.lstat(directoryPath)).isDirectory()) throw new Error(error);
    return existed;
}

/** Write all of `bytes` at offset 0, repeating short writes until every byte is written. */
export function writeComplete(handle: FileHandle, bytes: Buffer): Promise<void> {
    return writeChunk(handle, bytes, bytes.byteLength, 0);
}

/** Reads up to `length` bytes at `position` into the start of `buffer` and returns how many were read. */
export type ChunkReader = (buffer: Buffer, length: number, position: number) => Promise<number>;

/** A reader over an open file (the snapshot's local copy, a saved conversation file). */
export function handleReader(handle: FileHandle): ChunkReader {
    return async (buffer, length, position) => (await handle.read(buffer, 0, length, position)).bytesRead;
}

/** A reader over a raw descriptor (the attachment streamer's verified descriptor). */
export function descriptorReader(fd: number): ChunkReader {
    return (buffer, length, position) =>
        new Promise((resolve, reject) => {
            fs.read(fd, buffer, 0, length, position, (error, bytesRead) =>
                error ? reject(error) : resolve(bytesRead)
            );
        });
}

/**
 * Copy exactly `size` bytes from `read` into `destination` and return their SHA-256 digest. The
 * source ending early throws `shortReadError`; bytes past `size` are never read.
 */
export async function copyExactly(
    read: ChunkReader,
    destination: FileHandle,
    size: number,
    shortReadError: string
): Promise<string> {
    const hash = createHash("sha256");
    const complete = await forEachChunk(read, size, async (chunk, position) => {
        await writeChunk(destination, chunk, chunk.byteLength, position);
        hash.update(chunk);
    });
    if (!complete) throw new Error(shortReadError);
    return hash.digest("hex");
}

/** The SHA-256 digest of exactly the first `size` bytes from `read`, or null when the file ends before that. */
export async function hashExactly(read: ChunkReader, size: number): Promise<string | null> {
    const hash = createHash("sha256");
    const complete = await forEachChunk(read, size, chunk => {
        hash.update(chunk);
    });
    return complete ? hash.digest("hex") : null;
}

/** Thrown by writeFileAtomically when the rename or the folder's fsync after it fails: the new file may or may not be at its final name. */
export class WriteOutcomeUnknownError extends Error {}

export interface AtomicWriteOptions {
    /**
     * fsync the folder after the rename, so the new name survives a power loss too. On by default;
     * the attachment copier turns it off, one folder fsync per attachment being slow on a share.
     */
    syncDirectory?: boolean;
}

/**
 * Save a file as `targetName` inside `directoryPath`, by the rules at the top of this file: `fill`
 * writes the content into the open partial file, and its result is returned once the file is at its
 * final name. A failure before the rename is thrown as it is; a failed rename, or a failed folder
 * fsync after it, is thrown as WriteOutcomeUnknownError.
 */
export async function writeFileAtomically<T>(
    directoryPath: string,
    targetName: string,
    fill: (stage: FileHandle) => Promise<T>,
    options: AtomicWriteOptions = {}
): Promise<T> {
    assertDirectChildName(targetName);
    const targetPath = path.join(directoryPath, targetName);
    const stagePath = path.join(directoryPath, partialName(targetName));
    const directory =
        options.syncDirectory === false
            ? undefined
            : await fsp.open(directoryPath, noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_DIRECTORY));
    let stage: FileHandle | undefined;
    let renamed = false;
    try {
        await assertReplaceableTarget(targetPath);
        stage = await openNewFile(stagePath);
        const result = await fill(stage);
        await stage.sync();
        const filled = stage;
        stage = undefined;
        await filled.close();
        try {
            await fsp.rename(stagePath, targetPath);
        } catch {
            throw new WriteOutcomeUnknownError();
        }
        renamed = true;
        if (directory) {
            try {
                await directory.sync();
            } catch {
                throw new WriteOutcomeUnknownError();
            }
        }
        return result;
    } finally {
        // Only a failed write has anything to clean up, and its failure is the error the caller
        // gets, so errors while cleaning up are ignored.
        if (stage) await stage.close().catch(() => undefined);
        if (!renamed) await removeQuietly(stagePath);
        await directory?.close().catch(() => undefined);
    }
}

/** Throw unless `targetPath` is empty or holds a regular file: a link, folder or FIFO there is never replaced. */
async function assertReplaceableTarget(targetPath: string): Promise<void> {
    let stats: fs.Stats;
    try {
        stats = await fsp.lstat(targetPath);
    } catch (error) {
        if (isMissing(error)) return;
        throw error;
    }
    if (!stats.isFile()) throw new Error(NOT_REPLACEABLE_ERROR);
}

/** Write `length` bytes of `buffer` at `position`, repeating short writes. */
async function writeChunk(handle: FileHandle, buffer: Buffer, length: number, position: number): Promise<void> {
    let written = 0;
    while (written < length) {
        const { bytesWritten } = await handle.write(buffer, written, length - written, position + written);
        if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > length - written) {
            throw new Error(NO_PROGRESS_ERROR);
        }
        written += bytesWritten;
    }
}

/**
 * Read exactly the first `size` bytes from `read` in chunks of at most 1 MiB and hand each to
 * `onChunk` with its position. Returns false when the file ends before `size`.
 */
async function forEachChunk(
    read: ChunkReader,
    size: number,
    onChunk: (chunk: Buffer, position: number) => Promise<void> | void
): Promise<boolean> {
    const buffer = Buffer.allocUnsafe(Math.min(COPY_BUFFER_BYTES, Math.max(size, 1)));
    let offset = 0;
    while (offset < size) {
        const bytesRead = await read(buffer, Math.min(buffer.byteLength, size - offset), offset);
        if (bytesRead <= 0) return false;
        await onChunk(buffer.subarray(0, bytesRead), offset);
        offset += bytesRead;
    }
    return true;
}
