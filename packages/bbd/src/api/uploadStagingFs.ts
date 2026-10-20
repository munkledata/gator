import { randomUUID } from "node:crypto";
import { constants as fsConstants, type BigIntStats, type Dir, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { abortReason, UploadFileSizeLimitError } from "./multipartUpload";

/**
 * Remove staging subdirs older than `maxAgeMs`. Pre-retirement iMessage handoffs could outlive the
 * HTTP response while imagent copied the file to MMCS, so deferred state is swept conservatively.
 */
export async function sweepOldStagingDirs(
    dir: string,
    prefix: "gator-upload-" | "gator-icon-",
    maxAgeMs: number,
    onRemoved?: (path: string) => Promise<void> | void,
    removePath?: (path: string) => Promise<void>,
    maxEntries = DEFAULT_STAGING_SWEEP_BATCH_SIZE
): Promise<{ removed: number; failed: number }> {
    const root = await prepareSecureStagingRoot(dir);
    let directory: Dir;
    try {
        directory = await fs.opendir(root.path, { bufferSize: 1 });
    } catch (error) {
        return { removed: 0, failed: isErrno(error, "ENOENT") ? 0 : 1 };
    }
    const now = Date.now();
    let removed = 0;
    let failed = 0;
    let removalLimit: number;
    try {
        removalLimit = positiveSafeInteger(maxEntries, "maxEntries");
    } catch (error) {
        await directory.close().catch(() => {});
        throw error;
    }
    const removalCandidates: SecureStagingDirectory[] = [];
    let enumerationFailed = false;
    // Inspect every owned candidate so young or malformed names at the front cannot permanently
    // hide an old directory. Defer removal until after closing the live directory cursor
    // so deleting entries cannot make iteration skip a later candidate.
    while (true) {
        let entry: Dirent | null;
        try {
            entry = await directory.read();
        } catch {
            enumerationFailed = true;
            break;
        }
        if (!entry) break;
        const name = entry.name;
        if (!name.startsWith(prefix)) continue;
        const stagingPath = path.join(root.path, name);
        try {
            const stagedDirectory = await inspectSecureStagingDirectory(root, stagingPath);
            if (now - stagedDirectory.mtimeMs <= maxAgeMs) continue;
            if (removalCandidates.length >= removalLimit) break;
            removalCandidates.push(stagedDirectory);
        } catch {
            failed += 1;
        }
    }
    try {
        await directory.close();
    } catch {
        enumerationFailed = true;
    }
    if (enumerationFailed) return { removed: 0, failed: 1 };

    // Removals remain sequential and capped. A failed removal still consumes the slot
    // selected during the scan, matching the existing per-tick attempt budget.
    for (const selectedDirectory of removalCandidates) {
        try {
            const stagedDirectory = await inspectSecureStagingDirectory(
                root,
                selectedDirectory.path,
                selectedDirectory.identity
            );
            // An active upload or retained compatibility handoff can renew the same inode while a scan is
            // still in progress. Recheck age as well as identity before deleting the selection.
            if (now - stagedDirectory.mtimeMs <= maxAgeMs) continue;
            const stagingPath = stagedDirectory.path;
            if (removePath === undefined) {
                await removeSecureStagingDirectory(root, stagedDirectory);
            } else {
                // The injected remover is a deterministic test seam. Identity checks immediately
                // before and after it still fail closed if the path or root is swapped.
                await assertSecureStagingDirectory(root, stagedDirectory);
                await removePath(stagingPath);
                await assertSecureRootIdentity(root);
            }
            await onRemoved?.(stagingPath);
            removed += 1;
        } catch {
            failed += 1;
        }
    }
    return { removed, failed };
}

/** One cleanup tick/request handles a finite number of directories without parallel removals. */
export const DEFAULT_STAGING_SWEEP_BATCH_SIZE = 64;

// Darwin's O_NOFOLLOW_ANY rejects symlinks in every path component. Node 24 exposes O_NOFOLLOW
// but not this macOS SDK flag, so use the documented numeric value on Darwin only.
const MACOS_O_NOFOLLOW_ANY = 0x20000000;

export function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

export function nonNegativeSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
    return value;
}

export function isErrno(error: unknown, code: string): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export interface StagingPathIdentity {
    readonly dev: string;
    readonly ino: string;
}

export interface SecureStagingRoot {
    readonly path: string;
    readonly identity: StagingPathIdentity;
}

export interface SecureStagingDirectory {
    readonly path: string;
    readonly identity: StagingPathIdentity;
    readonly mtimeMs: number;
    /**
     * The folder's one private regular file at the moment of this inspection, or undefined if it was
     * empty then. A snapshot: inspect again before relying on it.
     */
    readonly fileName: string | undefined;
}

export interface StagedUploadFile extends StagingPathIdentity {
    readonly size: number;
    readonly mtimeNs: string;
    readonly ctimeNs: string;
    /** Present when the default streaming writer observed every byte in order. */
    readonly sha256?: string;
}

export function noFollowFlags(flags: number): number {
    if (typeof fsConstants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for secure upload staging");
    }
    // Darwin rejects combining O_NOFOLLOW with O_NOFOLLOW_ANY (EINVAL). The latter is strictly
    // stronger and covers the final component as well; other platforms retain ordinary NOFOLLOW.
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW);
}

export function identityOf(stats: { dev: bigint | number; ino: bigint | number }): StagingPathIdentity {
    return { dev: String(stats.dev), ino: String(stats.ino) };
}

function sameIdentity(a: StagingPathIdentity, b: StagingPathIdentity): boolean {
    return a.dev === b.dev && a.ino === b.ino;
}

export function assertExpectedOwner(stats: { uid: bigint | number }, description: string): void {
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && String(stats.uid) !== String(currentUid)) {
        throw new Error(`${description} has an unexpected owner`);
    }
}

async function openVerifiedDirectory(
    directoryPath: string,
    expected?: StagingPathIdentity,
    description = "upload staging directory"
): Promise<{ handle: Awaited<ReturnType<typeof fs.open>>; identity: StagingPathIdentity; mtimeMs: number }> {
    const handle = await fs.open(directoryPath, noFollowFlags(fsConstants.O_RDONLY | fsConstants.O_DIRECTORY));
    try {
        const [descriptorStats, pathStats] = await Promise.all([
            handle.stat({ bigint: true }),
            fs.lstat(directoryPath, { bigint: true })
        ]);
        if (!descriptorStats.isDirectory() || !pathStats.isDirectory() || pathStats.isSymbolicLink()) {
            throw new Error(`${description} is not a real directory`);
        }
        assertExpectedOwner(descriptorStats, description);
        const descriptorIdentity = identityOf(descriptorStats);
        if (!sameIdentity(descriptorIdentity, identityOf(pathStats))) {
            throw new Error(`${description} changed identity while it was opened`);
        }
        if (expected && !sameIdentity(descriptorIdentity, expected)) {
            throw new Error(`${description} changed identity`);
        }
        return { handle, identity: descriptorIdentity, mtimeMs: Number(descriptorStats.mtimeMs) };
    } catch (error) {
        await handle.close().catch(() => {});
        throw error;
    }
}

/**
 * Resolve accepted parent aliases (notably macOS `/var` -> `/private/var`) once, then use the
 * canonical root for O_NOFOLLOW_ANY operations. The configured final component itself may never
 * be a symlink. Node has no openat(2), so every later path operation brackets itself with these
 * inode checks and fails closed if either the root or child identity changes.
 */
export async function prepareSecureStagingRoot(directory: string): Promise<SecureStagingRoot> {
    const requestedPath = path.resolve(directory);
    await fs.mkdir(requestedPath, { recursive: true });
    const requestedStats = await fs.lstat(requestedPath, { bigint: true });
    if (requestedStats.isSymbolicLink() || !requestedStats.isDirectory()) {
        throw new Error("configured upload staging root is not a real directory");
    }
    assertExpectedOwner(requestedStats, "configured upload staging root");
    const canonicalPath = await fs.realpath(requestedPath);
    const opened = await openVerifiedDirectory(canonicalPath, undefined, "upload staging root");
    try {
        if (!sameIdentity(opened.identity, identityOf(requestedStats))) {
            throw new Error("configured upload staging root changed while it was resolved");
        }
        return { path: canonicalPath, identity: opened.identity };
    } finally {
        await opened.handle.close();
    }
}

export async function assertSecureRootIdentity(root: SecureStagingRoot): Promise<void> {
    const opened = await openVerifiedDirectory(root.path, root.identity, "upload staging root");
    await opened.handle.close();
}

function safeChildPath(root: SecureStagingRoot, value: string): string {
    const candidate = path.resolve(value);
    if (!candidate.startsWith(`${root.path}${path.sep}`)) {
        throw new Error("staging path is outside the configured staging directory");
    }
    return candidate;
}

export async function canonicalizeDirectChildPath(value: string): Promise<string> {
    const resolved = path.resolve(value);
    const parent = await fs.realpath(path.dirname(resolved));
    return path.join(parent, path.basename(resolved));
}

async function inspectStagingContents(directoryPath: string): Promise<string | undefined> {
    const directory = await fs.opendir(directoryPath, { bufferSize: 1 });
    let firstEntry: Dirent | null = null;
    let secondEntry: Dirent | null = null;
    let readFailure: unknown;
    let readFailed = false;
    try {
        firstEntry = await directory.read();
        if (firstEntry) secondEntry = await directory.read();
    } catch (error) {
        readFailure = error;
        readFailed = true;
    }
    try {
        await directory.close();
    } catch (error) {
        if (!readFailed) throw error;
    }
    if (readFailed) throw readFailure;

    if (secondEntry) {
        throw new Error("upload staging directory contains an unexpected number of entries");
    }
    if (!firstEntry) return undefined;
    if (!firstEntry.isFile() || firstEntry.isSymbolicLink()) {
        throw new Error("upload staging directory contains a nonregular entry");
    }
    const filePath = path.join(directoryPath, firstEntry.name);
    await identifyStagedUploadFile(filePath);
    return firstEntry.name;
}

export async function inspectSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingPath: string,
    expected?: StagingPathIdentity
): Promise<SecureStagingDirectory> {
    const safePath = safeChildPath(root, stagingPath);
    await assertSecureRootIdentity(root);
    const opened = await openVerifiedDirectory(safePath, expected, "upload staging subdirectory");
    try {
        const fileName = await inspectStagingContents(safePath);
        const rechecked = await openVerifiedDirectory(safePath, opened.identity, "upload staging subdirectory");
        await rechecked.handle.close();
        await assertSecureRootIdentity(root);
        return { path: safePath, identity: opened.identity, mtimeMs: opened.mtimeMs, fileName };
    } finally {
        await opened.handle.close();
    }
}

export async function assertSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">
): Promise<void> {
    await assertSecureRootIdentity(root);
    const opened = await openVerifiedDirectory(
        safeChildPath(root, stagingDirectory.path),
        stagingDirectory.identity,
        "upload staging subdirectory"
    );
    await opened.handle.close();
    await assertSecureRootIdentity(root);
}

export async function createSecureStagingDirectory(
    root: SecureStagingRoot,
    prefix: "gator-upload-" | "gator-icon-"
): Promise<SecureStagingDirectory> {
    await assertSecureRootIdentity(root);
    const stagingPath = path.join(root.path, `${prefix}${randomUUID()}`);
    await fs.mkdir(stagingPath, { mode: 0o700 });
    const directory = await inspectSecureStagingDirectory(root, stagingPath);
    await assertSecureRootIdentity(root);
    return directory;
}

export async function removeSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">
): Promise<void> {
    const checked = await inspectSecureStagingDirectory(root, stagingDirectory.path, stagingDirectory.identity);
    await assertSecureStagingDirectory(root, stagingDirectory);
    // Delete only what that check saw: its one file, then the folder. rmdir never deletes contents, so
    // an entry added after the check makes it fail with ENOTEMPTY and the folder waits for a later try.
    // The unlink works by name, not by inode (Node has no unlinkat), so a swap in the tiny window between
    // the check and the unlink can still cost one file with that name.
    if (checked.fileName !== undefined) {
        await fs.unlink(path.join(checked.path, checked.fileName)).catch(ignoreAlreadyRemoved);
    }
    await fs.rmdir(checked.path).catch(ignoreAlreadyRemoved);
    await assertSecureRootIdentity(root);
}

/** Something already gone counts as removed, as it did with `fs.rm`'s `force: true`. */
function ignoreAlreadyRemoved(error: unknown): void {
    if (!isErrno(error, "ENOENT")) throw error;
}

export async function touchSecureStagingDirectory(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">,
    when: Date
): Promise<void> {
    await assertSecureRootIdentity(root);
    const opened = await openVerifiedDirectory(stagingDirectory.path, stagingDirectory.identity);
    try {
        await opened.handle.utimes(when, when);
        const after = identityOf(await opened.handle.stat({ bigint: true }));
        if (!sameIdentity(after, stagingDirectory.identity)) throw new Error("staging directory changed identity");
    } finally {
        await opened.handle.close();
    }
    await assertSecureRootIdentity(root);
}

export function safeStagingPath(directory: string, value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const base = path.resolve(directory);
    const candidate = path.resolve(value);
    if (path.dirname(candidate) !== base) return undefined;
    const name = path.basename(candidate);
    if (!name.startsWith("gator-upload-") && !name.startsWith("gator-icon-")) return undefined;
    return candidate;
}

export function fingerprintOf(stats: BigIntStats): StagedUploadFile {
    const size = Number(stats.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("staging file has an invalid size");
    return {
        ...identityOf(stats),
        size,
        mtimeNs: String(stats.mtimeNs),
        ctimeNs: String(stats.ctimeNs)
    };
}

export function sameFingerprint(a: StagedUploadFile, b: StagedUploadFile): boolean {
    return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export async function openVerifiedRegularFile(
    filePath: string,
    expected?: StagingPathIdentity,
    description = "upload staging file",
    accessFlags = fsConstants.O_RDONLY
): Promise<{
    handle: Awaited<ReturnType<typeof fs.open>>;
    file: StagedUploadFile;
    mode: number;
}> {
    if (typeof fsConstants.O_NONBLOCK !== "number") {
        throw new Error("O_NONBLOCK is required for secure upload staging");
    }
    const handle = await fs.open(filePath, noFollowFlags(accessFlags | fsConstants.O_NONBLOCK));
    return await verifyOpenedRegularFile(handle, filePath, expected, description);
}

async function verifyOpenedRegularFile(
    handle: Awaited<ReturnType<typeof fs.open>>,
    filePath: string,
    expected?: StagingPathIdentity,
    description = "upload staging file"
): Promise<{
    handle: Awaited<ReturnType<typeof fs.open>>;
    file: StagedUploadFile;
    mode: number;
}> {
    try {
        const [descriptorStats, pathStats] = await Promise.all([
            handle.stat({ bigint: true }),
            fs.lstat(filePath, { bigint: true })
        ]);
        if (!descriptorStats.isFile() || !pathStats.isFile() || pathStats.isSymbolicLink()) {
            throw new Error(`${description} is not a regular file`);
        }
        assertExpectedOwner(descriptorStats, description);
        const file = fingerprintOf(descriptorStats);
        if (!sameIdentity(file, identityOf(pathStats))) {
            throw new Error(`${description} changed identity while it was opened`);
        }
        if (expected && !sameIdentity(file, expected)) throw new Error(`${description} changed identity`);
        if (descriptorStats.nlink !== 1n) throw new Error(`${description} has an unexpected link count`);
        return { handle, file, mode: Number(descriptorStats.mode) };
    } catch (error) {
        await handle.close().catch(() => {});
        throw error;
    }
}

export async function identifyStagedUploadFile(
    filePath: string,
    expected?: StagingPathIdentity
): Promise<StagedUploadFile> {
    const opened = await openVerifiedRegularFile(filePath, expected);
    await opened.handle.close();
    return opened.file;
}

async function readPinnedFileBounded(
    opened: { handle: Awaited<ReturnType<typeof fs.open>>; file: StagedUploadFile },
    maxBytes: number,
    signal?: AbortSignal
): Promise<Buffer> {
    if (signal?.aborted) throw abortReason(signal);
    nonNegativeSafeInteger(maxBytes, "maxBytes");
    if (opened.file.size > maxBytes) throw new UploadFileSizeLimitError(maxBytes);
    // Allocate only the observed size plus one byte. The extra byte detects same-inode growth after
    // fstat without reserving 100 MiB for every tiny RCS upload.
    const capacity = Math.min(maxBytes + 1, opened.file.size + 1);
    const bytes = Buffer.allocUnsafe(capacity);
    let offset = 0;
    while (offset < capacity) {
        if (signal?.aborted) throw abortReason(signal);
        const result = await opened.handle.read(bytes, offset, capacity - offset, offset);
        if (signal?.aborted) throw abortReason(signal);
        if (result.bytesRead === 0) break;
        offset += result.bytesRead;
    }
    const after = fingerprintOf(await opened.handle.stat({ bigint: true }));
    if (offset !== opened.file.size || !sameFingerprint(after, opened.file)) {
        throw new Error("upload staging file changed while it was read");
    }
    return bytes.subarray(0, offset);
}

export async function readStagedUploadFile(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">,
    filePath: string,
    expectedFile: StagingPathIdentity,
    maxBytes: number,
    signal?: AbortSignal
): Promise<Buffer> {
    if (signal?.aborted) throw abortReason(signal);
    await assertSecureStagingDirectory(root, stagingDirectory);
    if (signal?.aborted) throw abortReason(signal);
    const safeFilePath = safeChildPath(root, filePath);
    if (path.dirname(safeFilePath) !== stagingDirectory.path) {
        throw new Error("staging file is outside its verified upload directory");
    }
    const opened = await openVerifiedRegularFile(safeFilePath, expectedFile);
    try {
        if (signal?.aborted) throw abortReason(signal);
        const bytes = await readPinnedFileBounded(opened, maxBytes, signal);
        if (signal?.aborted) throw abortReason(signal);
        const pathStats = await fs.lstat(safeFilePath, { bigint: true });
        if (signal?.aborted) throw abortReason(signal);
        if (!sameIdentity(opened.file, identityOf(pathStats))) {
            throw new Error("upload staging file changed identity after it was read");
        }
        await assertSecureStagingDirectory(root, stagingDirectory);
        if (signal?.aborted) throw abortReason(signal);
        return bytes;
    } finally {
        await opened.handle.close();
    }
}

export async function renameStagedUploadFile(
    root: SecureStagingRoot,
    stagingDirectory: Pick<SecureStagingDirectory, "path" | "identity">,
    sourcePath: string,
    destinationPath: string,
    expectedFile: StagingPathIdentity
): Promise<StagedUploadFile> {
    const safeSource = safeChildPath(root, sourcePath);
    const safeDestination = safeChildPath(root, destinationPath);
    if (path.dirname(safeSource) !== stagingDirectory.path || path.dirname(safeDestination) !== stagingDirectory.path) {
        throw new Error("staging rename left its verified upload directory");
    }
    await assertSecureStagingDirectory(root, stagingDirectory);
    await identifyStagedUploadFile(safeSource, expectedFile);
    await fs.rename(safeSource, safeDestination);
    const renamed = await identifyStagedUploadFile(safeDestination, expectedFile);
    await assertSecureStagingDirectory(root, stagingDirectory);
    return renamed;
}
