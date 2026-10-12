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

export class RcsMediaDispatchError extends Error {
    readonly status: 413 | 503;
    readonly retryable: boolean;

    constructor(
        readonly type: RcsMediaDispatchErrorType,
        message: string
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
}

/**
 * Bounds RCS media work that outlives the HTTP request's immediate acknowledgement.
 *
 * The normal upload gate is released once request staging ends so a slow Google relay cannot block
 * iMessage uploads. This separate gate instead owns the encoded in-memory payload until sendMedia
 * settles, including its timeout/failure paths.
 */
export class RcsMediaDispatchGate {
    readonly #maxConcurrent: number;
    readonly #maxEncodedBytes: number;
    #active = 0;
    #reservedEncodedBytes = 0;

    constructor(options: RcsMediaDispatchGateOptions = {}) {
        this.#maxConcurrent = positiveSafeInteger(
            options.maxConcurrent ?? DEFAULT_RCS_MEDIA_DISPATCH_CONCURRENCY,
            "maxConcurrent"
        );
        this.#maxEncodedBytes = positiveSafeInteger(
            options.maxEncodedBytes ?? DEFAULT_RCS_MEDIA_DISPATCH_MAX_ENCODED_BYTES,
            "maxEncodedBytes"
        );
    }

    get active(): number {
        return this.#active;
    }

    get reservedEncodedBytes(): number {
        return this.#reservedEncodedBytes;
    }

    acquire(encodedBytes: number): () => void {
        nonNegativeSafeInteger(encodedBytes, "encodedBytes");
        if (encodedBytes > this.#maxEncodedBytes) {
            throw new RcsMediaDispatchError(
                "rcs_dispatch_too_large",
                "RCS media exceeds the background dispatch byte budget"
            );
        }
        if (this.#active >= this.#maxConcurrent || this.#reservedEncodedBytes > this.#maxEncodedBytes - encodedBytes) {
            throw new RcsMediaDispatchError(
                "rcs_dispatch_busy",
                "RCS media dispatch capacity is temporarily exhausted"
            );
        }

        this.#active += 1;
        this.#reservedEncodedBytes += encodedBytes;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.#active -= 1;
            this.#reservedEncodedBytes -= encodedBytes;
        };
    }
}
