/**
 * Hard per-file cap for RCS media, matching Google's ~100 MB platform limit. Checked BEFORE the
 * whole-file base64 read: without it an oversized upload was buffered into memory (base64 ≈
 * +33%) only to die at the sidecar's JSON body cap with an opaque "invalid JSON body" → 500 —
 * and a multi-GB video (the multipart limit is 2 GiB, sized for iMessage) was an OOM risk.
 * A clean 413 tells the client this is permanent: retrying the same file cannot succeed.
 */
export const RCS_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** Background RCS relays are independent of body receipt, so they need their own bounded budget. */
export const DEFAULT_RCS_MEDIA_DISPATCH_CONCURRENCY = 1;
/** Charge the encoded payload held by bbd/Undici; one maximum-sized RCS file fits exactly. */
export const DEFAULT_RCS_MEDIA_DISPATCH_MAX_ENCODED_BYTES = 4 * Math.ceil(RCS_MEDIA_MAX_BYTES / 3);
/**
 * Uploads that may wait for the media slot in production. A multi-file share used to fail every
 * file but one with a retryable 503 while the first was still being relayed to Google.
 */
export const RCS_MEDIA_DISPATCH_QUEUE_MAX_WAITERS = 4;
/**
 * Longest one upload waits for the slot. Gator's uploader stops waiting for a response 60 s after it
 * finishes sending, so a refusal must reach it well before that. A background retry allows 60 s for
 * its whole attempt, so for it this holds only when the upload itself is short; otherwise the app
 * times out first and retries under the same key (see docs/RCS_RUNBOOK.md).
 */
export const RCS_MEDIA_DISPATCH_QUEUE_MAX_WAIT_MS = 40_000;

/** Node's longest timer delay; a longer one fires almost at once instead. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function positiveSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
    return value;
}

function nonNegativeSafeInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
    return value;
}

export function base64EncodedByteLength(rawBytes: number): number {
    nonNegativeSafeInteger(rawBytes, "rawBytes");
    const encodedBytes = 4 * Math.ceil(rawBytes / 3);
    if (!Number.isSafeInteger(encodedBytes)) {
        throw new RangeError("base64 encoded byte length must be a safe integer");
    }
    return encodedBytes;
}

export type RcsMediaDispatchErrorType = "rcs_dispatch_too_large" | "rcs_dispatch_busy";

/**
 * Why a busy request was turned away: an immediate caller found the slot taken or an upload already
 * waiting (`busy`), no room was left to wait (`line_full`), the wait reached its limit
 * (`wait_limit`), or shutdown closed the gate (`closed`). Clients get the same busy response for
 * each. Only the upload route logs the reason, for every upload the waiting line turns away
 * (`line_full`, `wait_limit` or `closed`); callers refused by {@link RcsMediaDispatchGate.acquire}
 * are not logged.
 */
export type RcsMediaDispatchRefusal = "busy" | "line_full" | "wait_limit" | "closed";

export class RcsMediaDispatchError extends Error {
    readonly status: 413 | 503;
    readonly retryable: boolean;

    constructor(
        readonly type: RcsMediaDispatchErrorType,
        message: string,
        /** Set on every busy refusal. */
        readonly refusal?: RcsMediaDispatchRefusal
    ) {
        super(message);
        this.name = "RcsMediaDispatchError";
        this.status = type === "rcs_dispatch_too_large" ? 413 : 503;
        this.retryable = this.status === 503;
    }
}

export interface RcsMediaDispatchGateOptions {
    maxConcurrent?: number;
    maxEncodedBytes?: number;
    /** Uploads that may wait for capacity in arrival order; 0 (the default) refuses at once. */
    maxWaiters?: number;
    /** Longest one upload waits before it is refused as busy. */
    maxWaitMs?: number;
}

/** Capacity held for one upload until its sender takes it over, or until it is given back. */
export interface RcsMediaDispatchReservation {
    /** Hand the capacity to the sender, who must call the returned release. Allowed once. */
    take(): () => void;
    /** Give the capacity back unless the sender took it. Safe to call more than once. */
    release(): void;
}

interface RcsMediaDispatchWaiter {
    readonly encodedBytes: number;
    admit(): void;
    refuse(error: unknown): void;
}

function busyError(refusal: RcsMediaDispatchRefusal): RcsMediaDispatchError {
    return new RcsMediaDispatchError(
        "rcs_dispatch_busy",
        "RCS media dispatch capacity is temporarily exhausted",
        refusal
    );
}

function reservationFor(release: () => void): RcsMediaDispatchReservation {
    let held = true;
    return {
        take: () => {
            if (!held) throw new Error("RCS media dispatch reservation is no longer held");
            held = false;
            return release;
        },
        release: () => {
            if (!held) return;
            held = false;
            release();
        }
    };
}

/**
 * Bounds RCS media work that outlives the HTTP request's immediate acknowledgement.
 *
 * The normal upload gate is released once request staging ends so a slow Google relay cannot block
 * iMessage uploads. This separate gate instead owns the encoded in-memory payload until sendMedia
 * settles, including its timeout/failure paths.
 *
 * Uploads may wait for capacity in arrival order ({@link reserve}), up to `maxWaiters` of them for at
 * most `maxWaitMs` each, counted from when each joins the line. Immediate callers ({@link acquire}:
 * the JSON sends, and an upload that skipped the line because its key looked recorded, when `run`
 * then starts new work) never wait and never pass a waiting upload, so while uploads keep arriving
 * they are refused, for roughly as long as those uploads' relays take. Shutdown {@link close}s the
 * gate, which turns away everyone waiting and every later caller.
 */
export class RcsMediaDispatchGate {
    readonly #maxConcurrent: number;
    readonly #maxEncodedBytes: number;
    readonly #maxWaiters: number;
    readonly #maxWaitMs: number;
    readonly #waiters: RcsMediaDispatchWaiter[] = [];
    #active = 0;
    #reservedEncodedBytes = 0;
    #closed = false;

    constructor(options: RcsMediaDispatchGateOptions = {}) {
        this.#maxConcurrent = positiveSafeInteger(
            options.maxConcurrent ?? DEFAULT_RCS_MEDIA_DISPATCH_CONCURRENCY,
            "maxConcurrent"
        );
        this.#maxEncodedBytes = positiveSafeInteger(
            options.maxEncodedBytes ?? DEFAULT_RCS_MEDIA_DISPATCH_MAX_ENCODED_BYTES,
            "maxEncodedBytes"
        );
        this.#maxWaiters = nonNegativeSafeInteger(options.maxWaiters ?? 0, "maxWaiters");
        this.#maxWaitMs = positiveSafeInteger(options.maxWaitMs ?? RCS_MEDIA_DISPATCH_QUEUE_MAX_WAIT_MS, "maxWaitMs");
        if (this.#maxWaitMs > MAX_TIMER_DELAY_MS) {
            throw new RangeError(`maxWaitMs must be at most ${MAX_TIMER_DELAY_MS}`);
        }
    }

    get active(): number {
        return this.#active;
    }

    get reservedEncodedBytes(): number {
        return this.#reservedEncodedBytes;
    }

    /** Uploads currently waiting for capacity. */
    get waiting(): number {
        return this.#waiters.length;
    }

    /** Charge capacity now or refuse as busy; never passes an upload that is already waiting. */
    acquire(encodedBytes: number): () => void {
        this.#assertWithinBudget(encodedBytes);
        if (this.#closed) throw busyError("closed");
        if (this.#waiters.length > 0 || !this.#fits(encodedBytes)) throw busyError("busy");
        return this.#charge(encodedBytes);
    }

    /**
     * Reserve capacity for one upload, waiting in arrival order while it is busy. Rejects at once
     * with `rcs_dispatch_too_large` when the upload exceeds the byte budget; as busy when the line
     * is full, after `maxWaitMs`, or once the gate is closed; and with the signal's reason when the
     * caller gives up first.
     */
    reserve(encodedBytes: number, signal?: AbortSignal): Promise<RcsMediaDispatchReservation> {
        try {
            this.#assertWithinBudget(encodedBytes);
        } catch (error) {
            return Promise.reject(error);
        }
        if (signal?.aborted) return Promise.reject(signal.reason);
        if (this.#closed) return Promise.reject(busyError("closed"));
        if (this.#waiters.length === 0 && this.#fits(encodedBytes)) {
            return Promise.resolve(reservationFor(this.#charge(encodedBytes)));
        }
        if (this.#waiters.length >= this.#maxWaiters) return Promise.reject(busyError("line_full"));
        return new Promise<RcsMediaDispatchReservation>((resolve, reject) => {
            const leave = (): void => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                const index = this.#waiters.indexOf(waiter);
                if (index >= 0) this.#waiters.splice(index, 1);
            };
            const waiter: RcsMediaDispatchWaiter = {
                encodedBytes,
                admit: () => {
                    leave();
                    resolve(reservationFor(this.#charge(encodedBytes)));
                },
                refuse: error => {
                    leave();
                    reject(error);
                    // If this upload was first in line, the next one may fit now.
                    this.#admitWaiting();
                }
            };
            const onAbort = (): void => waiter.refuse(signal?.reason);
            const timer = setTimeout(() => waiter.refuse(busyError("wait_limit")), this.#maxWaitMs);
            timer.unref?.();
            signal?.addEventListener("abort", onAbort, { once: true });
            this.#waiters.push(waiter);
        });
    }

    /**
     * Turn away everyone waiting and every later caller (shutdown). Taken capacity drains as usual.
     * A closed gate stays closed: the daemon never restarts in place, the shell starts a new process.
     */
    close(): void {
        this.#closed = true;
        for (const waiter of this.#waiters.slice()) waiter.refuse(busyError("closed"));
    }

    #assertWithinBudget(encodedBytes: number): void {
        nonNegativeSafeInteger(encodedBytes, "encodedBytes");
        if (encodedBytes > this.#maxEncodedBytes) {
            throw new RcsMediaDispatchError(
                "rcs_dispatch_too_large",
                "RCS media exceeds the background dispatch byte budget"
            );
        }
    }

    #fits(encodedBytes: number): boolean {
        return this.#active < this.#maxConcurrent && this.#reservedEncodedBytes <= this.#maxEncodedBytes - encodedBytes;
    }

    #charge(encodedBytes: number): () => void {
        this.#active += 1;
        this.#reservedEncodedBytes += encodedBytes;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.#active -= 1;
            this.#reservedEncodedBytes -= encodedBytes;
            this.#admitWaiting();
        };
    }

    /** Let waiting uploads in, first come first served, while the first in line fits. */
    #admitWaiting(): void {
        while (!this.#closed) {
            const next = this.#waiters[0];
            if (!next || !this.#fits(next.encodedBytes)) return;
            next.admit();
        }
    }
}
