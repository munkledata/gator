/**
 * Correlates request transaction ids with their responses.
 *
 * The legacy server keeps an unbounded, never-pruned `promises` array scanned
 * O(n) per response — a memory leak and a slowdown. This is a bounded `Map` with
 * eviction on resolve/reject/timeout and a hard per-transaction timeout (the legacy
 * used a single hardcoded 2-minute window).
 */
export const MAX_PENDING_TRANSACTIONS = 64;

/** Admission failed before a request was registered or dispatched. */
export class TransactionCapacityError extends Error {
    constructor() {
        super("transaction capacity is temporarily exhausted");
        this.name = "TransactionCapacityError";
    }
}

export class TransactionManager<T = unknown> {
    readonly #pending = new Map<string, { resolve: (v: T) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    readonly #defaultTimeoutMs: number;
    readonly #maxPending: number;

    constructor(defaultTimeoutMs = 30_000, maxPending = MAX_PENDING_TRANSACTIONS) {
        if (!Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > MAX_PENDING_TRANSACTIONS) {
            throw new Error(`transaction capacity must be an integer between 1 and ${MAX_PENDING_TRANSACTIONS}`);
        }
        this.#defaultTimeoutMs = defaultTimeoutMs;
        this.#maxPending = maxPending;
    }

    /** Register a transaction and return a promise that settles on resolve/reject/timeout. */
    create(id: string, timeoutMs = this.#defaultTimeoutMs): Promise<T> {
        // This check deliberately occurs before allocating a Promise, timer, or Map entry. Existing
        // transactions keep their full lifetime; overload rejects only the new, undispatched work.
        if (this.#pending.size >= this.#maxPending) throw new TransactionCapacityError();
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new Error(`transaction "${id}" timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
            this.#pending.set(id, { resolve, reject, timer });
        });
    }

    resolve(id: string, value: T): boolean {
        const entry = this.#pending.get(id);
        if (!entry) return false;
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        entry.resolve(value);
        return true;
    }

    reject(id: string, error: Error): boolean {
        const entry = this.#pending.get(id);
        if (!entry) return false;
        clearTimeout(entry.timer);
        this.#pending.delete(id);
        entry.reject(error);
        return true;
    }

    /** Fail every pending transaction (e.g. on disconnect). */
    rejectAll(error: Error): void {
        for (const entry of this.#pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(error);
        }
        this.#pending.clear();
    }

    get size(): number {
        return this.#pending.size;
    }
}
