import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { StoredRcsAttachment } from "./RcsCacheStore";
import type { Logger } from "../core/logger";

/** The narrow sidecar surface the cache needs to fetch decrypted media bytes (fakeable in tests). */
export interface RcsMediaSource {
    baseUrl(): string;
    readonly secret: string;
}

export interface RcsMediaCacheDeps {
    /** On-disk byte cache dir (decrypted media, keyed by a hash of the mediaID). */
    cacheDir: string;
    /** The loopback sidecar that decrypts + serves the raw bytes. */
    sidecar: RcsMediaSource;
    /** Look up the stored attachment (with its merged decryptionKey) by mediaID. */
    lookup: (mediaID: string) => StoredRcsAttachment | undefined;
    logger: Logger;
    /** Injectable for tests; defaults to the global fetch. */
    fetchImpl?: typeof fetch;
    /** Soft cap for the on-disk cache; oldest files are pruned past it. Default 1 GiB. */
    maxBytes?: number;
    /** Max concurrent eager prefetch fetches. Default 3. */
    maxConcurrentPrefetch?: number;
    /** Per-download hard timeout. Default {@link MEDIA_FETCH_TIMEOUT_MS}; tests shorten it. */
    fetchTimeoutMs?: number;
    /** Injectable clock (ms) for deterministic tests; defaults to Date.now. */
    now?: () => number;
}

const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
const PRUNE_EVERY_WRITES = 20;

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

/**
 * The RCS media byte cache: decrypt-once-then-serve-from-disk. Fills either LAZILY (the download
 * route, on first view) or EAGERLY (the listener, the moment an attachment arrives WITH its key) so
 * a picture is captured while it is still fetchable from Google — before the media/session can
 * expire — instead of only when someone happens to open the chat. Bounded by a size cap (oldest
 * files evicted; a served file is touched so eviction is LRU-ish). The mediaID is HASHED into the
 * filename (never a path component) to keep it traversal-safe. The decryptionKey is NEVER logged.
 */
export class RcsMediaCache {
    readonly #deps: RcsMediaCacheDeps;
    readonly #fetch: typeof fetch;
    readonly #maxBytes: number;
    readonly #maxConcurrent: number;
    readonly #fetchTimeoutMs: number;
    readonly #now: () => number;
    readonly #inflight = new Set<string>();
    #queue: string[] = [];
    #active = 0;
    #writesSincePrune = 0;

    constructor(deps: RcsMediaCacheDeps) {
        this.#deps = deps;
        this.#fetch = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);
        this.#maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
        this.#maxConcurrent = deps.maxConcurrentPrefetch ?? 3;
        this.#fetchTimeoutMs = deps.fetchTimeoutMs ?? MEDIA_FETCH_TIMEOUT_MS;
        this.#now = deps.now ?? Date.now;
        fs.mkdirSync(deps.cacheDir, { recursive: true });
    }

    /** Traversal-safe cache path for a mediaID (sha256 hash, never the raw id). */
    fileFor(mediaID: string): string {
        return path.join(this.#deps.cacheDir, createHash("sha256").update(mediaID).digest("hex"));
    }

    isCached(mediaID: string): boolean {
        return fs.existsSync(this.fileFor(mediaID));
    }

    /**
     * Ensure a stored attachment's bytes are on disk, returning them for the caller to stream.
     * Cache hit → `{ bytes: null }` (caller streams {@link fileFor}); miss → fetch + persist and
     * return `{ bytes }`; unavailable (no bytes) → null. Touches the file on a hit so the size-cap
     * eviction approximates LRU.
     */
    async ensureCached(att: StoredRcsAttachment): Promise<{ bytes: Buffer | null } | null> {
        const file = this.fileFor(att.mediaID);
        if (fs.existsSync(file)) {
            this.#touch(file);
            return { bytes: null };
        }
        const bytes = await this.#fetchMediaBytes(att);
        if (!bytes) return null;
        this.#write(file, bytes);
        return { bytes };
    }

    /**
     * EAGER prefetch by mediaID — fire-and-forget, queued at {@link maxConcurrentPrefetch}. No-ops
     * when already cached / in flight / keyless (a keyless attachment is re-tried on the later frame
     * that carries its key). Best-effort: failures are logged at debug and the lazy path still works.
     */
    prefetch(mediaID: string): void {
        if (!mediaID || this.#inflight.has(mediaID) || this.isCached(mediaID)) return;
        const att = this.#deps.lookup(mediaID);
        if (!att || !att.decryptionKey) return; // can't fetch without a key yet
        this.#inflight.add(mediaID);
        this.#queue.push(mediaID);
        this.#pump();
    }

    #pump(): void {
        while (this.#active < this.#maxConcurrent && this.#queue.length > 0) {
            const mediaID = this.#queue.shift()!;
            this.#active += 1;
            void this.#runPrefetch(mediaID).finally(() => {
                this.#active -= 1;
                this.#inflight.delete(mediaID);
                this.#pump();
            });
        }
    }

    async #runPrefetch(mediaID: string): Promise<void> {
        if (this.isCached(mediaID)) return; // a concurrent lazy fetch may have filled it
        const att = this.#deps.lookup(mediaID);
        if (!att || !att.decryptionKey) return;
        try {
            const bytes = await this.#fetchMediaBytes(att);
            if (bytes) {
                this.#write(this.fileFor(mediaID), bytes);
                this.#deps.logger.debug(`rcs media prefetched (${bytes.length} bytes)`);
            }
        } catch (e) {
            this.#deps.logger.debug(`rcs media prefetch failed: ${(e as Error)?.message ?? e}`);
        }
    }

    /** Atomic write (tmp + rename) so a partial/failed fetch never poisons the cache. */
    #write(file: string, bytes: Buffer): void {
        try {
            const tmp = `${file}.${process.pid}.${this.#now()}.tmp`;
            fs.writeFileSync(tmp, bytes);
            fs.renameSync(tmp, file);
            if (++this.#writesSincePrune >= PRUNE_EVERY_WRITES) {
                this.#writesSincePrune = 0;
                this.prune();
            }
        } catch (e) {
            // Caching is best-effort — a write failure must not block serving the bytes we have.
            this.#deps.logger.debug(`rcs media cache write failed: ${(e as Error)?.message ?? e}`);
        }
    }

    #touch(file: string): void {
        try {
            const t = new Date(this.#now());
            fs.utimesSync(file, t, t);
        } catch {
            /* touch is best-effort (only affects eviction order) */
        }
    }

    /** Evict oldest files until the cache is under {@link maxBytes}. */
    prune(): void {
        try {
            const files = fs
                .readdirSync(this.#deps.cacheDir)
                .filter(name => !name.endsWith(".tmp"))
                .map(name => {
                    const p = path.join(this.#deps.cacheDir, name);
                    const st = fs.statSync(p);
                    return { p, size: st.size, mtime: st.mtimeMs };
                });
            let total = files.reduce((a, f) => a + f.size, 0);
            if (total <= this.#maxBytes) return;
            files.sort((a, b) => a.mtime - b.mtime); // oldest first
            for (const f of files) {
                if (total <= this.#maxBytes) break;
                try {
                    fs.unlinkSync(f.p);
                    total -= f.size;
                } catch {
                    /* a concurrent read/serve may hold it; skip */
                }
            }
            this.#deps.logger.debug(`rcs media cache pruned to ${Math.round(total / 1e6)}MB`);
        } catch (e) {
            this.#deps.logger.debug(`rcs media cache prune failed: ${(e as Error)?.message ?? e}`);
        }
    }

    /**
     * Fetch one attachment's decrypted bytes from the sidecar's `GET /media/:mediaID?key=&mime=`
     * (bearer-authed). Returns null on any non-2xx ("not available"). The key is NEVER logged.
     */
    async #fetchMediaBytes(att: StoredRcsAttachment): Promise<Buffer | null> {
        const qs = new URLSearchParams();
        if (att.decryptionKey) qs.set("key", att.decryptionKey);
        if (att.mimeType) qs.set("mime", att.mimeType);
        const url = `${this.#deps.sidecar.baseUrl()}/media/${encodeURIComponent(att.mediaID)}?${qs.toString()}`;
        // The body read is INSIDE the try on purpose: the signal aborts the response stream
        // too, so a download that stalls halfway rejects out of arrayBuffer(), not fetch().
        // Left uncaught, that turned a wedged download into a 500 on the lazy route instead
        // of the honest "not available" 404.
        try {
            const res = await this.#fetch(url, {
                headers: { Authorization: `Bearer ${this.#deps.sidecar.secret}` },
                signal: AbortSignal.timeout(this.#fetchTimeoutMs)
            });
            if (!res.ok) return null;
            return Buffer.from(await res.arrayBuffer());
        } catch (e) {
            const name = (e as { name?: unknown } | null)?.name;
            if (name === "TimeoutError" || name === "AbortError") {
                // Never log the mediaID's key; the id itself is fine.
                this.#deps.logger.warn(
                    `rcs media ${att.mediaID} timed out after ${this.#fetchTimeoutMs}ms — sidecar or phone wedged`
                );
                return null;
            }
            throw e;
        }
    }
}
