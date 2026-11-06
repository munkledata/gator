import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type DatabaseType from "better-sqlite3";
import { withSafeErrorCode } from "../core/safeError";
import { AttachmentStreamer, type OpenAttachmentLocation } from "../data/imessage/AttachmentStreamer";
import {
    copyExactly,
    descriptorReader,
    ensureRealDirectory,
    hashExactly,
    isMissing,
    openForRead,
    pruneStalePartials,
    withFile,
    writeFileAtomically,
    type FileHandle
} from "./destinationFs";
import type { AttachmentCopyState, BackupManifest } from "./manifest";

export interface CopyProgress {
    copied: number;
    total: number;
}

/** How old a leftover partial file must be before it is removed, and the time to measure from. */
export interface StalePartialPolicy {
    maxAgeMs: number;
    nowMs: number;
}

export interface CopyResult {
    copied: number;
    bytesCopied: number;
    skipped: number;
    /** Attachments in the DB whose file is gone/unresolvable (purged by iOS sync etc.). */
    missing: number;
}

export interface AttachmentCopierOptions {
    /** Test seams: open an attachment's verified descriptor, and close that descriptor again. */
    openAttachmentForRead?: (guid: string) => OpenAttachmentLocation | null;
    closeAttachment?: (fd: number) => void;
}

/**
 * Incrementally copies attachment files into `<backupRoot>/attachments/`, mirroring
 * Apple's on-disk layout under ~/Library/Messages/Attachments (guid-sharded dirs, so
 * names never collide). A manifest entry is only a skip candidate: the source bytes must
 * still have the recorded digest, and the archived file must still be there with the
 * source's size. Missing or wrong-sized entries are recopied. Files are never deleted
 * from the backup — it is an archive, so deleted-on-Mac attachments stay backed up.
 *
 * Source reads go through {@link AttachmentStreamer.openForRead}, whose descriptor and size
 * stay authoritative through the copy: exactly that many bytes are read from that descriptor.
 */
export class AttachmentCopier {
    readonly #db: DatabaseType.Database;
    readonly #openAttachmentForRead: (guid: string) => OpenAttachmentLocation | null;
    readonly #closeAttachment: (fd: number) => void;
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
            /** Remove partial files this old from an attachment's folder before re-copying into it. */
            stalePartials?: StalePartialPolicy;
        } = {}
    ): Promise<CopyResult> {
        const flushEvery = opts.flushEvery ?? 200;
        const guids = (this.#db.prepare("SELECT guid FROM attachment ORDER BY ROWID").all() as { guid: string }[]).map(
            r => r.guid
        );

        const result: CopyResult = { copied: 0, bytesCopied: 0, skipped: 0, missing: 0 };
        let destinationRoot: string | undefined;
        let sinceFlush = 0;
        for (const guid of guids) {
            const source = this.#openAttachmentForRead(guid);
            if (!source) {
                result.missing++;
                continue;
            }

            const rel = this.#relativePath(source.path, guid);
            let copied: string | null | undefined;
            let failure: unknown;
            try {
                destinationRoot ??= await attachmentsRootPath(backupRoot);
                copied = await backUpAttachment(
                    source,
                    destinationRoot,
                    rel,
                    manifest.attachments[guid],
                    opts.stalePartials
                );
            } catch (error) {
                failure = error;
            }
            // The streamer's descriptor is closed exactly once, and a close error never replaces
            // the copy's own error.
            try {
                this.#closeAttachment(source.fd);
            } catch (error) {
                failure ??= error;
            }
            if (failure !== undefined) throw failure;
            if (copied === null) {
                result.skipped++;
                continue;
            }

            manifest.attachments[guid] = { path: rel, size: source.size, sha256: copied };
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

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ATTACHMENT_SOURCE_CHANGED_ERROR = "Attachment changed while it was being backed up.";
const ARCHIVED_ATTACHMENT_VERIFICATION_ERROR = "Attachment backup destination could not be safely verified.";
const ROOT_ERROR = "Attachment backup root is not a real directory.";
const ANCESTOR_ERROR = "Attachment backup destination ancestor is not a real directory.";
const ESCAPED_ROOT_ERROR = "Attachment backup destination escaped its verified root.";

/**
 * The real path of `<backupRoot>/attachments`, both created when missing. The configured root may
 * pass through links or aliases such as /var -> /private/var; attachments/ itself must be a real
 * folder.
 */
async function attachmentsRootPath(backupRoot: string): Promise<string> {
    await fsp.mkdir(backupRoot, { recursive: true });
    const root = path.join(await fsp.realpath(backupRoot), "attachments");
    await ensureRealDirectory(root, ROOT_ERROR);
    return root;
}

/**
 * Skip the attachment (null) when its manifest entry still holds: same archive path and size, the
 * source bytes still have the recorded digest, and the archived file is there with that size.
 * Otherwise copy it through a partial file and return the digest of the copied bytes.
 */
async function backUpAttachment(
    source: OpenAttachmentLocation,
    destinationRoot: string,
    relativePath: string,
    known: AttachmentCopyState | undefined,
    stalePartials: StalePartialPolicy | undefined
): Promise<string | null> {
    const { components, fileName } = relativeDestinationParts(relativePath);
    if (
        known &&
        known.path === relativePath &&
        known.size === source.size &&
        typeof known.sha256 === "string" &&
        SHA256_PATTERN.test(known.sha256) &&
        (await hashExactly(descriptorReader(source.fd), source.size)) === known.sha256 &&
        (await archivedSize(path.join(destinationRoot, ...components, fileName))) === BigInt(source.size)
    ) {
        return null;
    }

    // Each folder on the way is made with a plain mkdir and must be a real folder, so a link
    // planted at any level cannot send the copy outside the root.
    let parent = destinationRoot;
    let parentExisted = true;
    for (const component of components) {
        parent = path.join(parent, component);
        parentExisted = await ensureRealDirectory(parent, ANCESTOR_ERROR);
    }
    // A copy that a crash or an unmount cut short left its partial file in this folder. Sweep only a
    // folder that was already there, so a first full backup pays nothing for it.
    if (stalePartials && parentExisted) {
        await pruneStalePartials(parent, stalePartials.maxAgeMs, stalePartials.nowMs);
    }
    return writeFileAtomically(
        parent,
        fileName,
        stage => copyExactly(descriptorReader(source.fd), stage, source.size, ATTACHMENT_SOURCE_CHANGED_ERROR),
        { syncDirectory: false }
    );
}

/**
 * The archived file's size, or null when nothing is there. Anything other than a regular file, or
 * a file that cannot be opened, fails the run with one fixed message (the raw error names the path).
 */
async function archivedSize(filePath: string): Promise<bigint | null> {
    let handle: FileHandle;
    try {
        handle = await openForRead(filePath);
    } catch (error) {
        if (isMissing(error)) return null;
        throw withSafeErrorCode(new Error(ARCHIVED_ATTACHMENT_VERIFICATION_ERROR), error);
    }
    return withFile(handle, async file => {
        const stats = await file.stat({ bigint: true });
        if (!stats.isFile()) throw new Error(ARCHIVED_ATTACHMENT_VERIFICATION_ERROR);
        return stats.size;
    });
}

/** Split the manifest's relative path into folder names and a file name, refusing anything that could leave the root. */
function relativeDestinationParts(relativePath: string): { components: string[]; fileName: string } {
    if (path.isAbsolute(relativePath)) throw new Error(ESCAPED_ROOT_ERROR);
    const components = relativePath.split(path.sep);
    if (components.some(component => component === "" || component === "." || component === "..")) {
        throw new Error(ESCAPED_ROOT_ERROR);
    }
    const fileName = components.pop();
    if (!fileName) throw new Error("Attachment backup destination is missing a file name.");
    return { components, fileName };
}
