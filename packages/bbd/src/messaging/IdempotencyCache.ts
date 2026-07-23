/**
 * A single-flight + short-lived result cache keyed by a client-supplied idempotency key (the
 * send `tempGuid`). It makes a retried request safe: if a client re-sends because it never saw
 * the ack (a dropped response, a timeout, an over-eager auto-retry), the server replays the
 * FIRST send's result instead of dispatching the message a second time.
 *
 * One `Map<key, Promise<T>>` covers both cases with no extra bookkeeping:
 *  - **In-flight** (the first send hasn't resolved yet): a concurrent duplicate finds the stored
 *    promise and awaits the SAME one — only one send reaches the transport, both callers get the
 *    same ack.
 *  - **Completed** (resolved within the TTL): the resolved promise is still in the map, so a later
 *    duplicate returns the cached ack instantly.
 *
 * A FAILURE is never cached: on rejection the key is dropped immediately so a genuinely failed
 * send can be retried right away. A success is evicted after {@link IdempotencyCacheOptions.ttlMs}
 * (default 5 min) — long enough to absorb a client's retry window, short enough that the key is
 * free again afterwards (a later reuse of the same tempGuid is treated as a new intent).
 */
export interface IdempotencyCacheOptions {
    /** How long a successful result is replayed for, in ms. Default 5 minutes. */
    ttlMs?: number;
}

export class IdempotencyCache<T> {
    readonly #pending = new Map<string, Promise<T>>();
    readonly #ttlMs: number;

    constructor(opts?: IdempotencyCacheOptions) {
        this.#ttlMs = opts?.ttlMs ?? 5 * 60_000;
    }

    /**
     * Run `work` under `key`, deduping concurrent and recently-completed calls. Returns the shared
     * result for a duplicate key; runs `work` afresh once the prior result has expired (or failed).
     */
    run(key: string, work: () => Promise<T>): Promise<T> {
        const existing = this.#pending.get(key);
        if (existing) return existing; // in-flight, or a cached success still within its TTL

        const p = work();
        this.#pending.set(key, p);
        p.then(
            () => {
                // Keep the success for the TTL, then free the key. `unref` so a pending eviction
                // timer never keeps the process alive. Guard against clobbering a re-added entry.
                const timer = setTimeout(() => {
                    if (this.#pending.get(key) === p) this.#pending.delete(key);
                }, this.#ttlMs);
                timer.unref?.();
            },
            () => {
                // Never cache a failure — the caller must be able to retry a failed send immediately.
                if (this.#pending.get(key) === p) this.#pending.delete(key);
            }
        );
        return p;
    }

    /**
     * Drop a cached entry immediately. Needed by the RCS immediate-ack paths: they resolve the
     * key with a synthetic success ack BEFORE the real (backgrounded) send runs, so when that
     * background send later FAILS the cached "success" would swallow the client's retry for the
     * whole TTL — the retry must re-dispatch, not replay a lie. Call this from the background
     * failure handler before emitting `message-send-error`.
     */
    evict(key: string): void {
        this.#pending.delete(key);
    }
}
