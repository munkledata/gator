import type { Logger } from "../../core/logger";
import {
    OutboundCircuitBreaker,
    OutboundConcurrencyGate,
    OutboundRequestError,
    assertOutboundResponseTarget,
    discardOutboundResponse,
    endpointLogLabel,
    pinnedOutboundRequest,
    readBoundedResponseText,
    safeOutboundErrorCode,
    validateOutboundTarget,
    withOutboundTimeout,
    type OutboundFailureCode,
    type OutboundResolver,
    type OutboundResponseLike
} from "../../networking/outboundRequest";
import type { WebPushTransport } from "../WebPushProvider";
import { PushHttpError } from "../pushErrors";
import { encryptAes128gcm } from "./encrypt";
import { vapidAuthorization } from "./vapid";

export interface VapidConfig {
    publicKey: string;
    privateKey: string;
    subject: string;
}

export type TestOnlyWebPushFetch = (
    url: string,
    init: {
        method: string;
        headers: Record<string, string>;
        body: Uint8Array;
        redirect: "manual";
        signal: AbortSignal;
    }
) => Promise<OutboundResponseLike & { peerAddress: string }>;

export interface WebPushSenderDeps {
    /** Live VAPID config accessor (null when keys aren't configured). */
    vapid: () => VapidConfig | null;
    logger: Logger;
    /** Resolver-aware test double only. Production always uses the pinned socket transport. */
    testOnlyFetch?: TestOnlyWebPushFetch;
    resolver?: OutboundResolver;
    /** Push TTL in seconds (how long the push service retains an undelivered message). */
    ttlSeconds?: number;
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
    maxResponseBytes?: number;
    /**
     * Optional extra allowlist. Mandatory DNS and public-address validation always runs again
     * immediately before the send.
    */
    allow?: (url: string) => boolean;
    /** Finite shutdown budget for sends accepted before admission closes. */
    stopDrainMs?: number;
}

export type ManagedWebPushTransport = WebPushTransport & {
    start(): Promise<void>;
    stop(): Promise<void>;
    status(): WebPushTransportStatus;
};

/** Secret- and target-free local ownership facts used by the supervised health adapter. */
export interface WebPushTransportStatus {
    phase: WebPushLifecyclePhase;
    hasCurrentWork: boolean;
    hasRetiredWork: boolean;
}

interface WebPushGeneration {
    readonly id: number;
    readonly controller: AbortController;
    readonly gate: OutboundConcurrencyGate;
    readonly breaker: OutboundCircuitBreaker;
    readonly pending: Set<Promise<void>>;
}

interface WebPushAdmission {
    readonly subscription: {
        endpoint: string;
        keys: { p256dh: string; auth: string };
    };
    readonly body: string;
    readonly urgency: "normal" | "high";
    readonly vapid: VapidConfig;
    readonly endpointId: string;
}

type WebPushLifecyclePhase = "open" | "stopping" | "stopped";

const DEFAULT_STOP_DRAIN_MS = 1_000;
/**
 * The largest body one aes128gcm record can carry: 4,096 bytes minus the 16-byte tag and the
 * 1-byte delimiter (see encrypt.ts).
 */
const WEB_PUSH_MAX_BODY_BYTES = 4_079;

/**
 * A real {@link WebPushTransport}: encrypts the payload (RFC 8291), signs the VAPID
 * Authorization header (RFC 8292), and POSTs the binary body to the subscription
 * endpoint. Replaces the inert stub — previously no transport was supplied, so Web Push
 * silently no-op'd even when enabled (audit "built but not mounted").
 */
export function createWebPushTransport(deps: WebPushSenderDeps): ManagedWebPushTransport {
    const sender = new ManagedWebPushSender(deps);
    const transport = ((subscription, body, opts) =>
        sender.send(subscription, body, opts)) as ManagedWebPushTransport;
    transport.start = () => sender.start();
    transport.stop = () => sender.stop();
    transport.status = () => sender.status();
    return transport;
}

class ManagedWebPushSender {
    readonly #vapid: WebPushSenderDeps["vapid"];
    readonly #request: (
        target: Awaited<ReturnType<typeof validateOutboundTarget>>,
        init: Parameters<TestOnlyWebPushFetch>[1]
    ) => Promise<OutboundResponseLike>;
    readonly #resolver?: OutboundResolver;
    readonly #allow?: (url: string) => boolean;
    readonly #log: Logger;
    readonly #ttl: string;
    readonly #timeoutMs: number;
    readonly #stopDrainMs: number;
    readonly #maxRequestBytes: number;
    readonly #maxResponseBytes: number;
    readonly #createGate: () => OutboundConcurrencyGate;
    readonly #createBreaker: () => OutboundCircuitBreaker;
    #generationSequence = 0;
    #generation: WebPushGeneration;
    #phase: WebPushLifecyclePhase = "open";
    #intent = 0;
    #stopPromise: Promise<void> | null = null;
    // Retain accepted work across generation replacement. A timed-out old generation must remain
    // visible to health after start() installs a fresh current generation.
    readonly #allPending = new Set<Promise<void>>();

    constructor(deps: WebPushSenderDeps) {
        this.#vapid = deps.vapid;
        this.#request = deps.testOnlyFetch
            ? (target, init) => deps.testOnlyFetch!(target.url.href, init)
            : pinnedOutboundRequest;
        this.#resolver = deps.resolver;
        this.#allow = deps.allow;
        this.#log = deps.logger.child({ component: "WebPushSender" });
        this.#ttl = String(deps.ttlSeconds ?? 2_419_200); // 4 weeks
        this.#timeoutMs = boundedInteger(deps.requestTimeoutMs, 10_000, 1, 30_000);
        this.#stopDrainMs = boundedInteger(deps.stopDrainMs, DEFAULT_STOP_DRAIN_MS, 1, 30_000);
        // A body that cannot fit one encrypted record is refused in send() as REQUEST_TOO_LARGE,
        // before it is queued, encrypted or counted against the endpoint's circuit breaker.
        this.#maxRequestBytes = boundedInteger(
            deps.maxRequestBytes,
            WEB_PUSH_MAX_BODY_BYTES,
            1,
            WEB_PUSH_MAX_BODY_BYTES
        );
        this.#maxResponseBytes = boundedInteger(deps.maxResponseBytes, 4 * 1024, 0, 64 * 1024);
        const maxConcurrent = boundedInteger(deps.maxConcurrent, 8, 1, 32);
        const maxQueued = boundedInteger(deps.maxQueued, 64, 0, 256);
        this.#createGate = () => new OutboundConcurrencyGate(maxConcurrent, maxQueued);
        this.#createBreaker = () =>
            new OutboundCircuitBreaker({
                failureThreshold: deps.circuitFailureThreshold,
                cooldownMs: deps.circuitCooldownMs,
                failureWindowMs: deps.circuitFailureWindowMs,
                maxEntries: deps.circuitMaxEntries,
                now: deps.circuitNow
            });
        this.#generation = this.#newGeneration();
    }

    send(
        subscription: Parameters<WebPushTransport>[0],
        body: string,
        opts: Parameters<WebPushTransport>[2]
    ): Promise<void> {
        const generation = this.#generation;
        if (!this.#owns(generation)) return Promise.reject(new OutboundRequestError("CANCELLED"));

        let admission: WebPushAdmission;
        try {
            // Copy every caller/config-owned value before the operation can queue or yield. A
            // mutable device/config object must not change the endpoint/key pair of this send.
            const keys = subscription.keys;
            const vapid = this.#vapid();
            if (!vapid?.publicKey || !vapid?.privateKey) {
                return Promise.reject(
                    new Error("Web Push is not configured (no VAPID keys) — generate them first")
                );
            }
            const endpoint = subscription.endpoint;
            if (Buffer.byteLength(body, "utf8") > this.#maxRequestBytes) {
                return Promise.reject(new OutboundRequestError("REQUEST_TOO_LARGE"));
            }
            admission = {
                subscription: {
                    endpoint,
                    keys: { p256dh: keys.p256dh, auth: keys.auth }
                },
                body,
                urgency: opts.urgency === "high" ? "high" : "normal",
                vapid: {
                    publicKey: vapid.publicKey,
                    privateKey: vapid.privateKey,
                    subject: vapid.subject
                },
                endpointId: endpointLogLabel(endpoint).id
            };
        } catch (error) {
            return Promise.reject(error);
        }

        // Synchronous insertion makes the admission visible to stop() before any send code reaches
        // its first await. The task owns only its captured generation and immutable admission.
        const operation = Promise.resolve().then(() => this.#sendOwned(generation, admission));
        generation.pending.add(operation);
        this.#allPending.add(operation);
        void operation.then(
            () => {
                generation.pending.delete(operation);
                this.#allPending.delete(operation);
            },
            () => {
                generation.pending.delete(operation);
                this.#allPending.delete(operation);
            }
        );
        return operation;
    }

    async #sendOwned(generation: WebPushGeneration, admission: WebPushAdmission): Promise<void> {
        if (!this.#owns(generation)) throw new OutboundRequestError("CANCELLED");
        try {
            await generation.gate.run(async () => {
                if (!this.#owns(generation)) throw new OutboundRequestError("CANCELLED");
                if (!generation.breaker.tryAcquire(admission.endpointId)) {
                    throw new OutboundRequestError("CIRCUIT_OPEN");
                }
                try {
                    await withOutboundTimeout(
                        this.#timeoutMs,
                        async signal => {
                            this.#assertAttemptOwned(generation, signal);
                            if (this.#allow && !this.#allow(admission.subscription.endpoint)) {
                                throw new OutboundRequestError("ALLOWLIST_REJECTED");
                            }
                            const validated = await validateOutboundTarget(admission.subscription.endpoint, {
                                resolver: this.#resolver,
                                httpsOnly: true
                            });
                            // A resolver can ignore cancellation. Fence the actual transport at the
                            // final post-resolution boundary, including ordinary request timeout.
                            this.#assertAttemptOwned(generation, signal);
                            const encrypted = encryptAes128gcm(
                                Buffer.from(admission.body, "utf8"),
                                admission.subscription.keys.p256dh,
                                admission.subscription.keys.auth
                            );
                            const authorization = vapidAuthorization({
                                endpoint: validated.url.href,
                                subject: admission.vapid.subject,
                                publicKey: admission.vapid.publicKey,
                                privateKey: admission.vapid.privateKey
                            });
                            this.#assertAttemptOwned(generation, signal);

                            const response = await this.#request(validated, {
                                method: "POST",
                                headers: {
                                    Authorization: authorization,
                                    "Content-Encoding": "aes128gcm",
                                    "Content-Type": "application/octet-stream",
                                    TTL: this.#ttl,
                                    Urgency: admission.urgency
                                },
                                body: encrypted.body,
                                redirect: "manual",
                                signal
                            });
                            if (!this.#attemptOwned(generation, signal)) {
                                await discardOutboundResponse(response);
                                throw new OutboundRequestError("CANCELLED");
                            }
                            try {
                                assertOutboundResponseTarget(response, validated);
                            } catch (error) {
                                await discardOutboundResponse(response);
                                throw error;
                            }
                            this.#assertAttemptOwned(generation, signal);
                            if (response.ok) {
                                await discardOutboundResponse(response);
                                this.#assertAttemptOwned(generation, signal);
                                return;
                            }

                            await readBoundedResponseText(response, this.#maxResponseBytes);
                            this.#assertAttemptOwned(generation, signal);
                            // 404/410 mean the subscription is gone — carry the status so the
                            // registry prunes it. 429/5xx are transient; 401/403 are retained.
                            const status = safeHttpStatus(response.status);
                            this.#log.debug(`web push delivery rejected; status=${status}`);
                            throw new PushHttpError(
                                `Web Push send failed: HTTP ${response.status}`,
                                response.status
                            );
                        },
                        generation.controller.signal
                    );
                    if (!this.#owns(generation)) throw new OutboundRequestError("CANCELLED");
                    generation.breaker.recordSuccess(admission.endpointId);
                } catch (error) {
                    if (!this.#owns(generation)) throw new OutboundRequestError("CANCELLED");
                    if (error instanceof PushHttpError) {
                        if (retryableStatus(error.status)) generation.breaker.recordFailure(admission.endpointId);
                        else generation.breaker.recordSuccess(admission.endpointId);
                        throw error;
                    }
                    const code = safeOutboundErrorCode(error);
                    if (transientFailure(code)) generation.breaker.recordFailure(admission.endpointId);
                    else generation.breaker.recordSuccess(admission.endpointId);
                    throw new OutboundRequestError(code);
                }
            });
        } catch (error) {
            if (!this.#owns(generation)) throw new OutboundRequestError("CANCELLED");
            if (error instanceof PushHttpError || error instanceof OutboundRequestError) throw error;
            throw new OutboundRequestError(safeOutboundErrorCode(error));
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

    /** Report only local lifecycle/work ownership; never endpoints, breaker keys, counts, or VAPID data. */
    status(): WebPushTransportStatus {
        const currentPending = this.#generation.pending.size;
        return {
            phase: this.#phase,
            hasCurrentWork: currentPending > 0,
            hasRetiredWork: this.#allPending.size > currentPending
        };
    }

    stop(): Promise<void> {
        this.#intent += 1;
        if (this.#stopPromise) return this.#stopPromise;

        const generation = this.#generation;
        this.#phase = "stopping";
        // Establish the exact shared fence before aborting; abort listeners may settle work
        // synchronously and re-enter lifecycle methods.
        const stopping = Promise.resolve().then(() => this.#drainGeneration(generation));
        this.#stopPromise = stopping;
        void stopping.then(
            () => this.#finishStop(generation),
            () => this.#finishStop(generation)
        );
        // Register the stopped transition before aborting. A synchronous abort listener may
        // request start(); its continuation must run after this transition, not before it.
        generation.controller.abort();
        return stopping;
    }

    #newGeneration(): WebPushGeneration {
        return {
            id: ++this.#generationSequence,
            controller: new AbortController(),
            gate: this.#createGate(),
            breaker: this.#createBreaker(),
            pending: new Set()
        };
    }

    #owns(generation: WebPushGeneration): boolean {
        return (
            this.#phase === "open" &&
            this.#generation === generation &&
            !generation.controller.signal.aborted
        );
    }

    #attemptOwned(generation: WebPushGeneration, signal: AbortSignal): boolean {
        return this.#owns(generation) && !signal.aborted;
    }

    #assertAttemptOwned(generation: WebPushGeneration, signal: AbortSignal): void {
        if (!this.#attemptOwned(generation, signal)) throw new OutboundRequestError("CANCELLED");
    }

    #startIfCurrent(intent: number): void {
        if (this.#intent !== intent || this.#phase !== "stopped") return;
        this.#generation = this.#newGeneration();
        this.#phase = "open";
        this.#stopPromise = null;
    }

    #finishStop(generation: WebPushGeneration): void {
        if (this.#generation === generation && this.#phase === "stopping") this.#phase = "stopped";
    }

    async #drainGeneration(generation: WebPushGeneration): Promise<void> {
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
                this.#log.warn("web push transport stop drain expired; outcome=incomplete");
            } catch {
                // A broken logger cannot change the fixed incomplete-shutdown result.
            }
            throw new Error("web push transport shutdown did not complete");
        }
    }
}

function safeHttpStatus(status: number): number | "invalid" {
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : "invalid";
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function retryableStatus(status: number): boolean {
    return status === 408 || status === 425 || status === 429 || status >= 500;
}

function transientFailure(code: OutboundFailureCode): boolean {
    return code === "DNS_LOOKUP_FAILED"
        || code === "DNS_NO_ANSWERS"
        || code === "TIMEOUT"
        || code === "RESPONSE_TOO_LARGE"
        || code === "RESPONSE_READ_FAILED"
        || code === "NETWORK_ERROR";
}
