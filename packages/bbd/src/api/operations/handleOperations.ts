import { z } from "zod";
import { defineContractOperation, type Operation, type OperationErrorContract } from "../Operation";
import type { IMessageAvailabilityReader } from "../../private-api/IMessageAvailabilityReader";

const AvailabilityResultSchema = z.object({ available: z.boolean() }).strict();
const E164AddressSchema = z.string().regex(/^\+[1-9][0-9]{1,14}$/);
const EmailAddressSchema = z.string().max(254).email();
const IMessageAvailabilityInputSchema = z
    .object({ address: z.union([E164AddressSchema, EmailAddressSchema]) })
    .strict();

const DEFAULT_MAX_LOOKUPS_PER_SOURCE = 60;
const DEFAULT_MAX_LOOKUPS_GLOBALLY = 240;
const DEFAULT_LOOKUP_WINDOW_MS = 60_000;
const DEFAULT_MAX_TRACKED_SOURCES = 128;
const DEFAULT_MAX_ACTIVE_LOOKUPS = 2;

export interface IMessageAvailabilityAdmissionGateOptions {
    maxPerSource?: number;
    maxGlobally?: number;
    windowMs?: number;
    maxSources?: number;
    maxActive?: number;
    /** Injectable wall clock for deterministic tests. */
    now?: () => number;
}

export interface IMessageAvailabilityAdmissionGate {
    /** Reserve one lookup. A null result means no helper request may be dispatched. */
    tryAcquire(sourceKey: string): (() => void) | null;
}

/** Fixed-memory, non-queuing admission gate for the read-only IDS lookup. */
export class FixedWindowIMessageAvailabilityAdmissionGate implements IMessageAvailabilityAdmissionGate {
    readonly #sourceCounts = new Map<string, number>();
    readonly #maxPerSource: number;
    readonly #maxGlobally: number;
    readonly #windowMs: number;
    readonly #maxSources: number;
    readonly #maxActive: number;
    readonly #now: () => number;
    #windowStartedAt: number | undefined;
    #globalCount = 0;
    #overflowCount = 0;
    #active = 0;

    constructor(options: IMessageAvailabilityAdmissionGateOptions = {}) {
        this.#maxPerSource = positiveInteger(options.maxPerSource, DEFAULT_MAX_LOOKUPS_PER_SOURCE, "maxPerSource");
        this.#maxGlobally = positiveInteger(options.maxGlobally, DEFAULT_MAX_LOOKUPS_GLOBALLY, "maxGlobally");
        this.#windowMs = positiveInteger(options.windowMs, DEFAULT_LOOKUP_WINDOW_MS, "windowMs");
        this.#maxSources = positiveInteger(options.maxSources, DEFAULT_MAX_TRACKED_SOURCES, "maxSources");
        this.#maxActive = positiveInteger(options.maxActive, DEFAULT_MAX_ACTIVE_LOOKUPS, "maxActive");
        this.#now = options.now ?? Date.now;
    }

    tryAcquire(sourceKey: string): (() => void) | null {
        this.#resetExpiredWindow(this.#now());
        if (this.#active >= this.#maxActive || this.#globalCount >= this.#maxGlobally) return null;

        const boundedKey = boundedSourceKey(sourceKey);
        if (boundedKey !== undefined) {
            const current = this.#sourceCounts.get(boundedKey);
            if (current !== undefined) {
                if (current >= this.#maxPerSource) return null;
                this.#sourceCounts.set(boundedKey, current + 1);
            } else if (this.#sourceCounts.size < this.#maxSources) {
                this.#sourceCounts.set(boundedKey, 1);
            } else {
                if (this.#overflowCount >= this.#maxPerSource) return null;
                this.#overflowCount += 1;
            }
        } else {
            if (this.#overflowCount >= this.#maxPerSource) return null;
            this.#overflowCount += 1;
        }

        this.#globalCount += 1;
        this.#active += 1;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.#active -= 1;
        };
    }

    #resetExpiredWindow(now: number): void {
        if (
            this.#windowStartedAt !== undefined &&
            now >= this.#windowStartedAt &&
            now - this.#windowStartedAt < this.#windowMs
        ) {
            return;
        }
        this.#windowStartedAt = now;
        this.#sourceCounts.clear();
        this.#globalCount = 0;
        this.#overflowCount = 0;
    }
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
    const resolved = value ?? fallback;
    if (!Number.isSafeInteger(resolved) || resolved <= 0) {
        throw new RangeError(`${name} must be a positive safe integer`);
    }
    return resolved;
}

function boundedSourceKey(value: string): string | undefined {
    if (value.length === 0 || value.length > 128 || Buffer.byteLength(value, "utf8") > 128) return undefined;
    return value;
}

const IMESSAGE_AVAILABILITY_UNAVAILABLE_ERROR = {
    status: 503,
    type: "imessage_availability_unavailable",
    retryable: true,
    description: "The reviewed read-only Messages helper is absent, starting, or disconnected.",
    exampleMessage: "iMessage availability lookup is temporarily unavailable",
    fallbackMessage: "iMessage availability lookup is temporarily unavailable"
} as const satisfies OperationErrorContract;

const IMESSAGE_AVAILABILITY_CAPACITY_ERROR = {
    status: 503,
    type: "imessage_availability_capacity",
    retryable: true,
    description: "The read-only Messages lookup rate or active-concurrency limit was reached.",
    exampleMessage: "iMessage availability lookup capacity is temporarily exhausted",
    fallbackMessage: "iMessage availability lookup capacity is temporarily exhausted"
} as const satisfies OperationErrorContract;

class IMessageAvailabilityCapacityError extends Error {
    readonly status = IMESSAGE_AVAILABILITY_CAPACITY_ERROR.status;
    readonly type = IMESSAGE_AVAILABILITY_CAPACITY_ERROR.type;
    readonly retryable = IMESSAGE_AVAILABILITY_CAPACITY_ERROR.retryable;

    constructor() {
        super(IMESSAGE_AVAILABILITY_CAPACITY_ERROR.exampleMessage);
        this.name = "IMessageAvailabilityCapacityError";
    }
}

export interface HandleOperationDeps {
    imessageAvailability: IMessageAvailabilityReader;
    /** Shared gate for this operation set; callers may inject a deterministic test gate. */
    admissionGate?: IMessageAvailabilityAdmissionGate;
}

/** One read-only IDS lookup isolated from every Private API mutation and helper event path. */
export function buildHandleOperations(deps: HandleOperationDeps): Operation[] {
    const admissionGate = deps.admissionGate ?? new FixedWindowIMessageAvailabilityAdmissionGate();
    return [
        defineContractOperation({
            name: "check-imessage-availability",
            method: "POST",
            path: "/api/v1/handle/availability/imessage",
            auth: true,
            rejectHttpQuery: true,
            deviceScopes: ["messages:read"],
            input: IMessageAvailabilityInputSchema,
            outputSchema: AvailabilityResultSchema,
            errors: [IMESSAGE_AVAILABILITY_UNAVAILABLE_ERROR, IMESSAGE_AVAILABILITY_CAPACITY_ERROR],
            summary: "Check bounded phone/email reachability through the read-only Messages helper",
            handler: async (ctx, input) => {
                const release = admissionGate.tryAcquire(ctx.rateLimitKey);
                if (!release) throw new IMessageAvailabilityCapacityError();
                try {
                    return { available: await deps.imessageAvailability.check(input.address) };
                } finally {
                    release();
                }
            }
        })
    ];
}
