import type { AttachmentDimensions } from "../../serialize/attachmentSerializer";

const DEFAULT_MAX_CACHE_ENTRIES = 2_048;
export const ATTACHMENT_DIMENSION_HYDRATION_TIMEOUT_MS = 4_000;
const ATTACHMENT_DIMENSION_HYDRATION_TIMED_OUT = Symbol("attachment-dimension-hydration-timed-out");
const NO_ATTACHMENT_DIMENSION_FAILURE = Symbol("no-attachment-dimension-failure");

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
 * {@link DimensionReader}) — but only for image MIME types. Successful results use a bounded
 * least-recently-used cache keyed by GUID because the bytes behind a GUID are immutable. Missing or
 * unreadable files are retried on later requests so an attachment that arrives after its message can
 * recover. Incremental sync re-requests recently successful attachments without reopening them.
 *
 * Misses are resolved with bounded concurrency so a page of hundreds of image attachments doesn't
 * spawn hundreds of `sips` subprocesses at once. The production reader returns null for a
 * missing/unreadable/guarded file, so a serialized attachment simply carries null dimensions;
 * unexpected injected failures retain their existing rejection behavior. Concurrent lookup attempts
 * for the same GUID share one Promise. An attempt that reaches the GUID after settlement may retry.
 */
export class AttachmentDimensionService {
    readonly #resolver: AttachmentFileResolver;
    readonly #reader: DimensionReader;
    readonly #cache = new Map<string, AttachmentDimensions>();
    readonly #pending = new Map<string, Promise<AttachmentDimensions | null>>();
    readonly #concurrency: number;
    readonly #maxCacheEntries: number;

    constructor(
        resolver: AttachmentFileResolver,
        reader: DimensionReader,
        opts?: { concurrency?: number; maxCacheEntries?: number }
    ) {
        this.#resolver = resolver;
        this.#reader = reader;
        this.#concurrency = Math.max(1, opts?.concurrency ?? 6);
        const maxCacheEntries = opts?.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
        this.#maxCacheEntries = Number.isSafeInteger(maxCacheEntries) && maxCacheEntries > 0
            ? maxCacheEntries
            : DEFAULT_MAX_CACHE_ENTRIES;
    }

    /**
     * Given raw attachment rows (each with `guid` + `mime_type`), return a Map of GUID → pixel
     * dimensions for the image attachments whose files could be read. Non-images, duplicates, and
     * unreadable or caller-timed-out files are simply absent from the result (→ null dimensions on
     * the wire). A caller deadline never cancels or releases the exact-GUID physical single-flight;
     * late settlement still owns cache publication and pending-entry cleanup.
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
            const cached = this.#cached(guid);
            if (cached) {
                result.set(guid, cached);
                continue;
            }
            misses.push(guid);
        }
        if (misses.length === 0) return result;

        let stopped = false;
        let firstFailure: unknown = NO_ATTACHMENT_DIMENSION_FAILURE;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<typeof ATTACHMENT_DIMENSION_HYDRATION_TIMED_OUT>(resolve => {
            const timer = setTimeout(
                () => resolve(ATTACHMENT_DIMENSION_HYDRATION_TIMED_OUT),
                ATTACHMENT_DIMENSION_HYDRATION_TIMEOUT_MS
            );
            timer.unref?.();
            timeoutId = timer;
        });
        try {
            await mapLimit(misses, this.#concurrency, async guid => {
                if (stopped) return;
                try {
                    const dims = await Promise.race([this.#load(guid), timeout]);
                    if (dims === ATTACHMENT_DIMENSION_HYDRATION_TIMED_OUT) {
                        stopped = true;
                        return;
                    }
                    if (!stopped && dims) result.set(guid, dims);
                } catch (error) {
                    if (firstFailure === NO_ATTACHMENT_DIMENSION_FAILURE) firstFailure = error;
                    stopped = true;
                }
            });
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
        }
        if (firstFailure !== NO_ATTACHMENT_DIMENSION_FAILURE) {
            throw firstFailure;
        }
        return result;
    }

    #load(guid: string): Promise<AttachmentDimensions | null> {
        const cached = this.#cached(guid);
        if (cached) return Promise.resolve(cached);

        const existing = this.#pending.get(guid);
        if (existing) return existing;

        const pending = Promise.resolve()
            .then(() => this.#read(guid))
            .then(dims => {
                if (dims) this.#remember(guid, dims);
                return dims;
            })
            .finally(() => {
                if (this.#pending.get(guid) === pending) this.#pending.delete(guid);
            });
        this.#pending.set(guid, pending);
        return pending;
    }

    #cached(guid: string): AttachmentDimensions | undefined {
        const cached = this.#cache.get(guid);
        if (!cached) return undefined;
        this.#cache.delete(guid);
        this.#cache.set(guid, cached);
        return cached;
    }

    #remember(guid: string, dimensions: AttachmentDimensions): void {
        this.#cache.delete(guid);
        this.#cache.set(guid, dimensions);
        while (this.#cache.size > this.#maxCacheEntries) {
            const oldest = this.#cache.keys().next().value;
            if (oldest === undefined) return;
            this.#cache.delete(oldest);
        }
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
