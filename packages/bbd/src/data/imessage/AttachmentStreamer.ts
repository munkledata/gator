import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type DatabaseType from "better-sqlite3";
import { hasMessageAttachmentIdentity, hasRecoverableMessageIdentity, introspectTable } from "./schema";

// Darwin's O_NOFOLLOW_ANY rejects symlinks in every path component. Node exposes only
// O_NOFOLLOW, which protects the final component, so use the macOS SDK value already reviewed in
// ownerOnlyFs/attachmentUploadRoutes. macOS rejects combining O_NOFOLLOW_ANY with O_NOFOLLOW.
const MACOS_O_NOFOLLOW_ANY = 0x20000000;

/** How a Live Photo's motion clip is described: Messages stores it as a QuickTime movie. */
export const LIVE_PHOTO_CLIP_MIME_TYPE = "video/quicktime";

export interface AttachmentLocation {
    path: string;
    mimeType: string | null;
    transferName: string | null;
    /** Apple's type identifier, when this chat.db has the column (voice messages: CAF). */
    uti?: string | null;
}

/** An HTTP attachment opened once and verified before any response consumes it. */
export interface OpenAttachmentLocation extends AttachmentLocation {
    fd: number;
    size: number;
}

/** Narrow filesystem seam used to exercise races at the actual open boundary. */
export interface AttachmentStreamerOptions {
    openFileForRead?: (filePath: string, flags: number) => number;
    /** Archive-only policy: retain attachments whose sole parent is in Recently Deleted. */
    includeRecoverableMessages?: boolean;
}

/**
 * Resolves an attachment GUID to its on-disk file path for streaming.
 *
 * Security: the path comes from `attachment.filename` in Apple's DB. Even though
 * that's normally trustworthy, we resolve it and require it to live **under the
 * Attachments root** — a path-traversal guard so a crafted/compromised chat.db can't
 * make the server stream arbitrary files (e.g. /etc/passwd).
 */
export class AttachmentStreamer {
    readonly #db: DatabaseType.Database;
    readonly #root: string;
    readonly #openFileForRead: (filePath: string, flags: number) => number;
    readonly #hasRecoverableMessageJoin: boolean;
    readonly #hasUti: boolean;

    constructor(
        db: DatabaseType.Database,
        attachmentRoot: string = path.join(os.homedir(), "Library", "Messages", "Attachments"),
        options: AttachmentStreamerOptions = {}
    ) {
        this.#db = db;
        this.#openFileForRead = options.openFileForRead ?? ((filePath, flags) => fs.openSync(filePath, flags));
        this.#hasRecoverableMessageJoin =
            options.includeRecoverableMessages !== true &&
            hasRecoverableMessageIdentity(db) &&
            hasMessageAttachmentIdentity(db);
        this.#hasUti = introspectTable(db, "attachment").has("uti");
        // Canonicalize the root through realpath so the post-symlink containment check
        // below compares like-for-like (e.g. on macOS the temp/Messages dir may itself be a
        // symlink — /var -> /private/var — and a resolved file path would otherwise never
        // appear "under" a lexically-resolved root). Fall back to the lexical resolve if the
        // root doesn't exist yet (fresh machine before any attachment lands).
        const resolved = path.resolve(attachmentRoot);
        try {
            this.#root = fs.realpathSync(resolved);
        } catch {
            this.#root = resolved;
        }
    }

    resolve(guid: string): AttachmentLocation | null {
        const visibility = this.#hasRecoverableMessageJoin
            ? ` AND (` +
              `NOT EXISTS (` +
              `SELECT 1 FROM message_attachment_join any_maj ` +
              `WHERE any_maj.attachment_id = attachment.ROWID` +
              `) OR EXISTS (` +
              `SELECT 1 FROM message_attachment_join visible_maj ` +
              `WHERE visible_maj.attachment_id = attachment.ROWID AND NOT EXISTS (` +
              `SELECT 1 FROM chat_recoverable_message_join crmj ` +
              `WHERE crmj.message_id = visible_maj.message_id` +
              `)` +
              `))`
            : "";
        const row = this.#db
            .prepare(
                `SELECT filename, mime_type, transfer_name${this.#hasUti ? ", uti" : ""} FROM attachment ` +
                `WHERE guid = @guid${visibility} LIMIT 1`
            )
            .get({ guid }) as
            { filename?: unknown; mime_type?: unknown; transfer_name?: unknown; uti?: unknown } | undefined;
        if (!row || typeof row.filename !== "string" || row.filename.length === 0) return null;

        let filePath = row.filename;
        if (filePath.startsWith("~")) filePath = path.join(os.homedir(), filePath.slice(1));
        filePath = path.resolve(filePath);

        // Path-traversal guard. A lexical `startsWith(root)` check is NOT enough: it constrains
        // only the path as written, but `statSync`/`createReadStream` follow symlinks, so a
        // symlink that lives inside the root yet points its target outside it would slip past a
        // lexical-only guard. Resolve the path through realpath (which collapses `..` AND follows
        // symlinks) and assert the REAL path is contained in the (also-canonical) root. realpathSync
        // throws on a missing file or a dangling symlink — treat that as not found.
        let real: string;
        try {
            real = fs.realpathSync(filePath);
        } catch {
            return null;
        }
        if (real !== this.#root && !real.startsWith(this.#root + path.sep)) return null;

        let stat: fs.Stats;
        try {
            stat = fs.statSync(real);
        } catch {
            return null;
        }
        if (!stat.isFile()) return null;

        return {
            path: real,
            mimeType: typeof row.mime_type === "string" ? row.mime_type : null,
            transferName: typeof row.transfer_name === "string" ? row.transfer_name : null,
            uti: typeof row.uti === "string" ? row.uti : null
        };
    }

    /**
     * Open the resolved attachment once for descriptor-owned reads. The returned descriptor,
     * rather than the pathname, remains the authority for HTTP streaming and backup copying.
     */
    openForRead(guid: string): OpenAttachmentLocation | null {
        return this.#openVerified(this.resolve(guid));
    }

    /**
     * The motion clip of a Live Photo. Messages stores it as a file beside the still, with the
     * same base name and a ".MOV" extension, and gives it no attachment row of its own, so the
     * still's GUID is the only handle. Returns the clip's checked real path, or null when the
     * still has none. The clip passes the same containment check as any attachment.
     */
    livePhotoClipPath(stillPath: string): string | null {
        const parsed = path.parse(stillPath);
        if (parsed.ext.toLowerCase() === ".mov" || parsed.name.length === 0) return null;
        const candidate = path.join(parsed.dir, `${parsed.name}.MOV`);
        let real: string;
        try {
            // Most stills have no clip, and this runs for each one on every attachment list, so the
            // common "no such file" answer must not cost a thrown error.
            if (!fs.statSync(candidate, { throwIfNoEntry: false })) return null;
            real = fs.realpathSync(candidate);
        } catch {
            return null;
        }
        if (real === stillPath || !real.startsWith(this.#root + path.sep)) return null;
        try {
            return fs.statSync(real).isFile() ? real : null;
        } catch {
            return null;
        }
    }

    /** Resolve a still image's Live Photo clip, described as the QuickTime movie it is. */
    resolveLivePhoto(guid: string): AttachmentLocation | null {
        const still = this.resolve(guid);
        if (!still || !(still.mimeType ?? "").toLowerCase().startsWith("image/")) return null;
        const clip = this.livePhotoClipPath(still.path);
        if (!clip) return null;
        const stillName = still.transferName ? path.parse(still.transferName).name : "";
        return {
            path: clip,
            mimeType: LIVE_PHOTO_CLIP_MIME_TYPE,
            transferName: `${stillName || path.parse(clip).name}.MOV`,
            uti: "com.apple.quicktime-movie"
        };
    }

    /** Open a still's Live Photo clip once, with the same descriptor checks as {@link openForRead}. */
    openLivePhotoForRead(guid: string): OpenAttachmentLocation | null {
        return this.#openVerified(this.resolveLivePhoto(guid));
    }

    #openVerified(location: AttachmentLocation | null): OpenAttachmentLocation | null {
        if (!location || typeof process.geteuid !== "function") return null;

        const noFollow = process.platform === "darwin" ? MACOS_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW;
        const nonBlocking = fs.constants.O_NONBLOCK;
        if (!Number.isInteger(noFollow) || noFollow === 0 || !Number.isInteger(nonBlocking) || nonBlocking === 0) {
            return null;
        }

        let fd: number | null = null;
        try {
            const expectedOwner = BigInt(process.geteuid());
            const before = fs.lstatSync(location.path, { bigint: true });
            if (!isSafeAttachmentFile(before, expectedOwner)) return null;

            fd = this.#openFileForRead(location.path, fs.constants.O_RDONLY | noFollow | nonBlocking);
            const opened = fs.fstatSync(fd, { bigint: true });
            if (!isSafeAttachmentFile(opened, expectedOwner) || !sameFile(before, opened)) return null;

            // Re-read the name after open so a final-component swap cannot make validation describe
            // one inode while the response consumes another. Later swaps are harmless to the fd.
            const after = fs.lstatSync(location.path, { bigint: true });
            if (!isSafeAttachmentFile(after, expectedOwner) || !sameFile(opened, after)) return null;

            const size = Number(opened.size);
            if (!Number.isSafeInteger(size) || size < 0) return null;

            const result = { ...location, fd, size };
            fd = null;
            return result;
        } catch {
            return null;
        } finally {
            if (fd !== null) closeQuietly(fd);
        }
    }
}

function isSafeAttachmentFile(stats: fs.BigIntStats, expectedOwner: bigint): boolean {
    return stats.isFile() && stats.uid === expectedOwner && stats.nlink === 1n;
}

function sameFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function closeQuietly(fd: number): void {
    try {
        fs.closeSync(fd);
    } catch {
        // The caller receives only verified, live descriptors; rejected candidates stay concealed.
    }
}
