import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

/**
 * Owner-only files and directories: modes 0600/0700, O_NOFOLLOW opens, one fstat after each open
 * to confirm a regular file, exclusive creates, fsync where data matters, and rename for atomic
 * replacement. The daemon runs as the owner's user and another process of that user is not treated
 * as an attacker, so nothing here re-verifies inode identity between system calls.
 */

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
// O_NONBLOCK keeps a planted FIFO from blocking the open before fstat can reject it; regular files
// ignore it.
const EXISTING_FLAGS = fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const CREATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
// macOS ships these root-owned symlinks; resolve them once so the real-directory walk accepts them.
const MACOS_SYSTEM_ALIASES: ReadonlyArray<readonly [string, string]> = [
    ["/var", "/private/var"],
    ["/tmp", "/private/tmp"],
    ["/etc", "/private/etc"]
];

/** The replacement syscall ran, so callers must not assume either the old or new bytes won. */
export class OwnerOnlyCommitOutcomeUnknownError extends Error {
    constructor(cause?: unknown) {
        super("Owner-only file commit outcome could not be confirmed.", { cause });
        this.name = "OwnerOnlyCommitOutcomeUnknownError";
    }
}

export interface OwnerOnlyDirectory {
    /** Absolute path after any macOS system alias has been resolved once. */
    path: string;
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function resolveSystemAlias(requested: string): string {
    if (process.platform !== "darwin") return requested;
    for (const [alias, target] of MACOS_SYSTEM_ALIASES) {
        if (requested !== alias && !requested.startsWith(`${alias}${path.sep}`)) continue;
        return fs.lstatSync(alias).isSymbolicLink() ? `${target}${requested.slice(alias.length)}` : requested;
    }
    return requested;
}

function childPath(directory: OwnerOnlyDirectory, fileName: string): string {
    if (!fileName || fileName === "." || fileName === ".." || path.basename(fileName) !== fileName) {
        throw new Error("sensitive file name must be one direct path segment");
    }
    return path.join(directory.path, fileName);
}

function assertRegularFile(stats: fs.BigIntStats): void {
    if (!stats.isFile() || stats.nlink !== 1n) throw new Error("sensitive file is not a regular single-link file");
}

/** Open a directory without following a symlink, confirm it is one, and correct its mode to 0700. */
function openDirectory(directoryPath: string): number {
    const fd = fs.openSync(directoryPath, DIRECTORY_FLAGS);
    try {
        const stats = fs.fstatSync(fd, { bigint: true });
        if (!stats.isDirectory()) throw new Error("sensitive directory is not a real directory");
        if ((stats.mode & 0o777n) !== BigInt(DIRECTORY_MODE)) fs.fchmodSync(fd, DIRECTORY_MODE);
        return fd;
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

/**
 * The one fstat after an open: a regular single-link file, corrected to 0600. Null when the file
 * was unlinked between the open and this fstat: SQLite removes its WAL, SHM and journal companions
 * while another Gator process may just have opened one, and such a file is simply gone.
 */
function verifyOpenedFile(fd: number): fs.BigIntStats | null {
    const stats = fs.fstatSync(fd, { bigint: true });
    if (stats.isFile() && stats.nlink === 0n) return null;
    assertRegularFile(stats);
    if ((stats.mode & 0o777n) !== BigInt(FILE_MODE)) fs.fchmodSync(fd, FILE_MODE);
    return stats;
}

/** Open an existing child without following a symlink, or return null when it does not exist. */
function openExisting(
    directory: OwnerOnlyDirectory,
    fileName: string,
    flags: number
): { fd: number; stats: fs.BigIntStats } | null {
    let fd: number;
    try {
        fd = fs.openSync(childPath(directory, fileName), flags | EXISTING_FLAGS);
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
    let stats: fs.BigIntStats | null;
    try {
        stats = verifyOpenedFile(fd);
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
    if (stats === null) {
        fs.closeSync(fd);
        return null;
    }
    return { fd, stats };
}

/**
 * lstat one child without opening it: null when absent (or, as above, when no links are left), an
 * error unless it is a regular single-link file.
 */
function statRegularChild(filePath: string): fs.BigIntStats | null {
    let stats: fs.BigIntStats;
    try {
        stats = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
    if (stats.isFile() && stats.nlink === 0n) return null;
    assertRegularFile(stats);
    return stats;
}

/** Set the exact mode (the create mode is subject to umask), write everything, and flush it to disk. */
function writeAndFlush(fd: number, contents: string | Buffer): void {
    fs.fchmodSync(fd, FILE_MODE);
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
}

function unlinkQuietly(filePath: string): void {
    try {
        fs.unlinkSync(filePath);
    } catch {
        // Best effort: a leftover private temporary file is harmless.
    }
}

/** Create a 0700 directory and any missing parents, refusing a symlink in any path component. */
export function ensureOwnerOnlyDirectory(directoryPath: string): OwnerOnlyDirectory {
    const requested = resolveSystemAlias(path.resolve(directoryPath));
    const root = path.parse(requested).root;
    let current = root;
    for (const segment of path.relative(root, requested).split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        try {
            fs.mkdirSync(current, { mode: DIRECTORY_MODE });
        } catch (error) {
            if (!isErrno(error, "EEXIST")) throw error;
        }
        if (!fs.lstatSync(current).isDirectory()) {
            throw new Error("sensitive directory path component is not a real directory");
        }
    }
    const directory = { path: requested };
    assertOwnerOnlyDirectory(directory);
    return directory;
}

/** Confirm a prepared directory is still a real directory and correct its mode to 0700. */
export function assertOwnerOnlyDirectory(directory: OwnerOnlyDirectory): void {
    fs.closeSync(openDirectory(directory.path));
}

/** Flush prior child create, remove, and rename operations on the directory. */
export function fsyncOwnerOnlyDirectory(directory: OwnerOnlyDirectory): void {
    const fd = openDirectory(directory.path);
    try {
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

/** Return a file's size while correcting it to 0600, or null when it does not exist. */
export function ownerOnlyFileSize(directory: OwnerOnlyDirectory, fileName: string): number | null {
    const stats = ownerOnlyFileStats(directory, fileName);
    return stats === null ? null : Number(stats.size);
}

/** Return verified metadata while correcting a file to 0600, or null when it does not exist. */
export function ownerOnlyFileStats(directory: OwnerOnlyDirectory, fileName: string): fs.BigIntStats | null {
    const opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    if (opened === null) return null;
    fs.closeSync(opened.fd);
    return opened.stats;
}

/** Open a verified regular file for streaming, or return null when it does not exist. */
export function openOwnerOnlyFileReadStream(
    directory: OwnerOnlyDirectory,
    fileName: string
): { stream: fs.ReadStream; fd: number } | null {
    const opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    if (opened === null) return null;
    const stream = fs.createReadStream(childPath(directory, fileName), { fd: opened.fd, autoClose: true });
    return { stream, fd: opened.fd };
}

/**
 * Open a verified regular file read-only and return its descriptor and metadata, or null when it
 * does not exist. The caller owns (and must close) the descriptor.
 */
export function openOwnerOnlyFile(
    directory: OwnerOnlyDirectory,
    fileName: string
): { fd: number; stats: fs.BigIntStats } | null {
    return openExisting(directory, fileName, fs.constants.O_RDONLY);
}

/**
 * Open one verified file as a descriptor-backed stream bounded to the size seen at open, or return
 * null when it is absent or larger than `maxBytes`. An empty file closes its descriptor before
 * returning.
 */
export function openOwnerOnlyFileSnapshotReadStream(
    directory: OwnerOnlyDirectory,
    fileName: string,
    maxBytes: number
): { stream: Readable; size: number } | null {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new Error("maximum snapshot size must be a non-negative safe integer");
    }
    const opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    if (opened === null) return null;
    if (opened.stats.size > BigInt(maxBytes)) {
        fs.closeSync(opened.fd);
        return null;
    }
    const size = Number(opened.stats.size);
    if (size === 0) {
        fs.closeSync(opened.fd);
        return { stream: Readable.from([], { objectMode: false }), size };
    }
    const stream = fs.createReadStream(childPath(directory, fileName), {
        fd: opened.fd,
        autoClose: true,
        start: 0,
        end: size - 1
    });
    return { stream, size };
}

/**
 * Read from a descriptor's current position without ever retaining more than `maxBytes` of file
 * data. One extra byte may be read solely to prove that the file exceeds the limit, so a file that
 * grows after its metadata was checked cannot cause an unbounded allocation.
 */
export function readFileDescriptorBufferBounded(fd: number, maxBytes: number): Buffer {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new Error("maximum file size must be a non-negative safe integer");
    }

    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
        const readSize = Math.min(64 * 1024, maxBytes - total + 1);
        const chunk = Buffer.allocUnsafe(readSize);
        const bytesRead = fs.readSync(fd, chunk, 0, readSize, null);
        if (bytesRead === 0) return Buffer.concat(chunks, total);

        total += bytesRead;
        if (total > maxBytes) throw new Error("file is too large");
        // Copy only the bytes returned. A short read must not retain the unused backing allocation.
        chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
}

/** Read an existing owner-only UTF-8 file, or return null when it does not exist. */
export function readOwnerOnlyFile(directory: OwnerOnlyDirectory, fileName: string): string | null {
    return readOwnerOnlyFileBuffer(directory, fileName)?.toString("utf8") ?? null;
}

/** Read an existing owner-only binary file, optionally bounded, or return null when it is absent. */
export function readOwnerOnlyFileBuffer(
    directory: OwnerOnlyDirectory,
    fileName: string,
    maxBytes?: number
): Buffer | null {
    const opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    if (opened === null) return null;
    try {
        return maxBytes === undefined
            ? fs.readFileSync(opened.fd)
            : readFileDescriptorBufferBounded(opened.fd, maxBytes);
    } finally {
        fs.closeSync(opened.fd);
    }
}

/** Append to a private file, creating it when absent; a symlink, hardlink, or special file is rejected. */
export function appendOwnerOnlyFile(directory: OwnerOnlyDirectory, fileName: string, contents: string | Buffer): void {
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | EXISTING_FLAGS;
    const fd = fs.openSync(childPath(directory, fileName), flags, FILE_MODE);
    try {
        if (verifyOpenedFile(fd) === null) throw new Error("sensitive file was removed while it was opened");
        fs.writeFileSync(fd, contents);
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * Atomically replace one direct child with a private regular file: write and flush a random
 * exclusive temporary file, rename it over the target, then flush the directory. Any failure from
 * the rename onward is reported as OwnerOnlyCommitOutcomeUnknownError because either name may have
 * won. An existing target must itself be a regular single-link file.
 */
export function writeOwnerOnlyFileAtomic(
    directory: OwnerOnlyDirectory,
    fileName: string,
    contents: string | Buffer
): void {
    const finalPath = childPath(directory, fileName);
    statRegularChild(finalPath);
    const temporaryPath = childPath(directory, `.${fileName}.${process.pid}.${randomUUID()}.tmp`);
    const fd = fs.openSync(temporaryPath, CREATE_FLAGS, FILE_MODE);
    try {
        try {
            writeAndFlush(fd, contents);
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        unlinkQuietly(temporaryPath);
        throw error;
    }
    try {
        fs.renameSync(temporaryPath, finalPath);
        fsyncOwnerOnlyDirectory(directory);
    } catch (error) {
        unlinkQuietly(temporaryPath);
        throw new OwnerOnlyCommitOutcomeUnknownError(error);
    }
}

/**
 * Durably create one private direct child, failing when the name already exists (a symlink there
 * counts as existing and is never followed). A failure after creation removes the new file again.
 */
export function writeOwnerOnlyFileExclusive(
    directory: OwnerOnlyDirectory,
    fileName: string,
    contents: string | Buffer
): void {
    const filePath = childPath(directory, fileName);
    const fd = fs.openSync(filePath, CREATE_FLAGS, FILE_MODE);
    try {
        try {
            writeAndFlush(fd, contents);
        } finally {
            fs.closeSync(fd);
        }
        fsyncOwnerOnlyDirectory(directory);
    } catch (error) {
        unlinkQuietly(filePath);
        throw error;
    }
}

/** Remove a regular child if present. A symlink, hardlink, or special file is rejected, not removed. */
export function removeOwnerOnlyFile(directory: OwnerOnlyDirectory, fileName: string): boolean {
    const filePath = childPath(directory, fileName);
    if (statRegularChild(filePath) === null) return false;
    fs.unlinkSync(filePath);
    return true;
}

/** Rename one regular child over another regular child (or an absent target). */
export function renameOwnerOnlyFile(directory: OwnerOnlyDirectory, fromName: string, toName: string): void {
    const fromPath = childPath(directory, fromName);
    if (statRegularChild(fromPath) === null) throw new Error("source sensitive file is missing");
    const toPath = childPath(directory, toName);
    statRegularChild(toPath);
    fs.renameSync(fromPath, toPath);
}
