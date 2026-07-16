import type { AttachmentDimensions } from "../../serialize/attachmentSerializer";

/** Resolve an attachment GUID to its on-disk path (satisfied by {@link AttachmentStreamer}). */
export interface AttachmentFileResolver {
    resolve(guid: string): { path: string; mimeType: string | null } | null;
}

/** Read pixel dimensions from a file (satisfied by {@link ImageProcessor}). */
export interface DimensionReader {
    dimensions(filePath: string): Promise<AttachmentDimensions | null>;
}

/**
 * Fills in image attachment pixel dimensions for the read serializers. chat.db carries no
 * width/height, so they're computed from the file bytes via `sips` (through the injected
 * {@link DimensionReader}) — but only for image MIME types, and only once per attachment: the
 * bytes behind a GUID are immutable, so results (including "couldn't read it" nulls) are cached
 * forever, keyed by GUID. Incremental sync re-requests the same attachments constantly, so after
 * the first sight of each image the steady-state cost is a Map lookup.
 *
 * Misses are resolved with bounded concurrency so a page of hundreds of image attachments doesn't
 * spawn hundreds of `sips` subprocesses at once. A missing/unreadable/guarded file resolves to
 * null (never throws), so a serialized attachment simply carries null dimensions.
 */
export class AttachmentDimensionService {
    readonly #resolver: AttachmentFileResolver;
    readonly #reader: DimensionReader;
    readonly #cache = new Map<string, AttachmentDimensions | null>();
    readonly #concurrency: number;

    constructor(resolver: AttachmentFileResolver, reader: DimensionReader, opts?: { concurrency?: number }) {
        this.#resolver = resolver;
        this.#reader = reader;
        this.#concurrency = Math.max(1, opts?.concurrency ?? 6);
    }

    /**
     * Given raw attachment rows (each with `guid` + `mime_type`), return a Map of GUID → pixel
     * dimensions for the image attachments whose files could be read. Non-images, duplicates, and
     * unreadable files are simply absent from the result (→ null dimensions on the wire).
     */
    async dimensionsFor(rows: Record<string, unknown>[]): Promise<Map<string, AttachmentDimensions>> {
        const result = new Map<string, AttachmentDimensions>();
        const misses: string[] = [];
        const seen = new Set<string>();
        for (const row of rows) {
            const guid = typeof row["guid"] === "string" ? (row["guid"] as string) : "";
            if (!guid || seen.has(guid)) continue;
            seen.add(guid);
            const mime = typeof row["mime_type"] === "string" ? (row["mime_type"] as string) : "";
            if (!mime.startsWith("image/")) continue; // images only — never open non-image files
            if (this.#cache.has(guid)) {
                const cached = this.#cache.get(guid) ?? null;
                if (cached) result.set(guid, cached);
                continue;
            }
            misses.push(guid);
        }
        await mapLimit(misses, this.#concurrency, async guid => {
            const dims = await this.#read(guid);
            this.#cache.set(guid, dims);
            if (dims) result.set(guid, dims);
        });
        return result;
    }

    async #read(guid: string): Promise<AttachmentDimensions | null> {
        const loc = this.#resolver.resolve(guid);
        if (!loc) return null;
        return this.#reader.dimensions(loc.path);
    }
}

/** Run `fn` over `items` with at most `limit` in flight at once. No external dependency. */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    if (items.length === 0) return;
    const width = Math.max(1, Math.min(limit, items.length));
    let cursor = 0;
    const workers = Array.from({ length: width }, async () => {
        while (cursor < items.length) {
            const idx = cursor++;
            await fn(items[idx]!);
        }
    });
    await Promise.all(workers);
}
