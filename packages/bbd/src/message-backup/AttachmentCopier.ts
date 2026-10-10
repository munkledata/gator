import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type DatabaseType from "better-sqlite3";
import {
    AttachmentStreamer,
    type OpenAttachmentLocation
} from "../data/imessage/AttachmentStreamer";
import type { BackupManifest } from "./manifest";

export interface CopyProgress {
    copied: number;
    total: number;
}

export interface CopyResult {
    copied: number;
    bytesCopied: number;
    skipped: number;
    /** Attachments in the DB whose file is gone/unresolvable (purged by iOS sync etc.). */
    missing: number;
}

export interface AttachmentCopierOptions {
    /** Narrow seam for deterministic post-open race and descriptor-lifecycle tests. */
    openAttachmentForRead?: (guid: string) => OpenAttachmentLocation | null;
    closeAttachment?: (fd: number) => void;
    /** Test seams for deterministic destination path-swap coverage. */
    beforeDestinationCommit?: (paths: AttachmentDestinationCommitPaths) => void | Promise<void>;
    afterDestinationCommit?: (paths: AttachmentDestinationCommitPaths) => void | Promise<void>;
    beforeDestinationSkipVerification?: (paths: AttachmentDestinationSkipVerificationPaths) => void | Promise<void>;
}

export interface AttachmentDestinationCommitPaths {
    temporaryPath: string;
    destinationPath: string;
}

export interface AttachmentDestinationSkipVerificationPaths {
    destinationPath: string;
}

/**
 * Incrementally copies attachment files into `<backupRoot>/attachments/`, mirroring
 * Apple's on-disk layout under ~/Library/Messages/Attachments (guid-sharded dirs, so
 * names never collide). A manifest entry is only a skip candidate: the current archive
 * path must still contain a verified regular file of the source descriptor's size, and the
 * descriptor's stable bytes must retain the digest recorded when that archive entry was copied.
 * Missing, moved, or safely wrong-sized entries are recopied. Files are never deleted
 * from the backup — it is an archive, so deleted-on-Mac attachments stay backed up.
 *
 * Source reads go through {@link AttachmentStreamer.openForRead}. Its verified descriptor and
 * fstat size remain authoritative through the copy, so a pathname replacement after validation
 * cannot redirect the backup to a different file.
 */
export class AttachmentCopier {
    readonly #db: DatabaseType.Database;
    readonly #openAttachmentForRead: (guid: string) => OpenAttachmentLocation | null;
    readonly #closeAttachment: (fd: number) => void;
    readonly #beforeDestinationCommit?: AttachmentCopierOptions["beforeDestinationCommit"];
    readonly #afterDestinationCommit?: AttachmentCopierOptions["afterDestinationCommit"];
    readonly #beforeDestinationSkipVerification?: AttachmentCopierOptions["beforeDestinationSkipVerification"];
    readonly #attachmentRoot: string;

    constructor(db: DatabaseType.Database, attachmentRoot: string, options: AttachmentCopierOptions = {}) {
        this.#db = db;
        // Canonicalize like AttachmentStreamer does: openForRead() returns realpath-resolved
        // paths (macOS: /var -> /private/var), so the root must match for path.relative.
        const resolved = path.resolve(attachmentRoot);
        let root: string;
        try {
            root = fs.realpathSync(resolved);
        } catch {
            root = resolved;
        }
        this.#attachmentRoot = root;
        // Backups are intentional archives: unlike public attachment routes, they preserve bytes
        // after a parent enters Recently Deleted (and never remove an already archived file).
        const streamer = new AttachmentStreamer(db, attachmentRoot, { includeRecoverableMessages: true });
        this.#openAttachmentForRead = options.openAttachmentForRead ?? (guid => streamer.openForRead(guid));
        this.#closeAttachment = options.closeAttachment ?? (fd => fs.closeSync(fd));
        this.#beforeDestinationCommit = options.beforeDestinationCommit;
        this.#afterDestinationCommit = options.afterDestinationCommit;
        this.#beforeDestinationSkipVerification = options.beforeDestinationSkipVerification;
    }

    /**
     * Copy every new/changed attachment. Mutates `manifest` as it goes and calls
     * `flush(manifest)` every `flushEvery` copies (and once at the end) so a mid-run
     * crash re-copies at most a small tail.
     */
    async copyNew(
        backupRoot: string,
        manifest: BackupManifest,
        opts: {
            flush?: (m: BackupManifest) => Promise<void>;
            flushEvery?: number;
            onProgress?: (p: CopyProgress) => void;
        } = {}
    ): Promise<CopyResult> {
        const flushEvery = opts.flushEvery ?? 200;
        const guids = (this.#db.prepare("SELECT guid FROM attachment ORDER BY ROWID").all() as { guid: string }[]).map(
            r => r.guid
        );

        const result: CopyResult = { copied: 0, bytesCopied: 0, skipped: 0, missing: 0 };
        let sinceFlush = 0;
        for (const guid of guids) {
            const source = this.#openAttachmentForRead(guid);
            if (!source) {
                result.missing++;
                continue;
            }

            let pendingCopy: { prepared: PreparedAttachmentCopy; rel: string } | null = null;
            let sourceOperationFailed = false;
            try {
                const rel = this.#relativePath(source.path, guid);
                const known = manifest.attachments[guid];
                const destinationRoot = path.join(backupRoot, "attachments");
                if (
                    known &&
                    known.path === rel &&
                    known.size === source.size &&
                    typeof known.sha256 === "string" &&
                    SHA256_PATTERN.test(known.sha256)
                ) {
                    const sourceSnapshot = await matchingSourceDigestSnapshot(source, known.sha256);
                    if (
                        sourceSnapshot &&
                        (await archivedAttachmentMatchesSource(
                            destinationRoot,
                            rel,
                            source.size,
                            this.#beforeDestinationSkipVerification
                        ))
                    ) {
                        assertSourceSnapshot(source, sourceSnapshot);
                        result.skipped++;
                        continue;
                    }
                }

                pendingCopy = {
                    prepared: await prepareVerifiedAttachment(source, destinationRoot, rel),
                    rel
                };
            } catch (error) {
                sourceOperationFailed = true;
                if (pendingCopy) await discardPreparedAttachment(pendingCopy.prepared);
                throw error;
            } finally {
                // Manual reads never take descriptor ownership. Close exactly once, but do not
                // replace the primary copy failure if closing also reports an error.
                try {
                    this.#closeAttachment(source.fd);
                } catch (error) {
                    if (!sourceOperationFailed) {
                        if (pendingCopy) await discardPreparedAttachment(pendingCopy.prepared);
                        // eslint-disable-next-line no-unsafe-finally -- A close error surfaces only when no primary copy failure exists.
                        throw error;
                    }
                }
            }

            if (!pendingCopy) continue;
            const { prepared, rel } = pendingCopy;
            try {
                await commitPreparedAttachment(
                    prepared,
                    this.#beforeDestinationCommit,
                    this.#afterDestinationCommit
                );
                await closePreparedAttachment(prepared);
            } catch (error) {
                await discardPreparedAttachment(prepared);
                throw error;
            }

            manifest.attachments[guid] = {
                path: rel,
                size: source.size,
                sha256: prepared.sha256
            };
            result.copied++;
            result.bytesCopied += source.size;
            opts.onProgress?.({ copied: result.copied, total: guids.length });

            if (opts.flush && ++sinceFlush >= flushEvery) {
                await opts.flush(manifest);
                sinceFlush = 0;
            }
        }
        if (opts.flush && sinceFlush > 0) await opts.flush(manifest);
        return result;
    }

    /** The file's path relative to the Attachments root; guid-prefixed fallback if outside it. */
    #relativePath(realPath: string, guid: string): string {
        const rel = path.relative(this.#attachmentRoot, realPath);
        // The streamer guarantees containment, but realpath canonicalization can make the
        // roots differ lexically (e.g. /var vs /private/var). Fall back to a per-guid dir.
        if (rel.startsWith("..") || path.isAbsolute(rel)) return path.join(guid, path.basename(realPath));
        return rel;
    }
}

const COPY_BUFFER_BYTES = 1024 * 1024;
const MACOS_O_NOFOLLOW_ANY = 0x20000000;
const DESTINATION_FILE_MODE = 0o600;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ATTACHMENT_SOURCE_CHANGED_ERROR = "Attachment changed while it was being backed up.";

interface PathIdentity {
    dev: string;
    ino: string;
}

type FileHandle = Awaited<ReturnType<typeof fsp.open>>;

interface VerifiedDirectory {
    path: string;
    identity: PathIdentity;
    handle: FileHandle;
}

interface PreparedAttachmentCopy {
    destinationPath: string;
    temporaryPath: string;
    rootPath: string;
    parentPath: string;
    identity: PathIdentity;
    rootIdentity: PathIdentity;
    parentIdentity: PathIdentity;
    sha256: string;
    destinationHandle: FileHandle;
    rootHandle: FileHandle;
    parentHandle: FileHandle;
}

function noFollowFlags(flags: number): number {
    if (typeof fs.constants.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is required for secure attachment backups.");
    }
    return flags | (process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW);
}

function identityOf(stats: { dev: bigint | number; ino: bigint | number }): PathIdentity {
    return { dev: String(stats.dev), ino: String(stats.ino) };
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function verifiedSourceStats(source: OpenAttachmentLocation): fs.BigIntStats {
    if (
        typeof process.geteuid !== "function" ||
        !Number.isSafeInteger(source.size) ||
        source.size < 0
    ) {
        throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
    }
    const stats = fs.fstatSync(source.fd, { bigint: true });
    if (
        !stats.isFile() ||
        stats.uid !== BigInt(process.geteuid()) ||
        stats.nlink !== 1n ||
        stats.size !== BigInt(source.size)
    ) {
        throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
    }
    return stats;
}

function sameSourceSnapshot(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
    return before.dev === after.dev &&
        before.ino === after.ino &&
        before.uid === after.uid &&
        before.nlink === after.nlink &&
        before.size === after.size &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs;
}

async function hashExactSourceBytes(source: OpenAttachmentLocation): Promise<string> {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(COPY_BUFFER_BYTES, Math.max(source.size, 1)));
    let offset = 0;
    while (offset < source.size) {
        const requested = Math.min(buffer.length, source.size - offset);
        const bytesRead = await readFromDescriptor(source.fd, buffer, requested, offset);
        if (bytesRead <= 0) throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
    }
    if ((await readFromDescriptor(source.fd, Buffer.alloc(1), 1, source.size)) !== 0) {
        throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
    }
    return hash.digest("hex");
}

async function matchingSourceDigestSnapshot(
    source: OpenAttachmentLocation,
    expectedDigest: string
): Promise<fs.BigIntStats | null> {
    try {
        const before = verifiedSourceStats(source);
        const digest = await hashExactSourceBytes(source);
        const after = verifiedSourceStats(source);
        if (!sameSourceSnapshot(before, after)) {
            throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
        }
        return digest === expectedDigest ? after : null;
    } catch {
        throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
    }
}

function assertSourceSnapshot(source: OpenAttachmentLocation, expected: fs.BigIntStats): void {
    try {
        if (!sameSourceSnapshot(expected, verifiedSourceStats(source))) {
            throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
        }
    } catch {
        throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
    }
}

async function openVerifiedDestinationDirectory(
    parentPath: string
): Promise<{ handle: FileHandle; identity: PathIdentity }> {
    const handle = await fsp.open(
        parentPath,
        noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
    );
    try {
        const [descriptorStats, pathStats] = await Promise.all([
            handle.stat({ bigint: true }),
            fsp.lstat(parentPath, { bigint: true })
        ]);
        if (
            !descriptorStats.isDirectory() ||
            !pathStats.isDirectory() ||
            pathStats.isSymbolicLink()
        ) {
            throw new Error("Attachment backup destination parent is not a real directory.");
        }
        const identity = identityOf(descriptorStats);
        if (!sameIdentity(identity, identityOf(pathStats))) {
            throw new Error("Attachment backup destination parent changed identity.");
        }
        return { handle, identity };
    } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
    }
}

const ARCHIVED_ATTACHMENT_VERIFICATION_ERROR =
    "Attachment backup destination could not be safely verified.";

interface RelativeDestinationParts {
    components: string[];
    fileName: string;
}

function relativeDestinationParts(relativePath: string): RelativeDestinationParts {
    if (path.isAbsolute(relativePath)) {
        throw new Error("Attachment backup destination escaped its verified root.");
    }
    const components = relativePath.split(path.sep);
    if (components.some(component => component === "" || component === "." || component === "..")) {
        throw new Error("Attachment backup destination escaped its verified root.");
    }
    const fileName = components.pop();
    if (!fileName) throw new Error("Attachment backup destination is missing a file name.");
    return { components, fileName };
}

/**
 * Treat a manifest hit as a skip only while the current archive pathname still resolves to the
 * same current-user, single-link regular file opened without following links. A safe absence or
 * size mismatch returns false so the normal prepared-copy path repairs it; unsafe or unverifiable
 * filesystem state rejects the run.
 */
async function archivedAttachmentMatchesSource(
    requestedRootPath: string,
    relativePath: string,
    sourceSize: number,
    beforeVerification?: AttachmentCopierOptions["beforeDestinationSkipVerification"]
): Promise<boolean> {
    const root = await openVerifiedDestinationRoot(requestedRootPath);
    let parent: VerifiedDirectory | undefined;
    let destinationHandle: FileHandle | undefined;
    let primaryError: unknown;
    try {
        const { components, fileName } = relativeDestinationParts(relativePath);
        parent = await openVerifiedDestinationParent(root, components);
        const destinationPath = path.join(parent.path, fileName);

        try {
            destinationHandle = await fsp.open(
                destinationPath,
                noFollowFlags(fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
            );
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                await assertVerifiedDirectory(root.handle, root.path, root.identity, "Attachment backup root");
                await assertVerifiedDirectory(
                    parent.handle,
                    parent.path,
                    parent.identity,
                    "Attachment backup destination parent"
                );
                return false;
            }
            // eslint-disable-next-line preserve-caught-error -- Keep filesystem details out of the fixed backup boundary error.
            throw new Error(ARCHIVED_ATTACHMENT_VERIFICATION_ERROR);
        }

        let identity: PathIdentity;
        try {
            identity = identityOf(await destinationHandle.stat({ bigint: true }));
        } catch {
            throw new Error(ARCHIVED_ATTACHMENT_VERIFICATION_ERROR);
        }
        await beforeVerification?.({ destinationPath });
        await assertVerifiedDirectory(root.handle, root.path, root.identity, "Attachment backup root");
        await assertVerifiedDirectory(
            parent.handle,
            parent.path,
            parent.identity,
            "Attachment backup destination parent"
        );
        const archivedSize = await verifiedArchivedAttachmentSize(destinationPath, destinationHandle, identity);
        return archivedSize === BigInt(sourceSize);
    } catch (error) {
        primaryError = error;
        throw error;
    } finally {
        let closeError: unknown;
        if (destinationHandle) {
            try {
                await destinationHandle.close();
            } catch (error) {
                closeError = error;
            }
        }
        if (parent) {
            try {
                await parent.handle.close();
            } catch (error) {
                closeError ??= error;
            }
        }
        try {
            await root.handle.close();
        } catch (error) {
            closeError ??= error;
        }
        // eslint-disable-next-line no-unsafe-finally -- A close error surfaces only when no primary verification failure exists.
        if (primaryError === undefined && closeError !== undefined) throw closeError;
    }
}

async function verifiedArchivedAttachmentSize(
    destinationPath: string,
    destinationHandle: FileHandle,
    expected: PathIdentity
): Promise<bigint> {
    if (typeof process.geteuid !== "function") {
        throw new Error(ARCHIVED_ATTACHMENT_VERIFICATION_ERROR);
    }
    try {
        const [descriptorStats, pathStats] = await Promise.all([
            destinationHandle.stat({ bigint: true }),
            fsp.lstat(destinationPath, { bigint: true })
        ]);
        const expectedOwner = BigInt(process.geteuid());
        if (
            !descriptorStats.isFile() ||
            !pathStats.isFile() ||
            pathStats.isSymbolicLink() ||
            descriptorStats.uid !== expectedOwner ||
            pathStats.uid !== expectedOwner ||
            descriptorStats.nlink !== 1n ||
            pathStats.nlink !== 1n ||
            !sameIdentity(expected, identityOf(descriptorStats)) ||
            !sameIdentity(expected, identityOf(pathStats)) ||
            descriptorStats.size !== pathStats.size
        ) {
            throw new Error(ARCHIVED_ATTACHMENT_VERIFICATION_ERROR);
        }
        return descriptorStats.size;
    } catch (error) {
        if (error instanceof Error && error.message === ARCHIVED_ATTACHMENT_VERIFICATION_ERROR) throw error;
        // eslint-disable-next-line preserve-caught-error -- Keep filesystem details out of the fixed backup boundary error.
        throw new Error(ARCHIVED_ATTACHMENT_VERIFICATION_ERROR);
    }
}

async function prepareVerifiedAttachment(
    source: OpenAttachmentLocation,
    requestedRootPath: string,
    relativePath: string
): Promise<PreparedAttachmentCopy> {
    const root = await openVerifiedDestinationRoot(requestedRootPath);
    let parent: VerifiedDirectory | undefined;
    let canonicalDestinationPath: string;
    let parentPath: string;
    let temporaryPath = "";
    let destinationHandle: FileHandle | undefined;
    let identity: PathIdentity | undefined;
    try {
        const { components, fileName } = relativeDestinationParts(relativePath);

        parent = await openVerifiedDestinationParent(root, components);
        parentPath = parent.path;

        canonicalDestinationPath = path.join(parentPath, fileName);
        temporaryPath = path.join(
            parentPath,
            `.${path.basename(canonicalDestinationPath)}.${process.pid}.${randomUUID()}.partial`
        );
        destinationHandle = await fsp.open(
            temporaryPath,
            noFollowFlags(fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL),
            DESTINATION_FILE_MODE
        );
        const descriptorStats = await destinationHandle.stat({ bigint: true });
        identity = identityOf(descriptorStats);
        await assertVerifiedRegularPath(
            temporaryPath,
            destinationHandle,
            identity,
            "Attachment backup temporary file"
        );

        const copied = await copyVerifiedAttachment(source, destinationHandle);
        if (copied.bytesRead !== source.size) throw new Error(ATTACHMENT_SOURCE_CHANGED_ERROR);
        // exFAT and FAT give a new, empty file a placeholder inode number that changes on its first
        // write. Take the identity again from our own open descriptor now that the file holds its
        // data; the next check still proves the path names that same file.
        identity = identityOf(await destinationHandle.stat({ bigint: true }));
        await assertVerifiedRegularPath(
            temporaryPath,
            destinationHandle,
            identity,
            "Attachment backup temporary file"
        );

        return {
            destinationPath: canonicalDestinationPath,
            temporaryPath,
            rootPath: root.path,
            parentPath,
            identity,
            rootIdentity: root.identity,
            parentIdentity: parent.identity,
            sha256: copied.sha256,
            destinationHandle,
            rootHandle: root.handle,
            parentHandle: parent.handle
        };
    } catch (error) {
        // Cleanup must never replace the primary copy/open error or skip descriptor closure.
        if (identity && destinationHandle) {
            // A write that failed part-way can change the placeholder inode on exFAT and FAT.
            // Refresh it from our own descriptor so the cleanup below still finds our file.
            try {
                identity = identityOf(await destinationHandle.stat({ bigint: true }));
            } catch {
                // Keep the last known identity.
            }
        }
        if (identity && temporaryPath) {
            await removePathIfIdentityMatches(temporaryPath, identity).catch(() => undefined);
        }
        if (destinationHandle) await destinationHandle.close().catch(() => undefined);
        if (parent) await parent.handle.close().catch(() => undefined);
        await root.handle.close().catch(() => undefined);
        throw error;
    }
}

async function openVerifiedDestinationRoot(
    requestedRootPath: string
): Promise<VerifiedDirectory> {
    await fsp.mkdir(requestedRootPath, { recursive: true });
    const requestedStats = await fsp.lstat(requestedRootPath, { bigint: true });
    if (!requestedStats.isDirectory() || requestedStats.isSymbolicLink()) {
        throw new Error("Attachment backup root is not a real directory.");
    }
    // macOS normally exposes /var through the /private/var alias. Resolve accepted intermediate
    // aliases once, then apply O_NOFOLLOW_ANY to the canonical root while pinning its inode.
    const rootPath = await fsp.realpath(requestedRootPath);
    const root = await openVerifiedDestinationDirectory(rootPath);
    if (!sameIdentity(root.identity, identityOf(requestedStats))) {
        await root.handle.close().catch(() => undefined);
        throw new Error("Attachment backup root changed identity.");
    }
    return { path: rootPath, ...root };
}

async function openVerifiedDestinationParent(
    root: VerifiedDirectory,
    components: string[]
): Promise<VerifiedDirectory> {
    let openedChild: VerifiedDirectory | undefined;
    try {
        for (const component of components) {
            const current = openedChild ?? root;
            await assertVerifiedDirectory(
                current.handle,
                current.path,
                current.identity,
                "Attachment backup destination ancestor"
            );
            const childPath = path.join(current.path, component);
            try {
                await fsp.mkdir(childPath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
            await assertVerifiedDirectory(
                current.handle,
                current.path,
                current.identity,
                "Attachment backup destination ancestor"
            );

            const childStats = await fsp.lstat(childPath, { bigint: true });
            if (!childStats.isDirectory() || childStats.isSymbolicLink()) {
                throw new Error("Attachment backup destination ancestor is not a real directory.");
            }
            const canonicalChildPath = await fsp.realpath(childPath);
            if (!isPathAtOrWithin(root.path, canonicalChildPath)) {
                throw new Error("Attachment backup destination escaped its verified root.");
            }
            const child = await openVerifiedDestinationDirectory(canonicalChildPath);
            if (!sameIdentity(child.identity, identityOf(childStats))) {
                await child.handle.close().catch(() => undefined);
                throw new Error("Attachment backup destination ancestor changed identity.");
            }

            const previousChild = openedChild;
            openedChild = { path: canonicalChildPath, ...child };
            if (previousChild) await previousChild.handle.close();
        }

        if (openedChild) return openedChild;
        const rootParent = await openVerifiedDestinationDirectory(root.path);
        if (!sameIdentity(root.identity, rootParent.identity)) {
            await rootParent.handle.close().catch(() => undefined);
            throw new Error("Attachment backup root changed identity.");
        }
        return { path: root.path, ...rootParent };
    } catch (error) {
        if (openedChild) await openedChild.handle.close().catch(() => undefined);
        throw error;
    }
}

function isPathAtOrWithin(rootPath: string, candidatePath: string): boolean {
    return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}${path.sep}`);
}

async function commitPreparedAttachment(
    prepared: PreparedAttachmentCopy,
    beforeCommit?: AttachmentCopierOptions["beforeDestinationCommit"],
    afterCommit?: AttachmentCopierOptions["afterDestinationCommit"]
): Promise<void> {
    const paths = {
        temporaryPath: prepared.temporaryPath,
        destinationPath: prepared.destinationPath
    };
    await beforeCommit?.(paths);
    await assertVerifiedRoot(prepared);
    await assertVerifiedParent(prepared);
    await assertVerifiedRegularPath(
        prepared.temporaryPath,
        prepared.destinationHandle,
        prepared.identity,
        "Attachment backup temporary file"
    );
    await assertReplaceableDestination(prepared.destinationPath);

    await fsp.rename(prepared.temporaryPath, prepared.destinationPath);
    await afterCommit?.(paths);

    await assertVerifiedRoot(prepared);
    await assertVerifiedParent(prepared);
    // exFAT and FAT also give an empty file a new placeholder inode number when it is renamed.
    // Take the identity again from our own open descriptor; the next check still proves the
    // destination path names that same file.
    const committedIdentity = identityOf(await prepared.destinationHandle.stat({ bigint: true }));
    await assertVerifiedRegularPath(
        prepared.destinationPath,
        prepared.destinationHandle,
        committedIdentity,
        "Committed attachment backup file"
    );
}

async function assertVerifiedRoot(prepared: PreparedAttachmentCopy): Promise<void> {
    await assertVerifiedDirectory(
        prepared.rootHandle,
        prepared.rootPath,
        prepared.rootIdentity,
        "Attachment backup root"
    );
}

async function assertVerifiedParent(prepared: PreparedAttachmentCopy): Promise<void> {
    await assertVerifiedDirectory(
        prepared.parentHandle,
        prepared.parentPath,
        prepared.parentIdentity,
        "Attachment backup destination parent"
    );
}

async function assertVerifiedDirectory(
    handle: FileHandle,
    directoryPath: string,
    expected: PathIdentity,
    description: string
): Promise<void> {
    const [descriptorStats, pathStats] = await Promise.all([
        handle.stat({ bigint: true }),
        fsp.lstat(directoryPath, { bigint: true })
    ]);
    if (
        !descriptorStats.isDirectory() ||
        !pathStats.isDirectory() ||
        pathStats.isSymbolicLink() ||
        !sameIdentity(expected, identityOf(descriptorStats)) ||
        !sameIdentity(expected, identityOf(pathStats))
    ) {
        throw new Error(`${description} changed identity.`);
    }
}

async function assertVerifiedRegularPath(
    filePath: string,
    handle: FileHandle,
    expected: PathIdentity,
    description: string
): Promise<void> {
    const [descriptorStats, pathStats] = await Promise.all([
        handle.stat({ bigint: true }),
        fsp.lstat(filePath, { bigint: true })
    ]);
    if (
        !descriptorStats.isFile() ||
        !pathStats.isFile() ||
        pathStats.isSymbolicLink() ||
        descriptorStats.nlink !== 1n ||
        pathStats.nlink !== 1n ||
        !sameIdentity(expected, identityOf(descriptorStats)) ||
        !sameIdentity(expected, identityOf(pathStats))
    ) {
        throw new Error(`${description} changed identity.`);
    }
}

async function assertReplaceableDestination(destinationPath: string): Promise<void> {
    try {
        const stats = await fsp.lstat(destinationPath, { bigint: true });
        if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
            throw new Error("Existing attachment backup destination is not a regular single-link file.");
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

async function removePathIfIdentityMatches(filePath: string, expected: PathIdentity): Promise<void> {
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
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

async function closePreparedAttachment(prepared: PreparedAttachmentCopy): Promise<void> {
    let firstError: unknown;
    try {
        await prepared.destinationHandle.close();
    } catch (error) {
        firstError = error;
    }
    try {
        await prepared.parentHandle.close();
    } catch (error) {
        firstError ??= error;
    }
    try {
        await prepared.rootHandle.close();
    } catch (error) {
        firstError ??= error;
    }
    if (firstError) throw firstError;
}

async function discardPreparedAttachment(prepared: PreparedAttachmentCopy): Promise<void> {
    await removePathIfIdentityMatches(prepared.temporaryPath, prepared.identity).catch(() => undefined);
    await closePreparedAttachment(prepared).catch(() => undefined);
}

interface CopiedAttachmentBytes {
    bytesRead: number;
    sha256: string;
}

/** Copy exactly the descriptor size while leaving source-descriptor ownership with the caller. */
async function copyVerifiedAttachment(
    source: OpenAttachmentLocation,
    destination: FileHandle
): Promise<CopiedAttachmentBytes> {
    // A manual positional loop avoids transferring the verified fd to ReadStream/pipeline:
    // Node may destroy and close an fd-backed stream after an error even when autoClose is
    // false. Reading at most the verified fstat size also excludes later appends.
    const buffer = Buffer.allocUnsafe(Math.min(COPY_BUFFER_BYTES, Math.max(source.size, 1)));
    const hash = createHash("sha256");
    let totalRead = 0;
    while (totalRead < source.size) {
        const requested = Math.min(buffer.length, source.size - totalRead);
        const bytesRead = await readFromDescriptor(source.fd, buffer, requested, totalRead);
        if (bytesRead === 0) break;

        let chunkWritten = 0;
        while (chunkWritten < bytesRead) {
            const { bytesWritten } = await destination.write(
                buffer,
                chunkWritten,
                bytesRead - chunkWritten,
                totalRead + chunkWritten
            );
            if (bytesWritten === 0) throw new Error("Unable to write the attachment snapshot.");
            chunkWritten += bytesWritten;
        }
        hash.update(buffer.subarray(0, bytesRead));
        totalRead += bytesRead;
    }
    return { bytesRead: totalRead, sha256: hash.digest("hex") };
}

function readFromDescriptor(fd: number, buffer: Buffer, length: number, position: number): Promise<number> {
    return new Promise((resolve, reject) => {
        fs.read(fd, buffer, 0, length, position, (error, bytesRead) => {
            if (error) reject(error);
            else resolve(bytesRead);
        });
    });
}
