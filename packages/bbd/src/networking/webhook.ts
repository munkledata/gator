import { createHmac } from "node:crypto";
import type { Logger } from "../core/logger";
import type { HealthStatus } from "../core/lifecycle";
import {
    OutboundCircuitBreaker,
    OutboundConcurrencyGate,
    OutboundRequestError,
    assertOutboundResponseTarget,
    discardOutboundResponse,
    endpointLogLabel,
    pinnedOutboundRequest,
    safeOutboundErrorCode,
    validateOutboundTarget,
    withOutboundTimeout,
    type OutboundFailureCode,
    type OutboundResolver,
    type OutboundResponseLike
} from "./outboundRequest";

export { isPublicHttpUrl, isPublicHttpsUrl } from "./outboundRequest";

export interface WebhookEvent {
    type: string;
    data: unknown;
}

export interface WebhookTarget {
    url: string;
    /** When set, the body is signed and sent as `X-BB-Signature: sha256=<hex>`. */
    secret?: string;
}

export type TestOnlyWebhookFetch = (
    url: string,
    init: {
        method: string;
        headers: Record<string, string>;
        body: string;
        redirect: "manual";
        signal: AbortSignal;
    }
) => Promise<OutboundResponseLike & { peerAddress: string }>;

export interface WebhookDispatcherOptions {
    logger: Logger;
    /** Resolver-aware test double only. Production always uses the pinned socket transport. */
    testOnlyFetch?: TestOnlyWebhookFetch;
    resolver?: OutboundResolver;
    maxRetries?: number;
    requestTimeoutMs?: number;
    maxConcurrent?: number;
    maxQueued?: number;
    circuitFailureThreshold?: number;
    circuitCooldownMs?: number;
    circuitFailureWindowMs?: number;
    circuitMaxEntries?: number;
    /** Injectable monotonic clock for deterministic circuit-breaker tests. */
    circuitNow?: () => number;
    maxRequestBytes?: number;
    /** Sensitive webhook delivery is HTTPS-only by default. */
    httpsOnly?: boolean;
    /** Optional extra endpoint allowlist, applied on every attempt after the mandatory SSRF guard. */
    allow?: (url: string) => boolean;
    /** Injected for testable backoff (defaults to setTimeout). */
    sleep?: (ms: number) => Promise<void>;
    /** Finite shutdown budget for work accepted before admission closes. */
    stopDrainMs?: number;
}

interface WebhookGeneration {
    readonly id: number;
    readonly controller: AbortController;
    readonly gate: OutboundConcurrencyGate;
    readonly breaker: OutboundCircuitBreaker;
    readonly pending: Set<Promise<boolean>>;
}

type WebhookLifecyclePhase = "open" | "stopping" | "stopped";

const DEFAULT_STOP_DRAIN_MS = 1_000;

/**
 * Delivers webhooks with HMAC-SHA256 signing, retry/backoff, and an SSRF
 * allow-list — none of which the legacy `webhookService` has (it fires once,
 * unsigned, at any URL).
 */
export class WebhookDispatcher {
    readonly #logger: Logger;
    readonly #request: (
        target: Awaited<ReturnType<typeof validateOutboundTarget>>,
        init: Parameters<TestOnlyWebhookFetch>[1]
    ) => Promise<OutboundResponseLike>;
    readonly #resolver?: OutboundResolver;
    readonly #maxRetries: number;
    readonly #requestTimeoutMs: number;
    readonly #maxRequestBytes: number;
    readonly #httpsOnly: boolean;
    readonly #allow?: (url: string) => boolean;
    readonly #sleep: (ms: number) => Promise<void>;
    readonly #stopDrainMs: number;
    readonly #createGate: () => OutboundConcurrencyGate;
    readonly #createBreaker: () => OutboundCircuitBreaker;
    #generationSequence = 0;
    #generation: WebhookGeneration;
    #phase: WebhookLifecyclePhase = "open";
    #intent = 0;
    #stopPromise: Promise<void> | null = null;

    constructor(opts: WebhookDispatcherOptions) {
        this.#logger = opts.logger.child({ component: "WebhookDispatcher" });
        this.#request = opts.testOnlyFetch
            ? (target, init) => opts.testOnlyFetch!(target.url.href, init)
            : pinnedOutboundRequest;
        this.#resolver = opts.resolver;
        this.#maxRetries = boundedInteger(opts.maxRetries, 2, 0, 3);
        this.#requestTimeoutMs = boundedInteger(opts.requestTimeoutMs, 10_000, 1, 30_000);
        this.#maxRequestBytes = boundedInteger(opts.maxRequestBytes, 1024 * 1024, 1, 4 * 1024 * 1024);
        this.#httpsOnly = opts.httpsOnly ?? true;
        this.#allow = opts.allow;
        this.#sleep = opts.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
        this.#stopDrainMs = boundedInteger(opts.stopDrainMs, DEFAULT_STOP_DRAIN_MS, 1, 30_000);
        const maxConcurrent = boundedInteger(opts.maxConcurrent, 4, 1, 32);
        const maxQueued = boundedInteger(opts.maxQueued, 32, 0, 256);
        this.#createGate = () => new OutboundConcurrencyGate(maxConcurrent, maxQueued);
        this.#createBreaker = () =>
            new OutboundCircuitBreaker({
                failureThreshold: opts.circuitFailureThreshold,
                cooldownMs: opts.circuitCooldownMs,
                failureWindowMs: opts.circuitFailureWindowMs,
                maxEntries: opts.circuitMaxEntries,
                now: opts.circuitNow
            });
        this.#generation = this.#newGeneration();
    }

    sign(body: string, secret: string): string {
        return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    }

    dispatch(target: WebhookTarget, event: WebhookEvent): Promise<boolean> {
        const generation = this.#generation;
        if (!this.#owns(generation)) return Promise.resolve(false);

        // Defer execution by one microtask so the accepted logical delivery is present in the
        // generation's work set before any of its code reaches a first await.
        const operation = Promise.resolve().then(() => this.#dispatchOwned(generation, target, event));
        generation.pending.add(operation);
        void operation.then(
            () => generation.pending.delete(operation),
            () => generation.pending.delete(operation)
        );
        return operation;
    }

    /** Local dispatcher ownership only; endpoint availability remains per-delivery evidence. */
    health(): HealthStatus {
        if (this.#phase === "open") {
            return this.#owns(this.#generation)
                ? {
                      ok: true,
                      detail: "Webhook delivery admission is open",
                      classification: { state: "healthy", requirement: "optional" }
                  }
                : {
                      ok: false,
                      detail: "Webhook delivery ownership is unavailable",
                      classification: { state: "unhealthy", requirement: "optional" }
                  };
        }
        if (this.#phase === "stopping") {
            return {
                ok: false,
                detail: "Webhook delivery is stopping",
                classification: { state: "degraded", requirement: "optional" }
            };
        }
        return {
            ok: false,
            detail: "Webhook delivery is stopped",
            classification: { state: "unhealthy", requirement: "optional" }
        };
    }

    async #dispatchOwned(
        generation: WebhookGeneration,
        target: WebhookTarget,
        event: WebhookEvent
    ): Promise<boolean> {
        const endpointKey = endpointLogLabel(target.url).id;
        const body = JSON.stringify(event);
        if (Buffer.byteLength(body, "utf8") > this.#maxRequestBytes) {
            if (!this.#owns(generation)) return false;
            this.#logger.warn("webhook delivery rejected; code=REQUEST_TOO_LARGE");
            return false;
        }
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (target.secret) headers["X-BB-Signature"] = this.sign(body, target.secret);

        try {
            // One admission covers the complete logical delivery, including retry sleeps. This
            // prevents retrying endpoints from multiplying the configured concurrency bound.
            return await generation.gate.run(async () => {
                if (!this.#owns(generation)) return false;
                for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
                    if (!this.#owns(generation)) return false;
                    if (!generation.breaker.tryAcquire(endpointKey)) {
                        this.#logger.debug(
                            `webhook delivery skipped; code=CIRCUIT_OPEN attempt=${attempt + 1}`
                        );
                        return false;
                    }

                    try {
                        const res = await withOutboundTimeout(
                            this.#requestTimeoutMs,
                            async signal => {
                                if (this.#allow && !this.#allow(target.url)) {
                                    throw new OutboundRequestError("ALLOWLIST_REJECTED");
                                }
                                const validated = await validateOutboundTarget(target.url, {
                                    resolver: this.#resolver,
                                    httpsOnly: this.#httpsOnly
                                });
                                // A resolver can ignore cancellation. Fence the actual network
                                // dispatch at the last boundary after DNS and before fetch/socket I/O.
                                if (signal.aborted || !this.#owns(generation)) {
                                    throw new OutboundRequestError("CANCELLED");
                                }
                                const response = await this.#request(validated, {
                                    method: "POST",
                                    headers,
                                    body,
                                    redirect: "manual",
                                    signal
                                });
                                if (signal.aborted || !this.#owns(generation)) {
                                    await discardOutboundResponse(response);
                                    throw new OutboundRequestError("CANCELLED");
                                }
                                try {
                                    assertOutboundResponseTarget(response, validated);
                                } catch (error) {
                                    await discardOutboundResponse(response);
                                    throw error;
                                }
                                await discardOutboundResponse(response);
                                return response;
                            },
                            generation.controller.signal
                        );
                        if (!this.#owns(generation)) return false;
                        if (res.ok) {
                            generation.breaker.recordSuccess(endpointKey);
                            return true;
                        }
                        this.#logger.debug(
                            `webhook delivery response rejected; status=${safeHttpStatus(res.status)} attempt=${attempt + 1}`
                        );
                        if (!retryableStatus(res.status)) {
                            generation.breaker.recordSuccess(endpointKey);
                            return false;
                        }
                        generation.breaker.recordFailure(endpointKey);
                    } catch (error) {
                        if (!this.#owns(generation)) return false;
                        const code = safeOutboundErrorCode(error);
                        if (transientFailure(code)) generation.breaker.recordFailure(endpointKey);
                        else generation.breaker.recordSuccess(endpointKey);
                        this.#logger.debug(
                            `webhook delivery attempt failed; code=${code} attempt=${attempt + 1}`
                        );
                        if (permanentFailure(code)) return false;
                    }
                    if (attempt < this.#maxRetries) {
                        if (!(await this.#waitForRetry(generation, 2 ** attempt * 250))) return false;
                    }
                }
                return false;
            });
        } catch (error) {
            if (!this.#owns(generation)) return false;
            const code = safeOutboundErrorCode(error);
            this.#logger.debug(`webhook delivery admission failed; code=${code}`);
            return false;
        }
    }

    start(): Promise<void> {
        const intent = ++this.#intent;
        if (this.#phase === "open") return Promise.resolve();
        if (this.#phase === "stopping" && this.#stopPromise) {
            return this.#stopPromise.then(
                () => this.#startIfCurrent(intent),
                () => this.#startIfCurrent(intent)
            );
        }
        this.#startIfCurrent(intent);
        return Promise.resolve();
    }

    stop(): Promise<void> {
        this.#intent += 1;
        if (this.#stopPromise) return this.#stopPromise;

        const generation = this.#generation;
        this.#phase = "stopping";
        // Install the exact shared promise before aborting. Abort listeners may synchronously call
        // back into this dispatcher, and must observe closed admission plus the established fence.
        const stopping = Promise.resolve().then(() => this.#drainGeneration(generation));
        this.#stopPromise = stopping;
        generation.controller.abort();
        void stopping.then(
            () => this.#finishStop(generation),
            () => this.#finishStop(generation)
        );
        return stopping;
    }

    #newGeneration(): WebhookGeneration {
        return {
            id: ++this.#generationSequence,
            controller: new AbortController(),
            gate: this.#createGate(),
            breaker: this.#createBreaker(),
            pending: new Set()
        };
    }

    #owns(generation: WebhookGeneration): boolean {
        return (
            this.#phase === "open" &&
            this.#generation === generation &&
            !generation.controller.signal.aborted
        );
    }

    #startIfCurrent(intent: number): void {
        if (this.#intent !== intent || this.#phase !== "stopped") return;
        this.#generation = this.#newGeneration();
        this.#phase = "open";
        this.#stopPromise = null;
    }

    #finishStop(generation: WebhookGeneration): void {
        if (this.#generation === generation && this.#phase === "stopping") this.#phase = "stopped";
    }

    async #waitForRetry(generation: WebhookGeneration, delayMs: number): Promise<boolean> {
        if (!this.#owns(generation)) return false;
        const signal = generation.controller.signal;
        const sleeping = Promise.resolve()
            .then(() => this.#sleep(delayMs))
            .then(
                () => ({ kind: "slept" as const }),
                error => ({ kind: "failed" as const, error })
            );
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<{ kind: "aborted" }>(resolve => {
            onAbort = () => resolve({ kind: "aborted" });
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
            const outcome = await Promise.race([sleeping, aborted]);
            if (outcome.kind === "aborted" || !this.#owns(generation)) return false;
            if (outcome.kind === "failed") throw outcome.error;
            return true;
        } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort);
        }
    }

    async #drainGeneration(generation: WebhookGeneration): Promise<void> {
        const accepted = [...generation.pending];
        if (accepted.length === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const drained = await Promise.race([
            Promise.allSettled(accepted).then(() => true),
            new Promise<false>(resolve => {
                timer = setTimeout(() => resolve(false), this.#stopDrainMs);
            })
        ]);
        if (timer) clearTimeout(timer);
        if (!drained) {
            try {
                this.#logger.warn("webhook dispatcher stop drain expired; outcome=incomplete");
            } catch {
                // A custom logger cannot change the fixed incomplete-shutdown result.
            }
            throw new Error("webhook dispatcher shutdown did not complete");
        }
    }
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function retryableStatus(status: number): boolean {
    return status === 408 || status === 425 || status === 429 || status >= 500;
}

function safeHttpStatus(status: number): number | "invalid" {
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : "invalid";
}

function permanentFailure(code: OutboundFailureCode): boolean {
    return code === "INVALID_URL"
        || code === "DISALLOWED_SCHEME"
        || code === "URL_USERINFO"
        || code === "RESERVED_HOSTNAME"
        || code === "ALLOWLIST_REJECTED"
        || code === "NON_PUBLIC_ADDRESS"
        || code === "PEER_ADDRESS_MISMATCH"
        || code === "UNEXPECTED_REDIRECT"
        || code === "CONCURRENCY_LIMIT"
        || code === "CIRCUIT_OPEN"
        || code === "REQUEST_TOO_LARGE";
}

function transientFailure(code: OutboundFailureCode): boolean {
    return code === "DNS_LOOKUP_FAILED"
        || code === "DNS_NO_ANSWERS"
        || code === "TIMEOUT"
        || code === "RESPONSE_TOO_LARGE"
        || code === "RESPONSE_READ_FAILED"
        || code === "NETWORK_ERROR";
}
