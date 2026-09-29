import fs, { type ReadStream } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { StoredRcsAttachment } from "./RcsCacheStore";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { isRcsProviderEpoch, RCS_PROVIDER_EPOCH_HEADER } from "./rcsProviderIdentity";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    fsyncOwnerOnlyDirectory,
    openOwnerOnlyFileReadStream,
    ownerOnlyFileStats,
    removeOwnerOnlyFile,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";

/** The narrow sidecar surface the cache needs to fetch decrypted media bytes (fakeable in tests). */
export interface RcsMediaSource {
    baseUrl(): string;
    readonly secret: string;
}

export interface RcsMediaCacheDeps {
    /** On-disk byte cache dir (decrypted media, keyed by a hash of message + media identity). */
    cacheDir: string;
    /** The loopback sidecar that decrypts + serves the raw bytes. */
    sidecar: RcsMediaSource;
    /** Look up the stored attachment (with its merged decryptionKey) by its exact owner + media ID. */
    lookup: (messageId: string, mediaID: string) => StoredRcsAttachment | undefined;
    logger: Logger;
    /** Injectable for tests; defaults to the global fetch. */
    fetchImpl?: typeof fetch;
    /** Soft cap for the on-disk cache; oldest files are pruned past it. Default 1 GiB. */
    maxBytes?: number;
    /** Maximum safe regular files retained in the cache. Default 10,000. */
    maxFiles?: number;
    /** Last-access age for decrypted media. Default 30 days. */
    maxAgeMs?: number;
    /** Max concurrent eager prefetch fetches. Default 3. */
    maxConcurrentPrefetch?: number;
    /** Per-download hard timeout. Default {@link MEDIA_FETCH_TIMEOUT_MS}; tests shorten it. */
    fetchTimeoutMs?: number;
    /** Maximum successful sidecar response body. Default 100 MiB, matching the RCS raw-media limit. */
    maxResponseBytes?: number;
    /** Finite stop bound for aborted fetch/write/finalizer work. Default 5 seconds. */
    shutdownDrainTimeoutMs?: number;
    /** Injectable clock (ms) for deterministic tests; defaults to Date.now. */
    now?: () => number;
}

export interface RcsMediaCacheInfo {
    count: number;
    size: number;
}

export interface RcsMediaCacheClearResult {
    removed: number;
    bytesFreed: number;
    remaining: RcsMediaCacheInfo;
}

export interface RcsMediaRetentionResult {
    ageRemoved: number;
    countRemoved: number;
    byteQuotaRemoved: number;
    removed: number;
    bytesFreed: number;
    unsafeSkipped: number;
    remainingFiles: number;
    remainingBytes: number;
    failed: boolean;
}

export type RcsMediaCacheReadResult =
    | { source: "memory"; bytes: Buffer; signal: AbortSignal }
    | { source: "disk"; stream: ReadStream; fd: number; size: number; signal: AbortSignal };

interface PrefetchJob {
    messageId: string;
    mediaID: string;
    cacheKey: string;
    providerEpoch?: string;
    generation: MediaFetchGeneration;
    started: boolean;
}

interface MediaFetchGeneration {
    controller: AbortController;
}

interface MediaFetchFlight {
    generation: MediaFetchGeneration;
    promise: Promise<Buffer | null>;
}

const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
const DEFAULT_MAX_FILES = 10_000;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 100 * 1024 * 1024;
// A normal 100 MiB fetch delivered in 16 KiB chunks uses about 6,400 iterations. Keep ample
// compatibility headroom while preventing byte-at-a-time streams from monopolizing the loop.
const MAX_BOUNDED_RESPONSE_CHUNKS = 16_384;
const PRUNE_EVERY_WRITES = 20;
const MEDIA_SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
const MEDIA_SHUTDOWN_INCOMPLETE_MESSAGE = "RCS media cache shutdown did not complete";

interface RetainedMediaFile {
    name: string;
    size: bigint;
    mtime: bigint;
}

const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function exactPublicInteger(value: bigint): number {
    if (value < 0n || value > MAX_SAFE_INTEGER_BIGINT) {
        throw new RangeError("RCS media accounting exceeds JavaScript's exact integer range");
    }
    return Number(value);
}

/**
 * Hard cap on one media download from the sidecar.
 *
 * Much larger than the backfill page cap (35s) because this really does stream bytes — a
 * video over a slow link legitimately takes minutes, and cutting it off would turn a slow
 * attachment into a permanently broken one. But NOT unbounded: `#runPrefetch` holds one of
 * only {@link RcsMediaCacheDeps.maxConcurrentPrefetch} (default 3) slots for the whole
 * await, so three wedged downloads would stall every later prefetch for the life of the
 * process — the same shape of silent, permanent stall as the backfill guard above.
 */
const MEDIA_FETCH_TIMEOUT_MS = 10 * 60_000;

function cancelResponseBody(body: ReadableStream<Uint8Array> | null | undefined): void {
    try {
        void body?.cancel().catch(() => undefined);
    } catch {
        // Cancellation is best-effort; the request deadline remains active.
    }
}

function declaredContentLength(value: string | null): number | undefined {
    if (value === null) return undefined;
    const normalized = value.trim();
    if (!/^(0|[1-9][0-9]*)$/u.test(normalized)) return undefined;
    const parsed = Number(normalized);
    return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

async function readResponseBodyBounded(response: Response, maxBytes: number): Promise<Buffer | null> {
    const declaredBytes = declaredContentLength(response.headers.get("content-length"));
    if (declaredBytes !== undefined && declaredBytes > maxBytes) {
        cancelResponseBody(response.body);
        return null;
    }

    const body = response.body;
    if (!body) return Buffer.alloc(0);
    const reader = body.getReader();
    const initialCapacity = Math.min(maxBytes, Math.max(1, Math.min(declaredBytes ?? 64 * 1024, 64 * 1024)));
    let bytes = Buffer.alloc(initialCapacity);
    let length = 0;
    let chunksRead = 0;

    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) return bytes.subarray(0, length);
            if (chunk.value.byteLength === 0 || chunksRead >= MAX_BOUNDED_RESPONSE_CHUNKS) {
                try {
                    void reader.cancel().catch(() => undefined);
                } catch {
                    // Cancellation is best-effort; the invalid response remains unavailable.
                }
                return null;
            }
            chunksRead += 1;
            const nextLength = length + chunk.value.byteLength;
            if (nextLength > maxBytes) {
                try {
                    void reader.cancel().catch(() => undefined);
                } catch {
                    // Cancellation is best-effort; the request deadline remains active.
                }
                return null;
            }
            if (nextLength > bytes.byteLength) {
                const capacity = Math.min(maxBytes, Math.max(nextLength, bytes.byteLength * 2));
                const grown = Buffer.alloc(capacity);
                bytes.copy(grown, 0, 0, length);
                bytes = grown;
            }
            Buffer.from(chunk.value.buffer, chunk.value.byteOffset, chunk.value.byteLength).copy(bytes, length);
            length = nextLength;
        }
    } finally {
        try {
            reader.releaseLock();
        } catch {
            // The response deadline still owns a nonstandard reader that refuses lock release.
        }
    }
}

/**
 * The RCS media byte cache: decrypt-once-then-serve-from-disk. Fills either LAZILY (the download
 * route, on first view) or EAGERLY (the listener, the moment an attachment arrives WITH its key) so
 * a picture is captured while it is still fetchable from Google — before the media/session can
 * expire — instead of only when someone happens to open the chat. Bounded by a size cap (oldest
 * files evicted; a served file is touched so eviction is LRU-ish). The exact `(messageId, mediaID)`
 * pair is HASHED into the filename (neither value is ever a path component) so two messages that
 * reuse one provider media ID cannot share decrypted bytes. The decryptionKey is NEVER logged.
 */
export class RcsMediaCache {
    readonly #deps: RcsMediaCacheDeps;
    readonly #directory: OwnerOnlyDirectory;
    readonly #fetch: typeof fetch;
    readonly #maxBytes: number;
    readonly #maxFiles: number;
    readonly #maxAgeMs: number;
    readonly #maxConcurrent: number;
    readonly #fetchTimeoutMs: number;
    readonly #maxResponseBytes: number;
    readonly #shutdownDrainTimeoutMs: number;
    readonly #now: () => number;
    /** One queued/active eager owner per exact message/media pair and generation. */
    readonly #inflight = new Map<string, PrefetchJob>();
    /** Lazy and eager callers share one physical fetch/write for an exact pair in this generation. */
    readonly #fetches = new Map<string, MediaFetchFlight>();
    /** Every physical fetch/write and eager finalizer, including work from retired generations. */
    readonly #ownedTasks = new Set<Promise<unknown>>();
    #queue: PrefetchJob[] = [];
    #active = 0;
    #generation: MediaFetchGeneration = { controller: new AbortController() };
    #writesSincePrune = 0;
    #accepting = true;
    #stopPromise: Promise<void> | null = null;

    constructor(deps: RcsMediaCacheDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? globalThis.fetch;
        this.#maxBytes = positiveSafeInteger(deps.maxBytes ?? DEFAULT_MAX_BYTES, "maxBytes");
        this.#maxFiles = positiveSafeInteger(deps.maxFiles ?? DEFAULT_MAX_FILES, "maxFiles");
        this.#maxAgeMs = positiveSafeInteger(deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS, "maxAgeMs");
        this.#maxConcurrent = deps.maxConcurrentPrefetch ?? 3;
        this.#fetchTimeoutMs = deps.fetchTimeoutMs ?? MEDIA_FETCH_TIMEOUT_MS;
        this.#maxResponseBytes = positiveSafeInteger(
            deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
            "maxResponseBytes"
        );
        if (this.#maxResponseBytes > DEFAULT_MAX_RESPONSE_BYTES) {
            throw new RangeError(`maxResponseBytes must not exceed ${DEFAULT_MAX_RESPONSE_BYTES}`);
        }
        this.#shutdownDrainTimeoutMs = positiveSafeInteger(
            deps.shutdownDrainTimeoutMs ?? MEDIA_SHUTDOWN_DRAIN_TIMEOUT_MS,
            "shutdownDrainTimeoutMs"
        );
        this.#now = deps.now ?? Date.now;
        this.#directory = ensureOwnerOnlyDirectory(deps.cacheDir);
        // Migrate legacy cache entries lazily and independently. An unsafe entry is ignored rather
        // than making the optional media cache prevent daemon startup; every read/write path below
        // still rejects it before use.
        this.#visitEntries(entry => {
            if (!entry.isFile()) return;
            try {
                ownerOnlyFileStats(this.#directory, entry.name);
            } catch (error) {
                this.#deps.logger.debug(`rcs media cache: ignored unsafe entry; ${formatSafeErrorMetadata(error)}`);
            }
        });
    }

    /** Traversal-safe cache path for an exact attachment owner pair (sha256, never either raw id). */
    fileFor(messageId: string, mediaID: string): string {
        return path.join(this.#directory.path, this.#fileNameFor(messageId, mediaID));
    }

    isCached(messageId: string, mediaID: string): boolean {
        try {
            const stats = ownerOnlyFileStats(this.#directory, this.#fileNameFor(messageId, mediaID));
            return stats !== null && stats.size <= BigInt(this.#maxResponseBytes);
        } catch (error) {
            this.#deps.logger.debug(`rcs media cache: ignored unsafe entry; ${formatSafeErrorMetadata(error)}`);
            return false;
        }
    }

    /** Current persisted media count and bytes. Temporary writes are excluded. */
    info(): RcsMediaCacheInfo {
        let count = 0n;
        let size = 0n;
        this.#visitEntries(entry => {
            if (!entry.isFile() || entry.name.endsWith(".tmp")) return;
            try {
                const stat = ownerOnlyFileStats(this.#directory, entry.name);
                if (!stat) return;
                count += 1n;
                size += stat.size;
            } catch (error) {
                this.#deps.logger.debug(`rcs media cache: ignored unsafe entry; ${formatSafeErrorMetadata(error)}`);
            }
        });
        return {
            count: exactPublicInteger(count),
            size: exactPublicInteger(size)
        };
    }

    /**
     * Revoke queued/in-flight reads and writes without deleting already-cached bytes. Phone-epoch
     * admission uses this synchronously whenever its gate closes, so an old request cannot finish
     * into a closed or newly paired namespace while later same-phone verification may reuse disk.
     */
    revoke(): void {
        if (!this.#accepting) return;
        this.#revokeCurrentGeneration();
    }

    /**
     * Delete the actual on-disk media cache. Entries that disappear concurrently are harmless;
     * any other unlink failure is surfaced so the dashboard cannot claim a successful clear. The
     * generation change revokes queued and in-flight fetch authority: work admitted before this
     * clear cannot newly serve decrypted bytes or repopulate the cache after clear reports success.
     */
    clear(): RcsMediaCacheClearResult {
        if (!this.#accepting) {
            throw new Error("RCS media cache is stopping");
        }
        this.#revokeCurrentGeneration();
        this.#writesSincePrune = 0;

        let removed = 0n;
        let bytesFreed = 0n;
        const names: string[] = [];
        this.#visitEntries(entry => {
            if (entry.isFile()) names.push(entry.name);
        });
        for (const name of names) {
            const stat = ownerOnlyFileStats(this.#directory, name);
            if (!stat) continue;
            if (removeOwnerOnlyFile(this.#directory, name)) {
                removed += 1n;
                bytesFreed += stat.size;
            }
        }
        // A phone-epoch reset may publish its replacement database marker immediately after this
        // returns. Flush even an apparently empty retry so a prior unlink whose flush failed cannot be
        // reordered behind that marker across a crash and resurrect another phone's decrypted bytes.
        fsyncOwnerOnlyDirectory(this.#directory);
        const remaining = this.info();
        return {
            removed: exactPublicInteger(removed),
            bytesFreed: exactPublicInteger(bytesFreed),
            remaining
        };
    }

    #revokeCurrentGeneration(): void {
        const retiredGeneration = this.#generation;
        this.#generation = { controller: new AbortController() };
        for (const job of this.#queue) {
            if (this.#inflight.get(job.cacheKey) === job) {
                this.#inflight.delete(job.cacheKey);
            }
        }
        this.#queue = [];
        try {
            retiredGeneration.controller.abort();
        } catch {
            // Logical authority was already revoked by the generation change.
        }
    }

    /**
     * Ensure a stored attachment's bytes are available to the caller. A hit opens the file before
     * returning its stream, so a concurrent clear can unlink the cache entry without creating a
     * hit-to-open race. A miss returns and persists fetched bytes only while the exact generation
     * that admitted it remains current and unrevoked. Unavailable or revoked media returns null.
     */
    async ensureCached(att: StoredRcsAttachment, providerEpoch?: string): Promise<RcsMediaCacheReadResult | null> {
        if (!this.#accepting) return null;
        const generation = this.#generation;
        const fileName = this.#fileNameFor(att.messageId, att.mediaID);
        const cachedFile = this.#openCachedFile(fileName, generation);
        if (cachedFile) {
            return {
                source: "disk",
                ...cachedFile,
                signal: generation.controller.signal
            };
        }

        const bytes = await this.#fetchAndCache(att, generation, providerEpoch);
        if (!bytes || generation !== this.#generation || generation.controller.signal.aborted) return null;
        return { source: "memory", bytes, signal: generation.controller.signal };
    }

    /**
     * EAGER prefetch by exact message/media pair — fire-and-forget, queued at
     * {@link maxConcurrentPrefetch}. No-ops when already cached / in flight / keyless (a keyless
     * attachment is re-tried on the later frame that carries its key). Best-effort: failures are
     * logged at debug and the lazy path still works.
     */
    prefetch(messageId: string, mediaID: string, providerEpoch?: string): void {
        if (!this.#accepting) return;
        const generation = this.#generation;
        const cacheKey = this.#fileNameFor(messageId, mediaID);
        if (
            !messageId ||
            !mediaID ||
            this.#inflight.get(cacheKey)?.generation === generation ||
            this.#fetches.get(cacheKey)?.generation === generation ||
            this.isCached(messageId, mediaID)
        )
            return;
        const att = this.#deps.lookup(messageId, mediaID);
        if (!att || att.messageId !== messageId || att.mediaID !== mediaID || !att.decryptionKey) {
            return; // missing/mismatched ownership or no key yet
        }
        const job: PrefetchJob = {
            messageId,
            mediaID,
            cacheKey,
            providerEpoch,
            generation,
            started: false
        };
        this.#inflight.set(cacheKey, job);
        this.#queue.push(job);
        this.#pump();
    }

    #pump(): void {
        if (!this.#accepting) return;
        while (this.#active < this.#maxConcurrent && this.#queue.length > 0) {
            const job = this.#queue.shift()!;
            job.started = true;
            this.#active += 1;
            const finalizer = this.#runPrefetch(job).finally(() => {
                this.#active -= 1;
                if (this.#inflight.get(job.cacheKey) === job) {
                    this.#inflight.delete(job.cacheKey);
                }
                this.#pump();
            });
            this.#trackOwnedTask(finalizer);
        }
    }

    async #runPrefetch({ messageId, mediaID, providerEpoch, generation }: PrefetchJob): Promise<void> {
        if (generation !== this.#generation || generation.controller.signal.aborted) return;
        if (this.isCached(messageId, mediaID)) return; // a concurrent lazy fetch may have filled it
        const att = this.#deps.lookup(messageId, mediaID);
        if (!att || att.messageId !== messageId || att.mediaID !== mediaID || !att.decryptionKey) {
            return;
        }
        try {
            const bytes = await this.#fetchAndCache(att, generation, providerEpoch);
            if (bytes && generation === this.#generation && !generation.controller.signal.aborted) {
                this.#deps.logger.debug(`rcs media prefetched (${bytes.length} bytes)`);
            }
        } catch (e) {
            this.#deps.logger.debug(`rcs media cache: prefetch failed; ${formatSafeErrorMetadata(e)}`);
        }
    }

    /** Share exact physical work without letting an old clear generation own a later request. */
    #fetchAndCache(
        att: StoredRcsAttachment,
        generation: MediaFetchGeneration,
        providerEpoch?: string
    ): Promise<Buffer | null> {
        const cacheKey = this.#fileNameFor(att.messageId, att.mediaID);
        const existing = this.#fetches.get(cacheKey);
        if (existing?.generation === generation) return existing.promise;

        // A lazy miss supersedes an eager intent that has not consumed a prefetch slot yet. If that
        // shared lazy attempt fails, the overlapping queued intent must not later perform a second
        // physical fetch; a future independent prefetch notification can still retry normally.
        const queuedPrefetch = this.#inflight.get(cacheKey);
        if (queuedPrefetch?.generation === generation && !queuedPrefetch.started) {
            const index = this.#queue.indexOf(queuedPrefetch);
            if (index >= 0) {
                this.#queue.splice(index, 1);
                if (this.#inflight.get(cacheKey) === queuedPrefetch) {
                    this.#inflight.delete(cacheKey);
                }
            }
        }

        // Publish the flight before an injected transport can run, including a synchronously
        // re-entrant adapter. The microtask still represents the exact physical fetch/write work.
        const promise = Promise.resolve().then(async (): Promise<Buffer | null> => {
            const bytes = await this.#fetchMediaBytes(att, generation.controller.signal, providerEpoch);
            if (!bytes || generation !== this.#generation || generation.controller.signal.aborted) return null;
            this.#write(cacheKey, bytes);
            return bytes;
        });
        const flight: MediaFetchFlight = { generation, promise };
        this.#fetches.set(cacheKey, flight);
        this.#trackOwnedTask(promise);
        const release = (): void => {
            if (this.#fetches.get(cacheKey) === flight) this.#fetches.delete(cacheKey);
        };
        void promise.then(release, release);
        return promise;
    }

    #trackOwnedTask(task: Promise<unknown>): void {
        this.#ownedTasks.add(task);
        void task.then(
            () => this.#ownedTasks.delete(task),
            () => this.#ownedTasks.delete(task)
        );
        void task.catch(() => undefined);
    }

    /** Close admission, revoke the current generation, and join every admitted physical task. */
    stop(): Promise<void> {
        if (this.#stopPromise) return this.#stopPromise;
        this.#accepting = false;
        const retiredGeneration = this.#generation;
        this.#queue = [];
        this.#inflight.clear();
        try {
            retiredGeneration.controller.abort();
        } catch {
            // Logical authority is already closed; the retained task set still owns settlement.
        }
        const admitted = [...this.#ownedTasks];
        this.#stopPromise = (async () => {
            if (admitted.length === 0) return;
            const settled = Promise.allSettled(admitted).then(() => true);
            const completed = await new Promise<boolean>(resolve => {
                const timer = setTimeout(() => resolve(false), this.#shutdownDrainTimeoutMs);
                void settled.then(() => {
                    clearTimeout(timer);
                    resolve(true);
                });
            });
            if (!completed) throw new Error(MEDIA_SHUTDOWN_INCOMPLETE_MESSAGE);
        })();
        return this.#stopPromise;
    }

    /** Open first, then bind that exact descriptor-backed stream to its clear generation. */
    #openCachedFile(
        fileName: string,
        generation: MediaFetchGeneration
    ): { stream: ReadStream; fd: number; size: number } | null {
        let opened: { stream: ReadStream; fd: number } | null = null;
        try {
            opened = openOwnerOnlyFileReadStream(this.#directory, fileName);
            if (!opened) return null;
            const exactOpened = opened;
            const stats = fs.fstatSync(exactOpened.fd, { bigint: true });
            if (stats.size > BigInt(this.#maxResponseBytes)) {
                exactOpened.stream.destroy();
                return null;
            }
            const size = Number(stats.size);
            this.#touch(exactOpened.fd);
            const signal = generation.controller.signal;
            const revoke = (): void => {
                exactOpened.stream.destroy();
            };
            const detach = (): void => signal.removeEventListener("abort", revoke);
            exactOpened.stream.once("close", detach);
            signal.addEventListener("abort", revoke, { once: true });
            if (signal.aborted || generation !== this.#generation) {
                exactOpened.stream.destroy();
                return null;
            }
            return { ...exactOpened, size };
        } catch (error) {
            opened?.stream.destroy();
            this.#deps.logger.debug(`rcs media cache: ignored unsafe entry; ${formatSafeErrorMetadata(error)}`);
            return null;
        }
    }

    /** Atomic write (tmp + rename) so a partial/failed fetch never poisons the cache. */
    #write(fileName: string, bytes: Buffer): void {
        try {
            writeOwnerOnlyFileAtomic(this.#directory, fileName, bytes);
            if (++this.#writesSincePrune >= PRUNE_EVERY_WRITES) {
                this.#writesSincePrune = 0;
                this.prune();
            }
        } catch (e) {
            // Caching is best-effort — a write failure must not block serving the bytes we have.
            this.#deps.logger.debug(`rcs media cache: write failed; ${formatSafeErrorMetadata(e)}`);
        }
    }

    #touch(fd: number): void {
        try {
            const t = new Date(this.#now());
            fs.futimesSync(fd, t, t);
        } catch {
            /* touch is best-effort (only affects eviction order) */
        }
    }

    /**
     * Apply age, then count, then byte limits to decrypted media. The exact age boundary is
     * strict (`mtime < now - maxAgeMs`); a file exactly at the cutoff survives. Count and bytes
     * then remove oldest-first by `(mtime, name)` until both ceilings are met. Serving a cache hit
     * touches its descriptor, so age is last-access based.
     */
    runRetention(): RcsMediaRetentionResult {
        const failed = (): RcsMediaRetentionResult => ({
            ageRemoved: 0,
            countRemoved: 0,
            byteQuotaRemoved: 0,
            removed: 0,
            bytesFreed: 0,
            unsafeSkipped: 0,
            remainingFiles: 0,
            remainingBytes: 0,
            failed: true
        });
        try {
            const now = this.#now();
            if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("RCS media clock must return epoch ms");
            const initial = this.#retentionFiles();
            let unsafeSkipped = initial.unsafeSkipped;
            const files = initial.files.sort((a, b) => {
                if (a.mtime < b.mtime) return -1;
                if (a.mtime > b.mtime) return 1;
                if (a.name < b.name) return -1;
                if (a.name > b.name) return 1;
                return 0;
            });
            const removedNames = new Set<string>();
            let ageRemoved = 0;
            let countRemoved = 0;
            let byteQuotaRemoved = 0;
            let bytesFreed = 0n;

            const remove = (file: RetainedMediaFile, reason: "age" | "count" | "bytes"): boolean => {
                try {
                    if (!removeOwnerOnlyFile(this.#directory, file.name)) return false;
                } catch {
                    unsafeSkipped += 1n;
                    return false;
                }
                removedNames.add(file.name);
                bytesFreed += file.size;
                if (reason === "age") ageRemoved += 1;
                else if (reason === "count") countRemoved += 1;
                else byteQuotaRemoved += 1;
                return true;
            };

            const cutoff = BigInt(now) - BigInt(this.#maxAgeMs);
            for (const file of files) {
                if (file.mtime < cutoff) remove(file, "age");
            }

            let survivors = files.filter(file => !removedNames.has(file.name));
            let safeCount = survivors.length;
            for (const file of survivors) {
                if (safeCount <= this.#maxFiles) break;
                if (remove(file, "count")) safeCount -= 1;
            }

            survivors = files.filter(file => !removedNames.has(file.name));
            let safeBytes = survivors.reduce((total, file) => total + file.size, 0n);
            for (const file of survivors) {
                if (safeBytes <= BigInt(this.#maxBytes)) break;
                if (remove(file, "bytes")) safeBytes -= file.size;
            }

            const remaining = this.#retentionFiles();
            if (remaining.unsafeSkipped > unsafeSkipped) {
                unsafeSkipped = remaining.unsafeSkipped;
            }
            const remainingBytes = remaining.files.reduce((total, file) => total + file.size, 0n);
            const result = {
                ageRemoved,
                countRemoved,
                byteQuotaRemoved,
                removed: ageRemoved + countRemoved + byteQuotaRemoved,
                bytesFreed: exactPublicInteger(bytesFreed),
                unsafeSkipped: exactPublicInteger(unsafeSkipped),
                remainingFiles: remaining.files.length,
                remainingBytes: exactPublicInteger(remainingBytes),
                failed: false
            };
            this.#deps.logger.debug(
                `rcs media cache retained ${
                    result.remainingFiles
                } file(s), ${Math.round(result.remainingBytes / 1e6)}MB`
            );
            return result;
        } catch (e) {
            this.#deps.logger.debug(`rcs media cache: retention failed; ${formatSafeErrorMetadata(e)}`);
            return failed();
        }
    }

    /** Backward-compatible name used by existing cache tests/callers. */
    prune(): void {
        this.runRetention();
    }

    #retentionFiles(): { files: RetainedMediaFile[]; unsafeSkipped: bigint } {
        const files: RetainedMediaFile[] = [];
        let unsafeSkipped = 0n;
        this.#visitEntries(entry => {
            // Never pass a symlink/FIFO/socket/device to an owner-only open: a FIFO opened read-only
            // can block before descriptor validation. Directories are unrelated and left alone.
            if (!entry.isFile()) {
                if (!entry.isDirectory()) unsafeSkipped += 1n;
                return;
            }
            try {
                const stat = ownerOnlyFileStats(this.#directory, entry.name);
                if (!stat) return;
                files.push({
                    name: entry.name,
                    size: stat.size,
                    mtime: stat.mtimeMs
                });
            } catch {
                unsafeSkipped += 1n;
            }
        });
        return { files, unsafeSkipped };
    }

    #fileNameFor(messageId: string, mediaID: string): string {
        // JSON's array/string encoding is an unambiguous length-preserving representation even when
        // an identifier contains delimiter-like characters. Only its digest reaches the filesystem.
        // Provider epoch is fenced separately: every epoch transition revokes the active generation
        // and durably clears this directory before the replacement identity gate can open.
        return createHash("sha256")
            .update(JSON.stringify([messageId, mediaID]))
            .digest("hex");
    }

    #visitEntries(visitor: (entry: fs.Dirent) => void): void {
        assertOwnerOnlyDirectory(this.#directory);
        const directory = fs.opendirSync(this.#directory.path, { bufferSize: 1 });
        let primaryFailure: unknown;
        let primaryFailed = false;
        try {
            while (true) {
                const entry = directory.readSync();
                if (!entry) break;
                visitor(entry);
            }
        } catch (error) {
            primaryFailure = error;
            primaryFailed = true;
        }
        try {
            directory.closeSync();
        } catch (error) {
            if (!primaryFailed) throw error;
        }
        if (primaryFailed) throw primaryFailure;
        assertOwnerOnlyDirectory(this.#directory);
    }

    /**
     * Fetch one attachment's decrypted bytes from the sidecar's bearer-authenticated
     * `POST /media/:mediaID`. The decryption key stays in the bounded request body rather than a URL.
     * Returns null on any non-2xx ("not available"). The key is NEVER logged.
     */
    async #fetchMediaBytes(
        att: StoredRcsAttachment,
        revocationSignal: AbortSignal,
        providerEpoch?: string
    ): Promise<Buffer | null> {
        if (revocationSignal.aborted) return null;
        const url = `${this.#deps.sidecar.baseUrl()}/media/${encodeURIComponent(att.mediaID)}`;
        // The bounded body read is INSIDE the try on purpose: the signal aborts the response stream
        // too, so a download that stalls halfway rejects from the stream reader, not fetch().
        // Left uncaught, that turned a wedged download into a 500 on the lazy route instead
        // of the honest "not available" 404.
        let timeoutSignal: AbortSignal | undefined;
        const timeoutFailure = (): null => {
            try {
                this.#deps.logger.warn(`rcs media cache: fetch timed out; timeoutMs=${this.#fetchTimeoutMs}`);
            } catch {
                // Diagnostics must not convert an unavailable fetch into a rejected cache operation.
            }
            return null;
        };
        try {
            timeoutSignal = AbortSignal.timeout(this.#fetchTimeoutMs);
            const signal = AbortSignal.any([revocationSignal, timeoutSignal]);
            const res = await this.#fetch(url, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${this.#deps.sidecar.secret}`,
                    "Content-Type": "application/json",
                    ...(isRcsProviderEpoch(providerEpoch) ? { [RCS_PROVIDER_EPOCH_HEADER]: providerEpoch } : {})
                },
                body: JSON.stringify({
                    key: att.decryptionKey,
                    mimeType: att.mimeType
                }),
                redirect: "manual",
                signal
            });
            if (revocationSignal.aborted) {
                cancelResponseBody(res.body);
                return null;
            }
            if (timeoutSignal.aborted) {
                cancelResponseBody(res.body);
                return timeoutFailure();
            }
            if (!res.ok) {
                cancelResponseBody(res.body);
                return null;
            }
            const bytes = await readResponseBodyBounded(res, this.#maxResponseBytes);
            if (revocationSignal.aborted) return null;
            if (timeoutSignal.aborted) return timeoutFailure();
            return bytes;
        } catch (e) {
            if (revocationSignal.aborted) return null;
            const name = (e as { name?: unknown } | null)?.name;
            if (timeoutSignal?.aborted || name === "TimeoutError" || name === "AbortError") {
                return timeoutFailure();
            }
            throw e;
        }
    }
}

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}
