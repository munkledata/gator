import type { AttachmentDimensions } from "../../serialize/attachmentSerializer";

const DEFAULT_MAX_CACHE_ENTRIES = 2_048;
export const ATTACHMENT_DIMENSION_HYDRATION_TIMEOUT_MS = 4_000;
const ATTACHMENT_DIMENSION_HYDRATION_TIMED_OUT = Symbol("attachment-dimension-hydration-timed-out");
const NO_ATTACHMENT_DIMENSION_FAILURE = Symbol("no-attachment-dimension-failure");

/** Resolve an attachment GUID to its on-disk path (satisfied by {@link AttachmentStreamer}). */
export interface AttachmentFileResolver {
    resolve(guid: string): { path: string; mimeType: string | null } | null;
    /** The Live Photo clip beside a still, or null (satisfied by {@link AttachmentStreamer}). */
    livePhotoClipPath?(stillPath: string): string | null;
}

/**
 * How long a still with no Live Photo clip is believed before the clip is looked for again. The
 * clip can finish downloading after the still, so "no clip" cannot be final, but looking on every
 * list would cost one stat per plain photo per list.
 */
export const LIVE_PHOTO_RECHECK_MS = 60_000;

/** A cached lookup: the still's checked path, its pixel size, and whether a clip was found. */
interface DimensionEntry {
    path: string;
    dimensions: AttachmentDimensions;
    livePhoto: boolean;
    /** When the clip was last looked for and not found (unused once one is found). */
    clipCheckedAt: number;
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
    readonly #cache = new Map<string, DimensionEntry>();
    readonly #pending = new Map<string, Promise<DimensionEntry | null>>();
    readonly #concurrency: number;
    readonly #maxCacheEntries: number;
    readonly #now: () => number;

    constructor(
        resolver: AttachmentFileResolver,
        reader: DimensionReader,
        opts?: { concurrency?: number; maxCacheEntries?: number; now?: () => number }
    ) {
        this.#resolver = resolver;
        this.#reader = reader;
        this.#now = opts?.now ?? Date.now;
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
                result.set(guid, this.#describe(cached));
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
                    if (!stopped && dims) result.set(guid, this.#describe(dims));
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

    /**
     * The wire value for one entry. The clip is looked for once, inside the single-flight read. A
     * clip, once found, stays (Messages never removes it apart from the attachment). "No clip" is
     * looked at again at most once per {@link LIVE_PHOTO_RECHECK_MS}, because the clip can finish
     * downloading after the still; that is one stat of a known path, never a database read.
     */
    #describe(entry: DimensionEntry): AttachmentDimensions {
        if (!entry.livePhoto && this.#now() - entry.clipCheckedAt >= LIVE_PHOTO_RECHECK_MS) {
            this.#checkClip(entry);
        }
        return entry.livePhoto ? { ...entry.dimensions, livePhoto: true } : entry.dimensions;
    }

    #checkClip(entry: DimensionEntry): void {
        if (!this.#resolver.livePhotoClipPath) {
            entry.clipCheckedAt = Number.POSITIVE_INFINITY; // this resolver never has clips
            return;
        }
        entry.livePhoto = this.#resolver.livePhotoClipPath(entry.path) !== null;
        entry.clipCheckedAt = this.#now();
    }

    #load(guid: string): Promise<DimensionEntry | null> {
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

    #cached(guid: string): DimensionEntry | undefined {
        const cached = this.#cache.get(guid);
        if (!cached) return undefined;
        this.#cache.delete(guid);
        this.#cache.set(guid, cached);
        return cached;
    }

    #remember(guid: string, entry: DimensionEntry): void {
        this.#cache.delete(guid);
        this.#cache.set(guid, entry);
        while (this.#cache.size > this.#maxCacheEntries) {
            const oldest = this.#cache.keys().next().value;
            if (oldest === undefined) return;
            this.#cache.delete(oldest);
        }
    }

    async #read(guid: string): Promise<DimensionEntry | null> {
        const loc = this.#resolver.resolve(guid);
        if (!loc) return null;
        const dimensions = await this.#reader.dimensions(loc.path);
        if (!dimensions) return null;
        const entry: DimensionEntry = { path: loc.path, dimensions, livePhoto: false, clipCheckedAt: 0 };
        this.#checkClip(entry);
        return entry;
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
