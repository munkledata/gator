import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type DatabaseType from "better-sqlite3";
import { AttachmentStreamer } from "../data/imessage/AttachmentStreamer";
import { copyFileStreaming } from "./ChatDbSnapshotter";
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

/**
 * Incrementally copies attachment files into `<backupRoot>/attachments/`, mirroring
 * Apple's on-disk layout under ~/Library/Messages/Attachments (guid-sharded dirs, so
 * names never collide). An attachment is copied when its guid is absent from the
 * manifest or its size changed; otherwise it is skipped. Files are never deleted from
 * the backup — it is an archive, so deleted-on-Mac attachments stay backed up.
 *
 * Path resolution goes through {@link AttachmentStreamer} to reuse its realpath
 * containment guard (a crafted filename in chat.db cannot make us copy /etc files).
 */
export class AttachmentCopier {
    readonly #db: DatabaseType.Database;
    readonly #streamer: AttachmentStreamer;
    readonly #attachmentRoot: string;

    constructor(db: DatabaseType.Database, attachmentRoot: string) {
        this.#db = db;
        // Canonicalize like AttachmentStreamer does: resolve() returns realpath'd file
        // paths (macOS: /var -> /private/var), so the root must match for path.relative.
        const resolved = path.resolve(attachmentRoot);
        let root: string;
        try {
            root = fs.realpathSync(resolved);
        } catch {
            root = resolved;
        }
        this.#attachmentRoot = root;
        this.#streamer = new AttachmentStreamer(db, attachmentRoot);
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
            const loc = this.#streamer.resolve(guid);
            if (!loc) {
                result.missing++;
                continue;
            }
            const size = (await fsp.stat(loc.path)).size;
            const rel = this.#relativePath(loc.path, guid);
            const known = manifest.attachments[guid];
            if (known && known.size === size) {
                result.skipped++;
                continue;
            }

            const dest = path.join(backupRoot, "attachments", rel);
            const partial = `${dest}.partial`;
            await copyFileStreaming(loc.path, partial);
            await fsp.rename(partial, dest);

            manifest.attachments[guid] = { path: rel, size };
            result.copied++;
            result.bytesCopied += size;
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
