import { randomUUID } from "node:crypto";

export type StoredIdempotencyState = "reserved" | "provisional" | "success" | "failure";

/** A durable row. Only a confirmed success expires automatically. */
export interface StoredIdempotencyEntry<T> {
    key: string;
    /** A hash/scope for the request; the request payload itself is never persisted. */
    fingerprint: string;
    token: string;
    state: StoredIdempotencyState;
    expiresAt: number | null;
    value?: T;
}

export type IdempotencyReserveResult<T> =
    | {
          kind: "reserved";
          /** Confirmed successes that a full store forgot to make room for this key. */
          evictedKeys?: readonly string[];
      }
    | { kind: "existing"; entry: StoredIdempotencyEntry<T> }
    | { kind: "capacity" };

/** Synchronous by design: the reservation must be durable before user work can begin. */
export interface IdempotencyPersistence<T> {
    load(nowMs: number, maxEntries: number): StoredIdempotencyEntry<T>[];
    lookup(key: string, nowMs: number): StoredIdempotencyEntry<T> | undefined;
    reserve(
        key: string,
        fingerprint: string,
        token: string,
        nowMs: number,
        maxEntries: number
    ): IdempotencyReserveResult<T>;
    settleProvisional(key: string, token: string, value: T): void;
    settleSuccess(key: string, token: string, value: T, expiresAt: number): void;
    /** Retain an exact observed state, or the exact attempted success deadline, as nonexpiring unknown. */
    settleFailure(
        key: string,
        fingerprint: string,
        token: string,
        expectedState: StoredIdempotencyState,
        expectedSuccessExpiresAt?: number
    ): void;
    /** Delete only while the exact generation still has the caller-observed state. */
    remove(key: string, token: string, expectedState: StoredIdempotencyState): void;
    /** False means the store is not open (for example, it could not be opened) and refuses all work. */
    isOpen?(): boolean;
    close?(): void;
}

/**
 * A single-flight + durable result cache keyed by an operation idempotency key (a client
 * `tempGuid`, or an internal scheduled-occurrence key). A request fingerprint prevents accidental
 * reuse of one key for different work.
 *
 * Reservations, provisional acknowledgements, and unknown outcomes do not expire automatically:
 * deleting one could permit an unsafe duplicate after a crash. Confirmed successes retain a bounded
 * replay TTL. The global entry cap bounds persistent storage even when failures accumulate. When a
 * durable ledger is full, its oldest confirmed successes make room for new keys, so a client retrying
 * a send that old could send it twice; work is refused only when the ledger is full of unfinished or
 * unknown entries.
 */
export interface IdempotencyCacheOptions<T = unknown> {
    /** How long a confirmed replayable success is kept. Default 5 minutes. */
    ttlMs?: number;
    /** Maximum in-flight plus replayable keys. Default 4,096. */
    maxEntries?: number;
    /** Maximum UTF-8 size of a client-supplied key. Default 256 bytes. */
    maxKeyBytes?: number;
    /** Optional crash-safe persistence; production uses a dedicated SQLite store. */
    persistence?: IdempotencyPersistence<T>;
    /** Deterministic clock seam for expiry tests. */
    now?: () => number;
}

export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 4_096;
export const DEFAULT_IDEMPOTENCY_MAX_KEY_BYTES = 256;

export type IdempotencyCacheErrorType =
    | "idempotency_key_invalid"
    | "idempotency_key_reused"
    | "idempotency_capacity_exhausted"
    | "idempotency_persistence_unavailable";

export class IdempotencyCacheError extends Error {
    readonly status: 400 | 409 | 503;

    constructor(readonly type: IdempotencyCacheErrorType, message: string, cause?: unknown) {
        super(message, { cause });
        this.name = "IdempotencyCacheError";
        this.status = type === "idempotency_key_invalid" ? 400 : type === "idempotency_key_reused" ? 409 : 503;
    }
}

/** Replayed after an unknown send outcome. Reusing this key can never be automatic. */
export class IdempotencyOutcomeUnknownError extends Error {
    readonly type = "idempotency_outcome_unknown";
    readonly retryable = false;

    constructor(cause?: unknown) {
        super("the original send outcome is unknown; the same idempotency key was not dispatched again", { cause });
        this.name = "IdempotencyOutcomeUnknownError";
    }
}

/** Terminal controls for work that returns an acknowledgement before its external send settles. */
export interface DeferredIdempotencySettlement {
    /** The detached send completed: convert the nonexpiring provisional ack to a TTL success. */
    confirmSuccess(): void;
    /** The send provably never crossed its dispatch boundary: remove the key so a retry is safe. */
    provenNotDispatched(error?: unknown): void;
    /** The send may have happened: replace the provisional ack with a nonexpiring unknown outcome. */
    retainOutcomeUnknown(error?: unknown): void;
}

/** A generation-scoped handle passed only to the work that owns that cache entry. */
export interface IdempotencyLease {
    /** Stable server-owned identity for this one physical attempt. */
    readonly attemptGuid: string;
    /** Remove this generation after it settles; a stale generation can never evict a newer one. */
    evict(): void;
    /** Replay this generation's rejection without expiry when its side effect may have happened. */
    retainRejection(): void;
    /** Increase this generation's confirmed-success replay horizon without changing cache defaults. */
    retainSuccessFor(ttlMs: number): void;
    /** Keep an immediate acknowledgement provisional until detached work reports a terminal outcome. */
    deferSettlement(): DeferredIdempotencySettlement;
}

type DeferredOutcome =
    | { kind: "success" }
    | { kind: "not_dispatched"; error?: unknown }
    | { kind: "outcome_unknown"; error?: unknown };

interface DeferredState<T> {
    readonly controller: DeferredIdempotencySettlement;
    outcome?: DeferredOutcome;
    hasValue: boolean;
    value?: T;
}

interface IdempotencyEntry<T> {
    readonly token: string;
    readonly fingerprint: string;
    promise: Promise<T>;
    timer?: NodeJS.Timeout;
    expiresAt: number | null;
    state: StoredIdempotencyState;
    hasValue: boolean;
    value?: T;
    /** True only for work started by this cache instance. */
    readonly owned: boolean;
    /** For an owned entry, whether its work Promise has settled. */
    settled: boolean;
    evictRequested: boolean;
    retainRejectionRequested: boolean;
    /** Per-entry success TTL override requested before settlement; absent uses the cache default. */
    successTtlMs?: number;
    deferred?: DeferredState<T>;
}

type AppliedDeferredOutcome =
    | { kind: "success" }
    | { kind: "evicted"; error: unknown }
    | { kind: "unknown"; error: IdempotencyOutcomeUnknownError };

class SuccessPersistenceUnconfirmedError extends Error {
    constructor(
        readonly expiresAt: number,
        cause: unknown
    ) {
        super("idempotency success persistence could not be confirmed", { cause });
        this.name = "SuccessPersistenceUnconfirmedError";
    }
}

export class IdempotencyCache<T> {
    readonly #pending = new Map<string, IdempotencyEntry<T>>();
    readonly #ttlMs: number;
    readonly #maxEntries: number;
    readonly #maxKeyBytes: number;
    readonly #persistence?: IdempotencyPersistence<T>;
    readonly #now: () => number;
    #closed = false;

    constructor(opts?: IdempotencyCacheOptions<T>) {
        this.#ttlMs = opts?.ttlMs ?? 5 * 60_000;
        this.#maxEntries = opts?.maxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES;
        this.#maxKeyBytes = opts?.maxKeyBytes ?? DEFAULT_IDEMPOTENCY_MAX_KEY_BYTES;
        this.#persistence = opts?.persistence;
        this.#now = opts?.now ?? Date.now;
        try {
            for (const [name, value] of [
                ["ttlMs", this.#ttlMs],
                ["maxEntries", this.#maxEntries],
                ["maxKeyBytes", this.#maxKeyBytes]
            ] as const) {
                if (!Number.isSafeInteger(value) || value < 1) {
                    throw new RangeError(`${name} must be a positive safe integer`);
                }
            }

            // Persistence is the safety boundary. Open/load failures intentionally abort construction;
            // silently starting with an empty in-memory cache could repeat a previously dispatched send.
            if (this.#persistence) {
                for (const stored of this.#persistence.load(this.#now(), this.#maxEntries)) {
                    if (this.#pending.size >= this.#maxEntries) break;
                    if (stored.key.length === 0 || Buffer.byteLength(stored.key, "utf8") > this.#maxKeyBytes) {
                        throw new Error("send idempotency persistence contains an invalid key");
                    }
                    this.#pending.set(stored.key, this.#restore(stored));
                }
            }
        } catch (error) {
            // The caller cannot own a persistence object hidden inside a constructor that failed.
            // Preserve the construction error while best-effort releasing the eagerly opened handle.
            try {
                this.#persistence?.close?.();
            } catch {
                // Preserve the validation/load failure that made this cache unusable.
            }
            throw error;
        }
    }

    get size(): number {
        return this.#pending.size;
    }

    /** Whether reservations survive a process restart instead of existing only in memory. */
    hasDurablePersistence(): boolean {
        return this.#persistence !== undefined;
    }

    /**
     * False only when the durable store is not open (it could not be opened, or this cache was
     * closed), so every reservation is refused. Stores without isOpen count as available.
     */
    isPersistenceAvailable(): boolean {
        return this.#persistence?.isOpen?.() !== false;
    }

    close(): void {
        if (this.#closed) return;
        for (const entry of this.#pending.values()) {
            if (entry.timer) clearTimeout(entry.timer);
        }
        this.#persistence?.close?.();
        this.#closed = true;
    }

    #persistenceError(cause: unknown): IdempotencyCacheError {
        return new IdempotencyCacheError(
            "idempotency_persistence_unavailable",
            "send idempotency persistence is unavailable",
            cause
        );
    }

    #reuseError(): IdempotencyCacheError {
        return new IdempotencyCacheError(
            "idempotency_key_reused",
            "the idempotency key was already used for a different request"
        );
    }

    #unknownPromise(cause?: unknown): Promise<T> {
        const error = cause instanceof IdempotencyOutcomeUnknownError ? cause : new IdempotencyOutcomeUnknownError(cause);
        const rejected = Promise.reject<T>(error);
        // Durable tombstones may sit unused indefinitely; mark the deliberate rejection handled.
        void rejected.catch(() => {});
        return rejected;
    }

    #outcomePromise(stored: StoredIdempotencyEntry<T>): Promise<T> {
        if ((stored.state === "success" || stored.state === "provisional") && "value" in stored) {
            return Promise.resolve(stored.value as T);
        }
        return this.#unknownPromise();
    }

    #restore(stored: StoredIdempotencyEntry<T>): IdempotencyEntry<T> {
        const entry: IdempotencyEntry<T> = {
            token: stored.token,
            fingerprint: stored.fingerprint,
            promise: this.#outcomePromise(stored),
            expiresAt: stored.expiresAt,
            state: stored.state,
            hasValue: "value" in stored,
            value: stored.value,
            owned: false,
            settled: true,
            evictRequested: false,
            retainRejectionRequested: stored.state === "reserved" || stored.state === "failure"
        };
        if (stored.state === "success") this.#scheduleExpiry(stored.key, stored.token, entry);
        return entry;
    }

    #setUnknownCurrent(entry: IdempotencyEntry<T>, cause?: unknown): IdempotencyOutcomeUnknownError {
        if (entry.timer) clearTimeout(entry.timer);
        const error = cause instanceof IdempotencyOutcomeUnknownError ? cause : new IdempotencyOutcomeUnknownError(cause);
        entry.state = "failure";
        entry.expiresAt = null;
        entry.hasValue = false;
        entry.value = undefined;
        entry.retainRejectionRequested = true;
        entry.promise = this.#unknownPromise(error);
        return error;
    }

    #persistUnknown(
        key: string,
        token: string,
        entry: IdempotencyEntry<T>,
        cause?: unknown,
        expectedSuccessExpiresAt?: number
    ): IdempotencyOutcomeUnknownError {
        try {
            this.#persistence?.settleFailure(
                key,
                entry.fingerprint,
                token,
                entry.state,
                expectedSuccessExpiresAt
            );
        } catch {
            // The existing reservation/provisional row, or an unobserved committed success, is
            // itself a durable guard against redispatch.
        }
        return this.#setUnknownCurrent(entry, cause);
    }

    #tryDeleteCurrent(key: string, token: string): boolean {
        const current = this.#pending.get(key);
        if (!current || current.token !== token) return true;
        try {
            this.#persistence?.remove(key, token, current.state);
        } catch {
            return false;
        }
        if (current.timer) clearTimeout(current.timer);
        this.#pending.delete(key);
        return true;
    }

    #requestScopedEviction(key: string, token: string): void {
        const current = this.#pending.get(key);
        if (!current || current.token !== token) return;
        if (current.settled) {
            if (!this.#tryDeleteCurrent(key, token)) this.#persistUnknown(key, token, current);
        } else {
            current.evictRequested = true;
        }
    }

    /**
     * Release the exact attempt after an authoritative downstream delivery failure. The token
     * comparison prevents a delayed failure from evicting a newer retry that reused the same key.
     */
    releaseFailedAttempt(key: string, attemptGuid: string): void {
        const current = this.#pending.get(key);
        if (!current || current.token !== attemptGuid) return;

        // Unlike an owner-requested eviction, an authoritative downstream failure must release the
        // reservation before its owner's Promise settles so an immediate retry gets a fresh attempt.
        // Late completion is harmless: every completion path rechecks this generation's token.
        if (!this.#tryDeleteCurrent(key, attemptGuid)) {
            current.evictRequested = true;
            this.#persistUnknown(
                key,
                attemptGuid,
                current,
                new Error("failed-attempt release could not remove its durable reservation")
            );
        }
    }

    #requestRetainedRejection(key: string, token: string): void {
        const current = this.#pending.get(key);
        if (!current || current.token !== token || current.settled) return;
        current.retainRejectionRequested = true;
    }

    #requestSuccessTtl(key: string, token: string, ttlMs: number): void {
        if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
            throw new RangeError("idempotency success TTL must be a positive safe integer");
        }
        const current = this.#pending.get(key);
        if (!current || current.token !== token || current.settled) return;
        current.successTtlMs = Math.max(current.successTtlMs ?? this.#ttlMs, ttlMs);
    }

    #requestDeferredOutcome(key: string, token: string, deferred: DeferredState<T>, outcome: DeferredOutcome): void {
        const current = this.#pending.get(key);
        if (
            !current ||
            current.token !== token ||
            current.deferred !== deferred ||
            deferred.outcome ||
            (current.state !== "reserved" && current.state !== "provisional")
        ) {
            return;
        }
        deferred.outcome = outcome;
        if (current.settled && deferred.hasValue) this.#applyDeferredOutcome(key, token, current, deferred);
    }

    #deferSettlement(key: string, token: string): DeferredIdempotencySettlement {
        const current = this.#pending.get(key);
        if (!current || current.token !== token || current.settled) {
            throw new Error("idempotency work must defer settlement before its owner Promise settles");
        }
        if (current.deferred) return current.deferred.controller;

        const deferred: DeferredState<T> = {
            controller: {
                confirmSuccess: () => this.#requestDeferredOutcome(key, token, deferred, { kind: "success" }),
                provenNotDispatched: error =>
                    this.#requestDeferredOutcome(key, token, deferred, { kind: "not_dispatched", error }),
                retainOutcomeUnknown: error =>
                    this.#requestDeferredOutcome(key, token, deferred, { kind: "outcome_unknown", error })
            },
            hasValue: false
        };
        current.deferred = deferred;
        return deferred.controller;
    }

    #successExpiry(nowMs: number, ttlMs = this.#ttlMs): number {
        const expiresAt = nowMs + ttlMs;
        if (!Number.isSafeInteger(expiresAt)) throw new RangeError("idempotency expiry exceeds the safe integer range");
        return expiresAt;
    }

    #matchesPersistedSuccess(
        stored: StoredIdempotencyEntry<T> | undefined,
        key: string,
        fingerprint: string,
        token: string,
        value: T,
        expiresAt: number
    ): boolean {
        let valueMatches = false;
        if (stored && Object.hasOwn(stored, "value")) {
            try {
                // Production persistence replays JSON. Compare that durable representation rather
                // than object identity or prototypes that SQLite necessarily cannot preserve.
                valueMatches = JSON.stringify(stored.value) === JSON.stringify(value);
            } catch {
                // A value that cannot be compared to its durable representation is not proof.
            }
        }
        return Boolean(
            stored &&
                stored.key === key &&
                stored.fingerprint === fingerprint &&
                stored.token === token &&
                stored.state === "success" &&
                stored.expiresAt === expiresAt &&
                valueMatches
        );
    }

    /** Persist success once, reconciling only the exact write if its response was lost. */
    #persistSuccess(
        key: string,
        fingerprint: string,
        token: string,
        value: T,
        ttlMs?: number
    ): number {
        const settledAt = this.#now();
        const expiresAt = this.#successExpiry(settledAt, ttlMs);
        if (!this.#persistence) return expiresAt;

        try {
            this.#persistence.settleSuccess(key, token, value, expiresAt);
        } catch (error) {
            let stored: StoredIdempotencyEntry<T> | undefined;
            try {
                // Reuse the pre-write clock sample. A fresh sample could expire a just-committed
                // short-TTL result and turn a knowable response loss into an unknown outcome.
                stored = this.#persistence.lookup(key, settledAt);
            } catch {
                throw new SuccessPersistenceUnconfirmedError(expiresAt, error);
            }
            if (!this.#matchesPersistedSuccess(stored, key, fingerprint, token, value, expiresAt)) {
                throw new SuccessPersistenceUnconfirmedError(expiresAt, error);
            }
        }
        return expiresAt;
    }

    #applyDeferredOutcome(
        key: string,
        token: string,
        current: IdempotencyEntry<T>,
        deferred: DeferredState<T>
    ): AppliedDeferredOutcome {
        const outcome = deferred.outcome;
        if (!outcome || !deferred.hasValue) {
            return { kind: "unknown", error: this.#persistUnknown(key, token, current) };
        }
        if (outcome.kind === "not_dispatched") {
            if (this.#tryDeleteCurrent(key, token)) {
                return {
                    kind: "evicted",
                    error: outcome.error ?? new Error("the deferred send was not dispatched")
                };
            }
            return { kind: "unknown", error: this.#persistUnknown(key, token, current, outcome.error) };
        }
        if (outcome.kind === "outcome_unknown") {
            return { kind: "unknown", error: this.#persistUnknown(key, token, current, outcome.error) };
        }

        let expiresAt: number;
        try {
            expiresAt = this.#persistSuccess(
                key,
                current.fingerprint,
                token,
                deferred.value as T,
                current.successTtlMs
            );
        } catch (error) {
            return {
                kind: "unknown",
                error: this.#persistUnknown(
                    key,
                    token,
                    current,
                    error instanceof SuccessPersistenceUnconfirmedError ? error.cause : error,
                    error instanceof SuccessPersistenceUnconfirmedError ? error.expiresAt : undefined
                )
            };
        }
        current.state = "success";
        current.expiresAt = expiresAt;
        current.hasValue = true;
        current.value = deferred.value;
        this.#scheduleExpiry(key, token, current);
        return { kind: "success" };
    }

    #scheduleExpiry(key: string, token: string, entry: IdempotencyEntry<T>, minimumDelay = 1): void {
        if (entry.expiresAt === null) return;
        if (entry.timer) clearTimeout(entry.timer);
        const remaining = Math.max(minimumDelay, entry.expiresAt - this.#now());
        const delay = Math.min(remaining, 2_147_483_647);
        const timer = setTimeout(() => {
            const current = this.#pending.get(key);
            if (!current || current.token !== token || current.expiresAt === null) return;
            if (current.expiresAt > this.#now()) {
                this.#scheduleExpiry(key, token, current);
            } else if (!this.#tryDeleteCurrent(key, token)) {
                this.#scheduleExpiry(key, token, current, 60_000);
            }
        }, delay);
        timer.unref?.();
        entry.timer = timer;
    }

    #refreshRestored(key: string, current: IdempotencyEntry<T>): IdempotencyEntry<T> | undefined {
        if (current.owned || !this.#persistence) return current;
        const stored = this.#persistence.lookup(key, this.#now());
        if (!stored) {
            if (current.timer) clearTimeout(current.timer);
            this.#pending.delete(key);
            return undefined;
        }
        if (current.timer) clearTimeout(current.timer);
        const refreshed = this.#restore(stored);
        this.#pending.set(key, refreshed);
        return refreshed;
    }

    #existingFor(key: string, fingerprint: string): IdempotencyEntry<T> | undefined {
        let existing = this.#pending.get(key);
        if (existing) existing = this.#refreshRestored(key, existing);
        if (existing && existing.fingerprint !== fingerprint) throw this.#reuseError();
        return existing;
    }

    /**
     * Whether `run` would answer this key from a recorded attempt (a replay, a join of work in
     * flight, or a retained unknown outcome) instead of starting new work. Like `run`, the lookup may
     * drop an expired or stale record. A lookup failure answers true so the caller goes straight to
     * `run`, which reports it. If that failure was only momentary, `run` may instead start new work
     * that skipped the caller's wait; an RCS upload then does not wait and is refused as busy whenever
     * the media slot is taken or other uploads are waiting. Nothing is sent twice.
     */
    hasRecordedAttempt(key: string, fingerprint: string): boolean {
        try {
            if (this.#existingFor(key, fingerprint)) return true;
            return this.#persistence?.lookup(key, this.#now()) !== undefined;
        } catch {
            return true;
        }
    }

    /**
     * Promote a persisted provisional acknowledgement after another durable subsystem (for example,
     * the scheduled-send store) has recorded its terminal success. An unproved promotion performs no
     * fallback write; a pre-commit failure therefore leaves the provisional row nonexpiring, while an
     * unavailable read after response loss may leave an unobserved durable success.
     */
    confirmProvisionalSuccess(key: string, fingerprint: string): void {
        let current: IdempotencyEntry<T> | undefined;
        try {
            current = this.#existingFor(key, fingerprint);
            if (!current && this.#persistence) {
                const stored = this.#persistence.lookup(key, this.#now());
                if (stored) {
                    current = this.#restore(stored);
                    this.#pending.set(key, current);
                }
            }
        } catch (error) {
            if (error instanceof IdempotencyCacheError) throw error;
            throw this.#persistenceError(error);
        }
        if (!current) throw new IdempotencyOutcomeUnknownError(new Error("idempotency key is not reserved"));
        if (current.fingerprint !== fingerprint) throw this.#reuseError();
        if (current.state === "success") return;
        if (current.state !== "provisional") throw new IdempotencyOutcomeUnknownError();

        if (!current.hasValue) {
            throw new IdempotencyOutcomeUnknownError(new Error("provisional replay value is unavailable"));
        }
        let expiresAt: number;
        try {
            expiresAt = this.#persistSuccess(
                key,
                current.fingerprint,
                current.token,
                current.value as T,
                current.successTtlMs
            );
        } catch (error) {
            throw new IdempotencyOutcomeUnknownError(
                error instanceof SuccessPersistenceUnconfirmedError ? error.cause : error
            );
        }
        current.state = "success";
        current.expiresAt = expiresAt;
        this.#scheduleExpiry(key, current.token, current);
    }

    /**
     * Drop a confirmed success that a full store forgot to make room. The row is gone, and
     * SqliteIdempotencyStore.remove() refuses to delete a missing row, so an entry left in memory
     * would retry its removal every minute until restart.
     */
    #forgetEvictedSuccess(key: string): void {
        const entry = this.#pending.get(key);
        if (!entry || entry.state !== "success") return;
        if (entry.timer) clearTimeout(entry.timer);
        this.#pending.delete(key);
    }

    /** Run work once per key+fingerprint, replaying its bounded or fail-closed outcome. */
    run(key: string, fingerprint: string, work: (lease: IdempotencyLease) => Promise<T>): Promise<T> {
        if (key.length === 0 || Buffer.byteLength(key, "utf8") > this.#maxKeyBytes) {
            return Promise.reject(
                new IdempotencyCacheError(
                    "idempotency_key_invalid",
                    key.length === 0
                        ? "idempotency key must not be empty"
                        : `idempotency key exceeds the ${this.#maxKeyBytes}-byte limit`
                )
            );
        }
        if (fingerprint.length === 0) {
            return Promise.reject(
                new IdempotencyCacheError("idempotency_key_invalid", "idempotency request fingerprint must not be empty")
            );
        }

        let existing: IdempotencyEntry<T> | undefined;
        try {
            existing = this.#existingFor(key, fingerprint);
        } catch (error) {
            return Promise.reject(
                error instanceof IdempotencyCacheError ? error : this.#persistenceError(error)
            );
        }
        if (existing) return existing.promise;

        const token = randomUUID();
        if (this.#persistence) {
            let reserved: IdempotencyReserveResult<T>;
            try {
                reserved = this.#persistence.reserve(key, fingerprint, token, this.#now(), this.#maxEntries);
            } catch (error) {
                return Promise.reject(this.#persistenceError(error));
            }
            if (reserved.kind === "existing") {
                if (reserved.entry.fingerprint !== fingerprint) return Promise.reject(this.#reuseError());
                const restored = this.#restore(reserved.entry);
                this.#pending.set(key, restored);
                return restored.promise;
            }
            if (reserved.kind === "capacity") {
                return Promise.reject(
                    new IdempotencyCacheError(
                        "idempotency_capacity_exhausted",
                        "send idempotency capacity is temporarily exhausted"
                    )
                );
            }
            for (const evicted of reserved.evictedKeys ?? []) this.#forgetEvictedSuccess(evicted);
        } else if (this.#pending.size >= this.#maxEntries) {
            return Promise.reject(
                new IdempotencyCacheError(
                    "idempotency_capacity_exhausted",
                    "send idempotency capacity is temporarily exhausted"
                )
            );
        }

        let resolveWork!: (value: T | PromiseLike<T>) => void;
        let rejectWork!: (reason?: unknown) => void;
        const promise = new Promise<T>((resolve, reject) => {
            resolveWork = resolve;
            rejectWork = reject;
        });
        const entry: IdempotencyEntry<T> = {
            token,
            fingerprint,
            promise,
            expiresAt: null,
            state: "reserved",
            hasValue: false,
            owned: true,
            settled: false,
            evictRequested: false,
            retainRejectionRequested: false
        };
        this.#pending.set(key, entry);
        const lease: IdempotencyLease = {
            attemptGuid: token,
            evict: () => this.#requestScopedEviction(key, token),
            retainRejection: () => this.#requestRetainedRejection(key, token),
            retainSuccessFor: ttlMs => this.#requestSuccessTtl(key, token, ttlMs),
            deferSettlement: () => this.#deferSettlement(key, token)
        };

        let owner: Promise<T>;
        try {
            owner = Promise.resolve(work(lease));
        } catch (error) {
            owner = Promise.reject(error);
        }
        void owner.then(
            value => {
                const current = this.#pending.get(key);
                if (!current || current.token !== token) {
                    resolveWork(value);
                    return;
                }
                current.settled = true;
                current.hasValue = true;
                current.value = value;
                if (current.evictRequested) {
                    if (this.#tryDeleteCurrent(key, token)) {
                        resolveWork(value);
                    } else {
                        rejectWork(this.#persistUnknown(key, token, current));
                    }
                    return;
                }
                if (current.deferred) {
                    current.deferred.value = value;
                    current.deferred.hasValue = true;
                    if (current.deferred.outcome) {
                        const applied = this.#applyDeferredOutcome(key, token, current, current.deferred);
                        if (applied.kind === "success") resolveWork(value);
                        else rejectWork(applied.error);
                        return;
                    }
                    try {
                        this.#persistence?.settleProvisional(key, token, value);
                    } catch (error) {
                        rejectWork(this.#persistUnknown(key, token, current, error));
                        return;
                    }
                    current.state = "provisional";
                    resolveWork(value);
                    return;
                }

                let expiresAt: number;
                try {
                    expiresAt = this.#persistSuccess(
                        key,
                        current.fingerprint,
                        token,
                        value,
                        current.successTtlMs
                    );
                } catch (error) {
                    rejectWork(
                        this.#persistUnknown(
                            key,
                            token,
                            current,
                            error instanceof SuccessPersistenceUnconfirmedError ? error.cause : error,
                            error instanceof SuccessPersistenceUnconfirmedError ? error.expiresAt : undefined
                        )
                    );
                    return;
                }
                current.state = "success";
                current.expiresAt = expiresAt;
                this.#scheduleExpiry(key, token, current);
                resolveWork(value);
            },
            error => {
                const current = this.#pending.get(key);
                if (!current || current.token !== token) {
                    rejectWork(error);
                    return;
                }
                current.settled = true;
                // An authoritative downstream failure can arrive while the original send owner is
                // still pending. Its exact-generation release wins over a later ambiguous rejection;
                // otherwise retainRejection() could resurrect a terminal attempt as an unknown row.
                if (current.evictRequested) {
                    if (this.#tryDeleteCurrent(key, token)) {
                        rejectWork(error);
                    } else {
                        rejectWork(this.#persistUnknown(key, token, current, error));
                    }
                    return;
                }
                if (current.deferred) {
                    const deferredError = current.deferred.outcome;
                    if (deferredError?.kind === "not_dispatched" && this.#tryDeleteCurrent(key, token)) {
                        rejectWork(deferredError.error ?? error);
                    } else {
                        rejectWork(
                            this.#persistUnknown(
                                key,
                                token,
                                current,
                                deferredError && "error" in deferredError ? deferredError.error : error
                            )
                        );
                    }
                    return;
                }
                if (current.retainRejectionRequested) {
                    rejectWork(this.#persistUnknown(key, token, current, error));
                    return;
                }
                if (!this.#tryDeleteCurrent(key, token)) {
                    rejectWork(this.#persistUnknown(key, token, current, error));
                    return;
                }
                rejectWork(error);
            }
        );
        return promise;
    }
}
