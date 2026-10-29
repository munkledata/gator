import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
// Darwin's O_NOFOLLOW_ANY rejects symlinks in every path component. Node exposes O_NOFOLLOW but
// not this macOS SDK flag, so use the documented value on Darwin (the upload-staging guard does
// the same). O_NOFOLLOW_ANY and O_NOFOLLOW cannot be combined on macOS.
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const MACOS_SYSTEM_ALIASES = new Map([
    ["/var", "/private/var"],
    ["/tmp", "/private/tmp"],
    ["/etc", "/private/etc"]
]);

interface PathIdentity {
    dev: bigint;
    ino: bigint;
}

interface FileSnapshot extends PathIdentity {
    size: bigint;
}

const OWNER_ONLY_COMMIT_OUTCOME_UNKNOWN =
    "Owner-only file commit outcome could not be confirmed.";

/** The replacement syscall ran, so callers must not assume either the old or new bytes won. */
export class OwnerOnlyCommitOutcomeUnknownError extends Error {
    constructor(cause?: unknown) {
        super(OWNER_ONLY_COMMIT_OUTCOME_UNKNOWN, { cause });
        this.name = "OwnerOnlyCommitOutcomeUnknownError";
    }
}

export interface OwnerOnlyDirectory {
    /** Absolute path after any trusted macOS system alias has been resolved once. */
    path: string;
    /** Inode identity captured after creation/correction. */
    identity: PathIdentity;
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function noFollowFlags(flags: number): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for owner-only file handling");
    }
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

function identityOf(stats: { dev: bigint; ino: bigint }): PathIdentity {
    return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function snapshotOf(stats: { dev: bigint; ino: bigint; size: bigint }): FileSnapshot {
    return { ...identityOf(stats), size: stats.size };
}

function sameSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
    return sameIdentity(left, right) && left.size === right.size;
}

function assertCurrentOwner(stats: { uid: bigint }, description: string): void {
    const euid = process.geteuid?.();
    if (euid !== undefined && stats.uid !== BigInt(euid)) {
        throw new Error(`${description} is not owned by the current user`);
    }
}

function assertDirectoryStats(stats: fs.BigIntStats, description: string): void {
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${description} is not a real directory`);
    assertCurrentOwner(stats, description);
}

function assertFileStats(stats: fs.BigIntStats, description: string): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
        throw new Error(`${description} is not a regular single-link file`);
    }
    assertCurrentOwner(stats, description);
}

function normalizeTrustedSystemAlias(requested: string): string {
    if (process.platform !== "darwin") return requested;

    for (const [alias, target] of MACOS_SYSTEM_ALIASES) {
        if (requested !== alias && !requested.startsWith(`${alias}${path.sep}`)) continue;

        const aliasStats = fs.lstatSync(alias, { bigint: true });
        if (!aliasStats.isSymbolicLink()) return requested;
        if (aliasStats.uid !== 0n) throw new Error("trusted system directory alias is not owned by root");

        const resolvedTarget = path.resolve(path.dirname(alias), fs.readlinkSync(alias));
        const targetStats = fs.lstatSync(target, { bigint: true });
        if (
            resolvedTarget !== target ||
            !targetStats.isDirectory() ||
            targetStats.isSymbolicLink() ||
            targetStats.uid !== 0n
        ) {
            throw new Error("trusted system directory alias has an unexpected target");
        }

        return `${target}${requested.slice(alias.length)}`;
    }

    return requested;
}

function directoryComponents(directoryPath: string): string[] {
    const root = path.parse(directoryPath).root;
    const relative = path.relative(root, directoryPath);
    if (!relative) return [root];

    const components: string[] = [];
    let current = root;
    for (const segment of relative.split(path.sep)) {
        current = path.join(current, segment);
        components.push(current);
    }
    return components;
}

function assertRealDirectoryComponent(componentPath: string): fs.BigIntStats {
    const stats = fs.lstatSync(componentPath, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("sensitive directory path component is not a real directory");
    }
    return stats;
}

function assertNoSymlinkDirectoryPath(directoryPath: string): void {
    for (const component of directoryComponents(directoryPath)) {
        assertRealDirectoryComponent(component);
    }
}

function createDirectoryPathWithoutSymlinks(directoryPath: string): void {
    for (const component of directoryComponents(directoryPath)) {
        try {
            assertRealDirectoryComponent(component);
            continue;
        } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error;
        }

        try {
            fs.mkdirSync(component, { mode: DIRECTORY_MODE });
        } catch (error) {
            // Another same-process writer may have created the component. The lstat below still
            // rejects a symlink or non-directory winner.
            if (!isErrno(error, "EEXIST")) throw error;
        }
        assertRealDirectoryComponent(component);
    }
}

/**
 * Create or migrate one sensitive directory, rejecting symlinks in every untrusted path component
 * and correcting its mode through an opened descriptor rather than chmodding a path.
 */
export function ensureOwnerOnlyDirectory(directoryPath: string): OwnerOnlyDirectory {
    const requested = normalizeTrustedSystemAlias(path.resolve(directoryPath));
    createDirectoryPathWithoutSymlinks(requested);

    const requestedStats = fs.lstatSync(requested, { bigint: true });
    assertDirectoryStats(requestedStats, "sensitive directory");
    const fd = fs.openSync(
        requested,
        noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
    );
    try {
        const descriptorStats = fs.fstatSync(fd, { bigint: true });
        const pathStats = fs.lstatSync(requested, { bigint: true });
        assertDirectoryStats(descriptorStats, "sensitive directory");
        assertDirectoryStats(pathStats, "sensitive directory");
        const identity = identityOf(descriptorStats);
        if (
            !sameIdentity(identity, identityOf(requestedStats)) ||
            !sameIdentity(identity, identityOf(pathStats))
        ) {
            throw new Error("sensitive directory changed identity while it was opened");
        }
        fs.fchmodSync(fd, DIRECTORY_MODE);
        assertNoSymlinkDirectoryPath(requested);
        const finalPathStats = fs.lstatSync(requested, { bigint: true });
        if (!sameIdentity(identity, identityOf(finalPathStats))) {
            throw new Error("sensitive directory changed identity while it was prepared");
        }
        return { path: requested, identity };
    } finally {
        fs.closeSync(fd);
    }
}

/** Re-open and verify that a prepared directory still names the same owner-only inode. */
export function assertOwnerOnlyDirectory(directory: OwnerOnlyDirectory): void {
    assertNoSymlinkDirectoryPath(directory.path);
    const fd = fs.openSync(
        directory.path,
        noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
    );
    try {
        const descriptorStats = fs.fstatSync(fd, { bigint: true });
        const pathStats = fs.lstatSync(directory.path, { bigint: true });
        assertDirectoryStats(descriptorStats, "sensitive directory");
        assertDirectoryStats(pathStats, "sensitive directory");
        if (
            !sameIdentity(directory.identity, identityOf(descriptorStats)) ||
            !sameIdentity(directory.identity, identityOf(pathStats))
        ) {
            throw new Error("sensitive directory changed identity");
        }
        fs.fchmodSync(fd, DIRECTORY_MODE);
        assertNoSymlinkDirectoryPath(directory.path);
        const finalPathStats = fs.lstatSync(directory.path, { bigint: true });
        if (!sameIdentity(directory.identity, identityOf(finalPathStats))) {
            throw new Error("sensitive directory changed identity while it was checked");
        }
    } finally {
        fs.closeSync(fd);
    }
}

/** Flush prior child create/remove/rename operations on the same verified directory inode. */
export function fsyncOwnerOnlyDirectory(directory: OwnerOnlyDirectory): void {
    assertOwnerOnlyDirectory(directory);
    const fd = fs.openSync(
        directory.path,
        noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
    );
    try {
        const descriptorStats = fs.fstatSync(fd, { bigint: true });
        assertDirectoryStats(descriptorStats, "sensitive directory");
        if (!sameIdentity(directory.identity, identityOf(descriptorStats))) {
            throw new Error("sensitive directory changed identity before it was flushed");
        }
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    assertOwnerOnlyDirectory(directory);
}

function childPath(directory: OwnerOnlyDirectory, fileName: string): string {
    if (!fileName || fileName === "." || fileName === ".." || path.basename(fileName) !== fileName) {
        throw new Error("sensitive file name must be one direct path segment");
    }
    return path.join(directory.path, fileName);
}

function verifyOpenedFile(
    directory: OwnerOnlyDirectory,
    fileName: string,
    fd: number
): fs.BigIntStats {
    const filePath = childPath(directory, fileName);
    const descriptorStats = fs.fstatSync(fd, { bigint: true });
    const pathStats = fs.lstatSync(filePath, { bigint: true });
    assertFileStats(descriptorStats, "sensitive file");
    assertFileStats(pathStats, "sensitive file");
    if (!sameIdentity(identityOf(descriptorStats), identityOf(pathStats))) {
        throw new Error("sensitive file changed identity while it was opened");
    }
    fs.fchmodSync(fd, FILE_MODE);
    assertOwnerOnlyDirectory(directory);
    return descriptorStats;
}

function openExisting(
    directory: OwnerOnlyDirectory,
    fileName: string,
    flags: number
): { fd: number; stats: fs.BigIntStats } {
    assertOwnerOnlyDirectory(directory);
    if (typeof fs.constants.O_NONBLOCK !== "number") {
        throw new Error("O_NONBLOCK is required for owner-only file handling");
    }
    // Opening a planted FIFO with ordinary read/write flags can block before fstat has a chance to
    // reject it. O_NONBLOCK is ignored for regular files, so verified file and stream semantics stay
    // unchanged while non-regular entries reach the descriptor checks (or fail to open) promptly.
    const fd = fs.openSync(
        childPath(directory, fileName),
        noFollowFlags(flags | fs.constants.O_NONBLOCK)
    );
    try {
        return { fd, stats: verifyOpenedFile(directory, fileName, fd) };
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function openExistingOrCreate(
    directory: OwnerOnlyDirectory,
    fileName: string,
    flags: number
): { fd: number; stats: fs.BigIntStats } {
    try {
        return openExisting(directory, fileName, flags);
    } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
    }

    assertOwnerOnlyDirectory(directory);
    let fd: number;
    try {
        fd = fs.openSync(
            childPath(directory, fileName),
            noFollowFlags(flags | fs.constants.O_CREAT | fs.constants.O_EXCL),
            FILE_MODE
        );
    } catch (error) {
        // A same-process writer may have won the create race. Re-open it through the verified
        // existing-file path; a symlink or hardlink winner is rejected there.
        if (isErrno(error, "EEXIST")) return openExisting(directory, fileName, flags);
        throw error;
    }
    try {
        return { fd, stats: verifyOpenedFile(directory, fileName, fd) };
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

/** Return a file's size while correcting it to 0600, or null when it does not exist. */
export function ownerOnlyFileSize(directory: OwnerOnlyDirectory, fileName: string): number | null {
    const stats = ownerOnlyFileStats(directory, fileName);
    return stats === null ? null : Number(stats.size);
}

/** Return verified metadata while correcting a file to 0600, or null when it does not exist. */
export function ownerOnlyFileStats(
    directory: OwnerOnlyDirectory,
    fileName: string
): fs.BigIntStats | null {
    let opened: { fd: number; stats: fs.BigIntStats };
    try {
        opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
    try {
        return opened.stats;
    } finally {
        fs.closeSync(opened.fd);
    }
}

/** Open a verified regular file for streaming, or return null when it does not exist. */
export function openOwnerOnlyFileReadStream(
    directory: OwnerOnlyDirectory,
    fileName: string
): { stream: fs.ReadStream; fd: number } | null {
    let opened: { fd: number; stats: fs.BigIntStats };
    try {
        opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
    try {
        return {
            stream: fs.createReadStream(childPath(directory, fileName), {
                fd: opened.fd,
                autoClose: true
            }),
            fd: opened.fd
        };
    } catch (error) {
        fs.closeSync(opened.fd);
        throw error;
    }
}

/**
 * Open a verified regular file read-only and return its descriptor and verified metadata, or null
 * when it does not exist. The caller owns (and must close) the descriptor.
 */
export function openOwnerOnlyFile(
    directory: OwnerOnlyDirectory,
    fileName: string
): { fd: number; stats: fs.BigIntStats } | null {
    try {
        return openExisting(directory, fileName, fs.constants.O_RDONLY);
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
}

/**
 * Open one verified file as a descriptor-backed stream bounded to its captured size. Appends after
 * admission cannot enter the stream; an empty snapshot closes its descriptor before returning.
 */
export function openOwnerOnlyFileSnapshotReadStream(
    directory: OwnerOnlyDirectory,
    fileName: string,
    maxBytes: number
): { stream: Readable; size: number } | null {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new Error("maximum snapshot size must be a non-negative safe integer");
    }
    let opened: { fd: number; stats: fs.BigIntStats };
    try {
        opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }

    if (opened.stats.size > BigInt(maxBytes)) {
        fs.closeSync(opened.fd);
        return null;
    }
    const size = Number(opened.stats.size);
    if (size === 0) {
        fs.closeSync(opened.fd);
        return { stream: Readable.from([], { objectMode: false }), size };
    }
    try {
        return {
            stream: fs.createReadStream(childPath(directory, fileName), {
                fd: opened.fd,
                autoClose: true,
                start: 0,
                end: size - 1
            }),
            size
        };
    } catch (error) {
        fs.closeSync(opened.fd);
        throw error;
    }
}

/**
 * Read from a descriptor's current position without ever retaining more than `maxBytes` of file
 * data. One extra byte may be read solely to prove that the file exceeds the limit. Unlike
 * `readFileSync(fd)`, a file that grows after its metadata was checked cannot cause an unbounded
 * allocation before the caller gets a chance to reject it.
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
    let opened: { fd: number; stats: fs.BigIntStats };
    try {
        opened = openExisting(directory, fileName, fs.constants.O_RDONLY);
    } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
    }
    try {
        return maxBytes === undefined
            ? fs.readFileSync(opened.fd)
            : readFileDescriptorBufferBounded(opened.fd, maxBytes);
    } finally {
        fs.closeSync(opened.fd);
    }
}

/** Append through a verified descriptor; a pre-existing symlink or hardlink is rejected. */
export function appendOwnerOnlyFile(
    directory: OwnerOnlyDirectory,
    fileName: string,
    contents: string | Buffer
): void {
    const opened = openExistingOrCreate(
        directory,
        fileName,
        fs.constants.O_WRONLY | fs.constants.O_APPEND
    );
    try {
        fs.writeFileSync(opened.fd, contents);
    } finally {
        fs.closeSync(opened.fd);
    }
}

function assertPinnedDirectoryDescriptor(directory: OwnerOnlyDirectory, fd: number): void {
    assertNoSymlinkDirectoryPath(directory.path);
    const descriptorStats = fs.fstatSync(fd, { bigint: true });
    const pathStats = fs.lstatSync(directory.path, { bigint: true });
    assertDirectoryStats(descriptorStats, "sensitive directory");
    assertDirectoryStats(pathStats, "sensitive directory");
    if (
        !sameIdentity(directory.identity, identityOf(descriptorStats)) ||
        !sameIdentity(directory.identity, identityOf(pathStats))
    ) {
        throw new Error("sensitive directory changed identity");
    }
}

function assertExactFileStats(
    stats: fs.BigIntStats,
    expected: FileSnapshot,
    expectedLinks: bigint
): void {
    if (!sameSnapshot(expected, snapshotOf(stats))) {
        throw new Error("sensitive file changed identity or size");
    }
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== expectedLinks) {
        throw new Error("sensitive file changed type or link count");
    }
    assertCurrentOwner(stats, "sensitive file");
    if ((stats.mode & 0o777n) !== BigInt(FILE_MODE)) {
        throw new Error("sensitive file changed permissions");
    }
}

function assertExactNamedFile(
    directory: OwnerOnlyDirectory,
    directoryFd: number,
    fileName: string,
    fd: number,
    expected: FileSnapshot
): void {
    // Compare raw metadata before doing anything that could alter a replacement. In particular,
    // this must not use ownerOnlyFileStats(), which intentionally chmods verified legacy files.
    const pathStats = fs.lstatSync(childPath(directory, fileName), { bigint: true });
    assertExactFileStats(pathStats, expected, 1n);
    const descriptorStats = fs.fstatSync(fd, { bigint: true });
    assertExactFileStats(descriptorStats, expected, 1n);
    assertPinnedDirectoryDescriptor(directory, directoryFd);
}

function assertExactUnlinkedFile(fd: number, expected: FileSnapshot): void {
    const descriptorStats = fs.fstatSync(fd, { bigint: true });
    assertExactFileStats(descriptorStats, expected, 0n);
}

function assertPathMissing(filePath: string): void {
    try {
        fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
        if (isErrno(error, "ENOENT")) return;
        throw error;
    }
    throw new Error("sensitive file path was expected to be absent");
}

function assertFinalUnchanged(
    directory: OwnerOnlyDirectory,
    directoryFd: number,
    fileName: string,
    prior: { fd: number; snapshot: FileSnapshot } | null
): void {
    if (prior === null) {
        assertPathMissing(childPath(directory, fileName));
        assertPinnedDirectoryDescriptor(directory, directoryFd);
        return;
    }
    assertExactNamedFile(directory, directoryFd, fileName, prior.fd, prior.snapshot);
}

function openPriorFinal(
    directory: OwnerOnlyDirectory,
    directoryFd: number,
    fileName: string
): { fd: number; snapshot: FileSnapshot } | null {
    assertPinnedDirectoryDescriptor(directory, directoryFd);
    const finalPath = childPath(directory, fileName);
    let initialStats: fs.BigIntStats;
    try {
        initialStats = fs.lstatSync(finalPath, { bigint: true });
    } catch (error) {
        if (isErrno(error, "ENOENT")) {
            assertPinnedDirectoryDescriptor(directory, directoryFd);
            return null;
        }
        throw error;
    }
    assertFileStats(initialStats, "sensitive file");
    const initialSnapshot = snapshotOf(initialStats);

    if (typeof fs.constants.O_NONBLOCK !== "number") {
        throw new Error("O_NONBLOCK is required for owner-only file handling");
    }
    let openedFd: number | undefined;
    try {
        // ENOENT is only an absence result above, before a final was observed. Once observed, an
        // open or post-open disappearance is an ownership race and must fail the whole operation.
        openedFd = fs.openSync(
            finalPath,
            noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
        );
        const descriptorStats = fs.fstatSync(openedFd, { bigint: true });
        const pathStats = fs.lstatSync(finalPath, { bigint: true });
        assertFileStats(descriptorStats, "sensitive file");
        assertFileStats(pathStats, "sensitive file");
        if (
            !sameSnapshot(initialSnapshot, snapshotOf(descriptorStats)) ||
            !sameSnapshot(initialSnapshot, snapshotOf(pathStats))
        ) {
            throw new Error("sensitive file changed while its prior identity was captured");
        }

        // Preserve established legacy migration, but only after the raw path and held descriptor
        // have both been proven to identify the initially observed file.
        fs.fchmodSync(openedFd, FILE_MODE);
        const snapshot = snapshotOf(descriptorStats);
        assertExactNamedFile(directory, directoryFd, fileName, openedFd, snapshot);
        const ownedFd = openedFd;
        openedFd = undefined;
        return { fd: ownedFd, snapshot };
    } catch (error) {
        if (openedFd !== undefined) {
            const ownedFd = openedFd;
            // eslint-disable-next-line no-useless-assignment -- Invalidate transferred ownership before close.
            openedFd = undefined;
            try {
                fs.closeSync(ownedFd);
            } catch {
                // Preserve the inspection error and never retry an ambiguous descriptor close.
            }
        }
        throw error;
    }
}

function pathStillNamesExactStage(
    directory: OwnerOnlyDirectory,
    directoryFd: number,
    temporaryName: string,
    expected: FileSnapshot
): boolean {
    let pathStats: fs.BigIntStats;
    try {
        pathStats = fs.lstatSync(childPath(directory, temporaryName), { bigint: true });
    } catch (error) {
        if (isErrno(error, "ENOENT")) return false;
        throw error;
    }

    // Cleanup is deliberately a predicate, not a correction path. A same-user replacement is
    // left untouched even when it is otherwise a safe-looking 0600 regular file.
    const euid = process.geteuid?.();
    if (
        !sameSnapshot(expected, snapshotOf(pathStats)) ||
        !pathStats.isFile() ||
        pathStats.isSymbolicLink() ||
        pathStats.nlink !== 1n ||
        (euid !== undefined && pathStats.uid !== BigInt(euid)) ||
        (pathStats.mode & 0o777n) !== BigInt(FILE_MODE)
    ) {
        return false;
    }
    assertPinnedDirectoryDescriptor(directory, directoryFd);
    return true;
}

function asCommitOutcomeUnknown(error: unknown): OwnerOnlyCommitOutcomeUnknownError {
    return error instanceof OwnerOnlyCommitOutcomeUnknownError
        ? error
        : new OwnerOnlyCommitOutcomeUnknownError(error);
}

/**
 * Atomically replace one direct child with a private regular file. The temporary file is exclusive
 * and random. Held file and directory descriptors prove which inode was committed before success.
 */
export function writeOwnerOnlyFileAtomic(
    directory: OwnerOnlyDirectory,
    fileName: string,
    contents: string | Buffer
): void {
    const finalPath = childPath(directory, fileName);
    let temporaryName = "";
    let temporaryPath = "";
    let directoryFd: number | undefined;
    let prior: { fd: number; snapshot: FileSnapshot } | null = null;
    let stageFd: number | undefined;
    let cleanupSnapshot: FileSnapshot | undefined;
    let stagedSnapshot: FileSnapshot | undefined;
    let commitStarted = false;
    let primaryError: unknown;

    try {
        assertOwnerOnlyDirectory(directory);
        directoryFd = fs.openSync(
            directory.path,
            noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
        );
        assertPinnedDirectoryDescriptor(directory, directoryFd);
        prior = openPriorFinal(directory, directoryFd, fileName);

        temporaryName = `.${fileName}.${process.pid}.${randomUUID()}.tmp`;
        temporaryPath = childPath(directory, temporaryName);
        if (typeof fs.constants.O_NONBLOCK !== "number") {
            throw new Error("O_NONBLOCK is required for owner-only file handling");
        }
        stageFd = fs.openSync(
            temporaryPath,
            noFollowFlags(
                fs.constants.O_WRONLY |
                    fs.constants.O_CREAT |
                    fs.constants.O_EXCL |
                    fs.constants.O_NONBLOCK
            ),
            FILE_MODE
        );
        const openedStats = fs.fstatSync(stageFd, { bigint: true });
        const openedPathStats = fs.lstatSync(temporaryPath, { bigint: true });
        assertFileStats(openedStats, "sensitive temporary file");
        assertFileStats(openedPathStats, "sensitive temporary file");
        if (!sameIdentity(identityOf(openedStats), identityOf(openedPathStats)) || openedStats.size !== 0n) {
            throw new Error("sensitive temporary file was not opened empty");
        }
        fs.fchmodSync(stageFd, FILE_MODE);
        cleanupSnapshot = snapshotOf(openedStats);
        assertExactNamedFile(directory, directoryFd, temporaryName, stageFd, cleanupSnapshot);

        fs.writeFileSync(stageFd, contents);
        const expectedSize = BigInt(
            typeof contents === "string" ? Buffer.byteLength(contents) : contents.byteLength
        );
        stagedSnapshot = { ...identityOf(openedStats), size: expectedSize };
        cleanupSnapshot = stagedSnapshot;
        assertExactNamedFile(directory, directoryFd, temporaryName, stageFd, stagedSnapshot);
        fs.fsyncSync(stageFd);
        assertExactNamedFile(directory, directoryFd, temporaryName, stageFd, stagedSnapshot);
        assertFinalUnchanged(directory, directoryFd, fileName, prior);

        // This is the external commit boundary. A rejection from renameSync cannot prove whether
        // the old or staged name won, so every error from here onward has a distinct typed result.
        commitStarted = true;
        fs.renameSync(temporaryPath, finalPath);

        assertExactNamedFile(directory, directoryFd, fileName, stageFd, stagedSnapshot);
        assertPathMissing(temporaryPath);
        if (prior !== null) assertExactUnlinkedFile(prior.fd, prior.snapshot);
        assertPinnedDirectoryDescriptor(directory, directoryFd);
        fs.fsyncSync(directoryFd);
        assertExactNamedFile(directory, directoryFd, fileName, stageFd, stagedSnapshot);
        assertPathMissing(temporaryPath);
        if (prior !== null) assertExactUnlinkedFile(prior.fd, prior.snapshot);
        assertPinnedDirectoryDescriptor(directory, directoryFd);
    } catch (error) {
        primaryError = commitStarted ? asCommitOutcomeUnknown(error) : error;
    }

    if (primaryError !== undefined && cleanupSnapshot !== undefined && directoryFd !== undefined) {
        try {
            // A failed write may have changed the size before throwing. Refresh only that mutable
            // field from the still-held exact descriptor; identity, ownership, type, link count,
            // and mode must remain the private stage we created. This lets us remove our own
            // partial write without weakening replacement detection at the pathname.
            let exactCleanupSnapshot = cleanupSnapshot;
            if (stageFd !== undefined) {
                const descriptorStats = fs.fstatSync(stageFd, { bigint: true });
                assertFileStats(descriptorStats, "sensitive temporary file");
                if (
                    !sameIdentity(cleanupSnapshot, identityOf(descriptorStats)) ||
                    (descriptorStats.mode & 0o777n) !== BigInt(FILE_MODE)
                ) {
                    throw new Error("sensitive temporary file changed before cleanup");
                }
                exactCleanupSnapshot = snapshotOf(descriptorStats);
            }
            if (pathStillNamesExactStage(directory, directoryFd, temporaryName, exactCleanupSnapshot)) {
                // One unlink attempt only. If the syscall removes the entry and then reports an
                // error, retrying could delete a later replacement at the same pathname.
                fs.unlinkSync(temporaryPath);
            }
        } catch {
            // Preserve the primary operation error. Leaving a private stage is safer than acting on
            // a pathname whose ownership cannot be re-established.
        }
    }

    const recordCloseError = (error: unknown): void => {
        if (primaryError === undefined) {
            primaryError = commitStarted ? asCommitOutcomeUnknown(error) : error;
        }
    };
    if (stageFd !== undefined) {
        const ownedFd = stageFd;
        // eslint-disable-next-line no-useless-assignment -- Invalidate transferred ownership before close.
        stageFd = undefined;
        try {
            fs.closeSync(ownedFd);
        } catch (error) {
            recordCloseError(error);
        }
    }
    if (prior !== null) {
        const ownedFd = prior.fd;
        // eslint-disable-next-line no-useless-assignment -- Invalidate transferred ownership before close.
        prior = null;
        try {
            fs.closeSync(ownedFd);
        } catch (error) {
            recordCloseError(error);
        }
    }
    if (directoryFd !== undefined) {
        const ownedFd = directoryFd;
        // eslint-disable-next-line no-useless-assignment -- Invalidate transferred ownership before close.
        directoryFd = undefined;
        try {
            fs.closeSync(ownedFd);
        } catch (error) {
            recordCloseError(error);
        }
    }
    if (primaryError !== undefined) throw primaryError;
}

/**
 * Durably create one private direct child without ever opening or replacing an existing winner.
 * A failure after creation may leave the new file behind; callers must treat it as uncommitted and
 * must not publish its name unless this function returns successfully.
 */
export function writeOwnerOnlyFileExclusive(
    directory: OwnerOnlyDirectory,
    fileName: string,
    contents: string | Buffer
): void {
    let directoryFd: number | undefined;
    let fileFd: number | undefined;
    let primaryError: unknown;

    try {
        assertOwnerOnlyDirectory(directory);
        directoryFd = fs.openSync(
            directory.path,
            noFollowFlags(fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0))
        );
        assertPinnedDirectoryDescriptor(directory, directoryFd);
        if (typeof fs.constants.O_NONBLOCK !== "number") {
            throw new Error("O_NONBLOCK is required for owner-only file handling");
        }

        fileFd = fs.openSync(
            childPath(directory, fileName),
            noFollowFlags(
                fs.constants.O_WRONLY |
                    fs.constants.O_CREAT |
                    fs.constants.O_EXCL |
                    fs.constants.O_NONBLOCK
            ),
            FILE_MODE
        );
        const openedStats = fs.fstatSync(fileFd, { bigint: true });
        const pathStats = fs.lstatSync(childPath(directory, fileName), { bigint: true });
        assertFileStats(openedStats, "exclusive sensitive file");
        assertFileStats(pathStats, "exclusive sensitive file");
        if (
            !sameIdentity(identityOf(openedStats), identityOf(pathStats)) ||
            openedStats.size !== 0n ||
            pathStats.size !== 0n
        ) {
            throw new Error("exclusive sensitive file was not created empty");
        }

        fs.fchmodSync(fileFd, FILE_MODE);
        const emptySnapshot = snapshotOf(openedStats);
        assertExactNamedFile(directory, directoryFd, fileName, fileFd, emptySnapshot);

        fs.writeFileSync(fileFd, contents);
        const expectedSize = BigInt(
            typeof contents === "string" ? Buffer.byteLength(contents) : contents.byteLength
        );
        const writtenSnapshot = { ...identityOf(openedStats), size: expectedSize };
        assertExactNamedFile(directory, directoryFd, fileName, fileFd, writtenSnapshot);
        fs.fsyncSync(fileFd);
        assertExactNamedFile(directory, directoryFd, fileName, fileFd, writtenSnapshot);
        fs.fsyncSync(directoryFd);
        assertExactNamedFile(directory, directoryFd, fileName, fileFd, writtenSnapshot);
        assertPinnedDirectoryDescriptor(directory, directoryFd);
    } catch (error) {
        // Never unlink by pathname here. The unique uncommitted file is harmless, while a failed
        // check followed by path-based cleanup could remove a same-user replacement.
        primaryError = error;
    }

    const recordCloseError = (error: unknown): void => {
        if (primaryError === undefined) primaryError = error;
    };
    if (fileFd !== undefined) {
        const ownedFd = fileFd;
        // eslint-disable-next-line no-useless-assignment -- Invalidate transferred ownership before close.
        fileFd = undefined;
        try {
            fs.closeSync(ownedFd);
        } catch (error) {
            recordCloseError(error);
        }
    }
    if (directoryFd !== undefined) {
        const ownedFd = directoryFd;
        // eslint-disable-next-line no-useless-assignment -- Invalidate transferred ownership before close.
        directoryFd = undefined;
        try {
            fs.closeSync(ownedFd);
        } catch (error) {
            recordCloseError(error);
        }
    }
    if (primaryError !== undefined) throw primaryError;
}

/** Remove a verified regular child if present. Symlinks and hardlinks are rejected, not followed. */
export function removeOwnerOnlyFile(directory: OwnerOnlyDirectory, fileName: string): boolean {
    if (ownerOnlyFileSize(directory, fileName) === null) return false;
    assertOwnerOnlyDirectory(directory);
    fs.unlinkSync(childPath(directory, fileName));
    assertOwnerOnlyDirectory(directory);
    return true;
}

/** Rename one verified regular child over another verified regular child (or an absent target). */
export function renameOwnerOnlyFile(
    directory: OwnerOnlyDirectory,
    fromName: string,
    toName: string
): void {
    if (ownerOnlyFileSize(directory, fromName) === null) throw new Error("source sensitive file is missing");
    ownerOnlyFileSize(directory, toName);
    assertOwnerOnlyDirectory(directory);
    fs.renameSync(childPath(directory, fromName), childPath(directory, toName));
    assertOwnerOnlyDirectory(directory);
    ownerOnlyFileSize(directory, toName);
}
