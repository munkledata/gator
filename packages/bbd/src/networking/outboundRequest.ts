import { isPublicHttpsUrl } from "@bluebubbles/admin-contract";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type RequestOptions as HttpRequestOptions } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { createConnection as createTcpConnection, isIP, type Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { checkServerIdentity, connect as connectTls, type TLSSocket } from "node:tls";

export { isPublicHttpsUrl };

export interface ResolvedAddress {
    address: string;
    family: number;
}

export type OutboundResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export const systemOutboundResolver: OutboundResolver = hostname =>
    lookup(hostname, { all: true, verbatim: true });

export type OutboundFailureCode =
    | "INVALID_URL"
    | "DISALLOWED_SCHEME"
    | "URL_USERINFO"
    | "RESERVED_HOSTNAME"
    | "ALLOWLIST_REJECTED"
    | "DNS_LOOKUP_FAILED"
    | "DNS_NO_ANSWERS"
    | "NON_PUBLIC_ADDRESS"
    | "PEER_ADDRESS_MISMATCH"
    | "UNEXPECTED_REDIRECT"
    | "TIMEOUT"
    | "CONCURRENCY_LIMIT"
    | "CIRCUIT_OPEN"
    | "REQUEST_TOO_LARGE"
    | "RESPONSE_TOO_LARGE"
    | "RESPONSE_READ_FAILED"
    | "CANCELLED"
    | "NETWORK_ERROR";

/** An outbound error whose message and code never contain attacker-controlled URL data. */
export class OutboundRequestError extends Error {
    constructor(readonly code: OutboundFailureCode) {
        super(`outbound request failed (${code})`);
        this.name = "OutboundRequestError";
    }
}

const IPV4_BLOCKED: ReadonlyArray<readonly [number, number]> = [
    [0x00000000, 8], // current network / unspecified
    [0x0a000000, 8], // RFC 1918
    [0x64400000, 10], // shared address space / CGNAT
    [0x7f000000, 8], // loopback
    [0xa9fe0000, 16], // link-local
    [0xac100000, 12], // RFC 1918
    [0xc0000000, 24], // IETF protocol assignments
    [0xc0000200, 24], // documentation
    [0xc01fc400, 24], // AS112-v4
    [0xc034c100, 24], // AMT
    [0xc0586300, 24], // deprecated 6to4 relay anycast
    [0xc0a80000, 16], // RFC 1918
    [0xc0af3000, 24], // AS112 direct delegation
    [0xc6120000, 15], // benchmarking
    [0xc6336400, 24], // documentation
    [0xcb007100, 24], // documentation
    [0xe0000000, 3] // multicast and reserved 224/4 + 240/4
];

function parseIpv4(address: string): number | null {
    const parts = address.split(".");
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const octet = Number(part);
        if (octet < 0 || octet > 255) return null;
        value = value * 256 + octet;
    }
    return value >>> 0;
}

function ipv4InCidr(value: number, network: number, prefix: number): boolean {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return ((value & mask) >>> 0) === ((network & mask) >>> 0);
}

function parseIpv6(address: string): bigint | null {
    let source = address.toLowerCase();
    if (source.includes("%") || isIP(source) !== 6) return null;

    if (source.includes(".")) {
        const lastColon = source.lastIndexOf(":");
        const v4 = parseIpv4(source.slice(lastColon + 1));
        if (lastColon < 0 || v4 === null) return null;
        source = `${source.slice(0, lastColon)}:${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
    }

    const halves = source.split("::");
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missing = 8 - head.length - tail.length;
    if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
    const words = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
    if (words.length !== 8 || words.some(word => !/^[0-9a-f]{1,4}$/.test(word))) return null;

    let value = 0n;
    for (const word of words) value = (value << 16n) | BigInt(Number.parseInt(word, 16));
    return value;
}

function ipv6InCidr(value: bigint, network: bigint, prefix: number): boolean {
    const shift = BigInt(128 - prefix);
    return (value >> shift) === (network >> shift);
}

const IPV6_BLOCKED: ReadonlyArray<readonly [bigint, number]> = [
    [parseIpv6("::")!, 96], // unspecified and deprecated IPv4-compatible space
    [parseIpv6("::ffff:0:0")!, 96], // IPv4-mapped
    [parseIpv6("64:ff9b::")!, 96], // well-known NAT64
    [parseIpv6("64:ff9b:1::")!, 48], // local-use NAT64
    [parseIpv6("100::")!, 64], // discard-only
    [parseIpv6("2001::")!, 23], // IETF protocol assignments, including Teredo/ORCHID
    [parseIpv6("2001:db8::")!, 32], // documentation
    [parseIpv6("2002::")!, 16], // 6to4
    [parseIpv6("2620:4f:8000::")!, 48], // direct-delegation AS112 service
    [parseIpv6("3ffe::")!, 16], // returned 6bone space
    [parseIpv6("3fff::")!, 20], // documentation
    [parseIpv6("5f00::")!, 16], // segment-routing local-use block
    [parseIpv6("fc00::")!, 7], // unique-local
    [parseIpv6("fe80::")!, 10], // link-local
    [parseIpv6("fec0::")!, 10], // deprecated site-local
    [parseIpv6("ff00::")!, 8] // multicast
];

/** True only for globally routable unicast IP literals. Invalid input fails closed. */
export function isPublicIpAddress(address: string): boolean {
    const v4 = parseIpv4(address);
    if (v4 !== null) return !IPV4_BLOCKED.some(([network, prefix]) => ipv4InCidr(v4, network, prefix));
    const v6 = parseIpv6(address);
    if (v6 !== null) {
        // IANA currently assigns globally routable IPv6 unicast addresses only from 2000::/3.
        if (!ipv6InCidr(v6, parseIpv6("2000::")!, 3)) return false;
        return !IPV6_BLOCKED.some(([network, prefix]) => ipv6InCidr(v6, network, prefix));
    }
    return false;
}

function ipKey(address: string): string | null {
    const v4 = parseIpv4(address);
    if (v4 !== null) return `4:${v4}`;
    const v6 = parseIpv6(address);
    return v6 === null ? null : `6:${v6.toString(16)}`;
}

interface ParsedOutboundUrl {
    url: URL;
    hostname: string;
    literalFamily: number;
}

function canonicalHostname(hostname: string): string {
    return hostname
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/g, "")
        .toLowerCase();
}

function parseOutboundUrl(raw: string, httpsOnly: boolean): ParsedOutboundUrl {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new OutboundRequestError("INVALID_URL");
    }
    const allowedProtocol = httpsOnly
        ? url.protocol === "https:"
        : url.protocol === "https:" || url.protocol === "http:";
    if (!allowedProtocol) {
        throw new OutboundRequestError("DISALLOWED_SCHEME");
    }
    if (url.username || url.password) throw new OutboundRequestError("URL_USERINFO");
    url.hash = "";

    const hostname = canonicalHostname(url.hostname);
    if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
        throw new OutboundRequestError("RESERVED_HOSTNAME");
    }
    const literalFamily = isIP(hostname);
    if (literalFamily !== 0 && !isPublicIpAddress(hostname)) {
        throw new OutboundRequestError("NON_PUBLIC_ADDRESS");
    }
    return { url, hostname, literalFamily };
}

/** Fast registration-time guard. DNS answers are deliberately checked again at send time. */
export function isPublicHttpUrl(raw: string): boolean {
    try {
        parseOutboundUrl(raw, false);
        return true;
    } catch {
        return false;
    }
}

export interface ValidatedOutboundTarget {
    url: URL;
    addresses: readonly string[];
}

/** Resolve every OS-visible answer and reject the entire hostname if any answer is non-public. */
export async function validateOutboundTarget(
    raw: string,
    options: { resolver?: OutboundResolver; httpsOnly?: boolean } = {}
): Promise<ValidatedOutboundTarget> {
    const parsed = parseOutboundUrl(raw, options.httpsOnly ?? true);
    if (parsed.literalFamily !== 0) return { url: parsed.url, addresses: [parsed.hostname] };

    let answers: readonly ResolvedAddress[];
    try {
        answers = await (options.resolver ?? systemOutboundResolver)(parsed.hostname);
    } catch {
        throw new OutboundRequestError("DNS_LOOKUP_FAILED");
    }
    if (answers.length === 0) throw new OutboundRequestError("DNS_NO_ANSWERS");

    const addresses: string[] = [];
    const seen = new Set<string>();
    for (const answer of answers) {
        const key = ipKey(answer.address);
        if (key === null || !isPublicIpAddress(answer.address)) {
            throw new OutboundRequestError("NON_PUBLIC_ADDRESS");
        }
        if (!seen.has(key)) {
            seen.add(key);
            addresses.push(answer.address);
        }
    }
    return { url: parsed.url, addresses };
}

export interface EndpointLogLabel {
    id: string;
    origin: string;
}

/** Log-safe endpoint identity: stable hash plus origin, never path, query, fragment, or userinfo. */
export function endpointLogLabel(raw: string): EndpointLogLabel {
    try {
        const url = new URL(raw);
        url.hash = "";
        const id = createHash("sha256").update(url.href).digest("hex").slice(0, 12);
        return { id, origin: url.origin };
    } catch {
        const id = createHash("sha256").update(raw).digest("hex").slice(0, 12);
        return { id, origin: "invalid-origin" };
    }
}

export function safeOutboundErrorCode(error: unknown): OutboundFailureCode {
    if (error instanceof OutboundRequestError) return error.code;
    if (
        (error instanceof DOMException && error.name === "AbortError") ||
        (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError")
    ) {
        return "TIMEOUT";
    }
    return "NETWORK_ERROR";
}

/**
 * Hard wall-clock deadline, optionally composed with a caller-owned lifecycle signal. After
 * aborting, briefly wait for the operation's teardown path before returning its admission slot.
 * The bounded grace still protects against a broken test seam or a resolver that ignores
 * AbortSignal entirely.
 */
export async function withOutboundTimeout<T>(
    timeoutMs: number,
    operation: (signal: AbortSignal) => Promise<T>,
    lifecycleSignal?: AbortSignal
): Promise<T> {
    const bounded = Number.isFinite(timeoutMs)
        ? Math.max(1, Math.min(30_000, Math.trunc(timeoutMs)))
        : 10_000;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let lifecycleAborted = false;
    let onLifecycleAbort: (() => void) | undefined;
    const timeoutToken = Symbol("outbound-timeout");
    const cancellationToken = Symbol("outbound-cancellation");
    const timeout = new Promise<typeof timeoutToken>(resolve => {
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            resolve(timeoutToken);
        }, bounded);
    });
    const cancellation = lifecycleSignal
        ? new Promise<typeof cancellationToken>(resolve => {
            onLifecycleAbort = (): void => {
                lifecycleAborted = true;
                controller.abort();
                resolve(cancellationToken);
            };
            if (lifecycleSignal.aborted) onLifecycleAbort();
            else lifecycleSignal.addEventListener("abort", onLifecycleAbort, { once: true });
        })
        : new Promise<never>(() => undefined);
    const result = Promise.resolve()
        .then(() => {
            // Do not invoke an injected transport after its owner has already stopped.
            if (lifecycleSignal?.aborted) throw new OutboundRequestError("CANCELLED");
            return operation(controller.signal);
        })
        .then(
            value => ({ kind: "success" as const, value }),
            error => ({ kind: "failure" as const, error })
        );
    try {
        const first = await Promise.race([result, timeout, cancellation]);
        if (first === timeoutToken || first === cancellationToken) {
            // Production pinned requests settle only after their ClientRequest closes. A short
            // fallback keeps the deadline bounded if an injected test double ignores cancellation.
            await Promise.race([
                result,
                new Promise<void>(resolve => {
                    graceTimer = setTimeout(resolve, 500);
                })
            ]);
            throw new OutboundRequestError(first === timeoutToken ? "TIMEOUT" : "CANCELLED");
        }
        if (first.kind === "failure") {
            if (timedOut) throw new OutboundRequestError("TIMEOUT");
            if (lifecycleAborted) throw new OutboundRequestError("CANCELLED");
            throw first.error;
        }
        if (timedOut) throw new OutboundRequestError("TIMEOUT");
        if (lifecycleAborted) throw new OutboundRequestError("CANCELLED");
        return first.value;
    } finally {
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        if (lifecycleSignal && onLifecycleAbort) {
            lifecycleSignal.removeEventListener("abort", onLifecycleAbort);
        }
    }
}

/** Small bounded semaphore: excess work is queued up to a fixed limit, then rejected. */
export class OutboundConcurrencyGate {
    readonly #maxConcurrent: number;
    readonly #maxQueued: number;
    readonly #waiters: Array<() => void> = [];
    #active = 0;

    constructor(maxConcurrent: number, maxQueued: number) {
        this.#maxConcurrent = Number.isFinite(maxConcurrent)
            ? Math.max(1, Math.min(64, Math.trunc(maxConcurrent)))
            : 1;
        this.#maxQueued = Number.isFinite(maxQueued)
            ? Math.max(0, Math.min(1_024, Math.trunc(maxQueued)))
            : 0;
    }

    async run<T>(operation: () => Promise<T>): Promise<T> {
        await this.#acquire();
        try {
            return await operation();
        } finally {
            this.#release();
        }
    }

    async #acquire(): Promise<void> {
        if (this.#active < this.#maxConcurrent) {
            this.#active += 1;
            return;
        }
        if (this.#waiters.length >= this.#maxQueued) {
            throw new OutboundRequestError("CONCURRENCY_LIMIT");
        }
        await new Promise<void>(resolve => this.#waiters.push(resolve));
    }

    #release(): void {
        const next = this.#waiters.shift();
        if (next) next();
        else this.#active -= 1;
    }
}

interface CircuitState {
    failures: number;
    openUntil: number;
    probeInFlight: boolean;
    expiresAt: number;
}

export interface OutboundCircuitBreakerOptions {
    /** Consecutive transient failures before the endpoint opens. Default 5. */
    failureThreshold?: number;
    /** How long an open endpoint is skipped before one half-open probe. Default 30 seconds. */
    cooldownMs?: number;
    /** Forget sub-threshold failures after this idle window. Default 60 seconds. */
    failureWindowMs?: number;
    /** Hard cap on endpoint state, preventing attacker-controlled URLs from growing memory. Default 512. */
    maxEntries?: number;
    now?: () => number;
}

/**
 * Small bounded per-endpoint circuit breaker. It owns no timers: callers check immediately before
 * a network attempt, and an expired circuit admits exactly one half-open probe. Endpoint keys should
 * be opaque fixed-size hashes (see {@link endpointLogLabel}), never raw URLs.
 */
export class OutboundCircuitBreaker {
    readonly #failureThreshold: number;
    readonly #cooldownMs: number;
    readonly #failureWindowMs: number;
    readonly #maxEntries: number;
    readonly #now: () => number;
    readonly #states = new Map<string, CircuitState>();

    constructor(options: OutboundCircuitBreakerOptions = {}) {
        this.#failureThreshold = boundedInteger(options.failureThreshold, 5, 1, 100);
        this.#cooldownMs = boundedInteger(options.cooldownMs, 30_000, 100, 5 * 60_000);
        this.#failureWindowMs = boundedInteger(options.failureWindowMs, 60_000, 100, 10 * 60_000);
        this.#maxEntries = boundedInteger(options.maxEntries, 512, 1, 4_096);
        // performance.now is monotonic: wall-clock corrections cannot extend or skip a circuit window.
        this.#now = options.now ?? (() => performance.now());
    }

    /** True when this request may proceed; false while open or while a half-open probe is running. */
    tryAcquire(endpointKey: string): boolean {
        const state = this.#states.get(endpointKey);
        if (!state) return true;
        const now = this.#now();
        if (state.openUntil === 0 && now >= state.expiresAt) {
            this.#states.delete(endpointKey);
            return true;
        }
        this.#touch(endpointKey, state);
        if (state.openUntil === 0) return true;
        if (now < state.openUntil || state.probeInFlight) return false;
        state.probeInFlight = true;
        return true;
    }

    recordSuccess(endpointKey: string): void {
        this.#states.delete(endpointKey);
    }

    recordFailure(endpointKey: string): void {
        const existing = this.#states.get(endpointKey);
        const now = this.#now();
        const state = existing ?? { failures: 0, openUntil: 0, probeInFlight: false, expiresAt: 0 };
        if (!existing) this.#makeRoom();

        if (state.openUntil > 0) {
            // A failed half-open probe reopens immediately for a full cooldown.
            state.failures = this.#failureThreshold;
            state.openUntil = now + this.#cooldownMs;
            state.probeInFlight = false;
            state.expiresAt = state.openUntil + this.#failureWindowMs;
        } else {
            if (now >= state.expiresAt) state.failures = 0;
            state.failures += 1;
            state.expiresAt = now + this.#failureWindowMs;
            if (state.failures >= this.#failureThreshold) {
                state.openUntil = now + this.#cooldownMs;
                state.probeInFlight = false;
            }
        }
        this.#touch(endpointKey, state);
    }

    #makeRoom(): void {
        if (this.#states.size < this.#maxEntries) return;
        const oldest = this.#states.keys().next().value as string | undefined;
        if (oldest !== undefined) this.#states.delete(oldest);
    }

    #touch(endpointKey: string, state: CircuitState): void {
        this.#states.delete(endpointKey);
        this.#states.set(endpointKey, state);
    }
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

export interface OutboundResponseLike {
    ok: boolean;
    status: number;
    url?: string;
    /** Actual connected peer. Target assertion fails closed when this is absent. */
    peerAddress?: string;
    /** Resolves after the underlying response/socket has closed. Production pinned responses set it. */
    closed?: Promise<void>;
    headers?: { get(name: string): string | null };
    body?: {
        getReader(): {
            read(): Promise<{ done: boolean; value?: Uint8Array }>;
            cancel(reason?: unknown): Promise<void>;
        };
        cancel(reason?: unknown): Promise<void>;
    } | null;
    text?: () => Promise<string>;
}

/** Bound per-response object/iteration overhead independently of the byte ceiling. */
const MAX_BOUNDED_RESPONSE_CHUNKS = 4_096;

export interface PinnedOutboundRequestInit {
    method: string;
    headers: Record<string, string>;
    body: string | Uint8Array;
    redirect: "manual";
    signal: AbortSignal;
}

type PinnedLookup = NonNullable<HttpRequestOptions["lookup"]>;
type RequestCreateConnection = NonNullable<HttpRequestOptions["createConnection"]>;

/**
 * Build the only resolver a pinned request may use. It returns the immutable address snapshot that
 * passed {@link validateOutboundTarget}; it never performs a second OS/DNS lookup where rebinding
 * could substitute a private address.
 */
export function createPinnedLookup(target: ValidatedOutboundTarget): PinnedLookup {
    const expectedHostname = canonicalHostname(target.url.hostname);
    const addresses = target.addresses.map(address => ({ address, family: isIP(address) }));

    return (hostname, options, callback): void => {
        if (canonicalHostname(hostname) !== expectedHostname || addresses.some(address => address.family === 0)) {
            callback(new OutboundRequestError("PEER_ADDRESS_MISMATCH"), "", 0);
            return;
        }
        const requestedFamily = typeof options.family === "number" ? options.family : 0;
        const eligible = requestedFamily === 4 || requestedFamily === 6
            ? addresses.filter(address => address.family === requestedFamily)
            : addresses;
        if (eligible.length === 0) {
            callback(new OutboundRequestError("PEER_ADDRESS_MISMATCH"), "", 0);
            return;
        }
        if (options.all) callback(null, eligible);
        else callback(null, eligible[0]!.address, eligible[0]!.family);
    };
}

/** Fail closed unless the connected socket is one of the public addresses validated for this send. */
export function assertOutboundPeerAddress(
    peerAddress: string | undefined,
    target: ValidatedOutboundTarget
): asserts peerAddress is string {
    assertPeerMatchesSnapshot(peerAddress, target);
    if (!isPublicIpAddress(peerAddress)) {
        throw new OutboundRequestError("PEER_ADDRESS_MISMATCH");
    }
}

function assertPeerMatchesSnapshot(
    peerAddress: string | undefined,
    target: ValidatedOutboundTarget
): asserts peerAddress is string {
    if (!peerAddress) throw new OutboundRequestError("PEER_ADDRESS_MISMATCH");
    const peer = ipKey(peerAddress);
    const validated = new Set(target.addresses.map(ipKey));
    if (peer === null || !validated.has(peer)) {
        throw new OutboundRequestError("PEER_ADDRESS_MISMATCH");
    }
}

type OutboundPeerAssertion = (
    peerAddress: string | undefined,
    target: ValidatedOutboundTarget
) => asserts peerAddress is string;

/**
 * Wrap an already peer-validated TCP socket in TLS. Kept separate so the security ordering is
 * explicit: callers must assert the raw socket first, before this function can send ClientHello.
 * Certificate chain and hostname verification remain mandatory, and SNI is sent only for DNS names.
 * @internal
 */
function upgradeOutboundTlsSocket(socket: Socket, hostname: string): TLSSocket {
    const expectedHostname = canonicalHostname(hostname);
    return connectTls({
        socket,
        rejectUnauthorized: true,
        ...(isIP(expectedHostname) === 0 ? { servername: expectedHostname } : {}),
        checkServerIdentity: (_servername, certificate) => checkServerIdentity(expectedHostname, certificate)
    });
}

/** Open raw TCP through the pinned lookup, assert the peer, and only then start TLS. */
function createPinnedTlsConnection(
    target: ValidatedOutboundTarget,
    signal: AbortSignal,
    assertPeer: OutboundPeerAssertion
): RequestCreateConnection {
    const hostname = canonicalHostname(target.url.hostname);
    const port = Number(target.url.port || 443);
    return (_options, oncreate) => {
        const rawSocket = createTcpConnection({
            host: hostname,
            port,
            lookup: createPinnedLookup(target),
            signal
        });
        let handedOff = false;
        const failBeforeTls = (error: Error): void => {
            if (handedOff) return;
            handedOff = true;
            oncreate(error, rawSocket);
        };
        rawSocket.once("error", failBeforeTls);
        rawSocket.once("connect", () => {
            if (handedOff) return;
            rawSocket.off("error", failBeforeTls);
            try {
                assertPeer(rawSocket.remoteAddress, target);
                const secureSocket = upgradeOutboundTlsSocket(rawSocket, hostname);
                handedOff = true;
                oncreate(null, secureSocket);
            } catch (error) {
                handedOff = true;
                rawSocket.destroy();
                oncreate(error instanceof Error ? error : new OutboundRequestError("NETWORK_ERROR"), rawSocket);
            }
        });
        // Asynchronous connection creation: the callback hands the verified TLS socket to the Agent.
        return undefined;
    };
}

/** A fresh, non-pooling Agent is required because `agent: false` ignores request-level connectors. */
function createPinnedHttpsAgent(
    target: ValidatedOutboundTarget,
    signal: AbortSignal,
    assertPeer: OutboundPeerAssertion
): HttpsAgent {
    const connector = createPinnedTlsConnection(target, signal, assertPeer);
    const agent = new HttpsAgent({ keepAlive: false, maxCachedSessions: 0, maxSockets: 1 });
    agent.createConnection = (options, callback) => {
        if (!callback) throw new OutboundRequestError("NETWORK_ERROR");
        return connector(options, callback);
    };
    return agent;
}

/**
 * Send one HTTP(S) request through a fresh connection pinned to the just-validated address snapshot.
 * The URL hostname remains unchanged, so HTTPS certificate verification, Host, and TLS SNI all use
 * the intended public hostname. No HTTP headers/body are flushed until the connected peer passes the
 * address assertion. Node's client never follows redirects, matching `redirect: "manual"`.
 */
export function pinnedOutboundRequest(
    target: ValidatedOutboundTarget,
    init: PinnedOutboundRequestInit
): Promise<OutboundResponseLike> {
    return pinnedOutboundRequestImpl(target, init, assertOutboundPeerAddress);
}

/**
 * Explicit deep-import adapter for local integration tests; it is not re-exported by the package.
 * The production requester has no policy/configuration argument that could select the loopback
 * peer rule. An import-usage guard in outboundRequest.test.ts prevents production references.
 * @internal
 */
export const outboundRequestTestAdapter = Object.freeze({
    createLoopbackPinnedRequest(): typeof pinnedOutboundRequest {
        return (target, init) => pinnedOutboundRequestImpl(target, init, (peerAddress, validatedTarget) => {
            assertPeerMatchesSnapshot(peerAddress, validatedTarget);
        });
    }
});

function adaptNodeResponseBody(
    response: Readable,
    closed: Promise<void>
): NonNullable<OutboundResponseLike["body"]> {
    const webBody = Readable.toWeb(response);
    return {
        getReader() {
            const reader = webBody.getReader();
            return {
                async read(): Promise<{ done: boolean; value?: Uint8Array }> {
                    const chunk = await reader.read();
                    if (chunk.done) return { done: true };
                    if (!(chunk.value instanceof Uint8Array)) {
                        await reader.cancel().catch(() => undefined);
                        throw new OutboundRequestError("RESPONSE_READ_FAILED");
                    }
                    return { done: false, value: chunk.value };
                },
                async cancel(reason?: unknown): Promise<void> {
                    await reader.cancel(reason);
                    await closed;
                }
            };
        },
        async cancel(reason?: unknown): Promise<void> {
            await webBody.cancel(reason);
            await closed;
        }
    };
}

function pinnedOutboundRequestImpl(
    target: ValidatedOutboundTarget,
    init: PinnedOutboundRequestInit,
    assertPeer: OutboundPeerAssertion
): Promise<OutboundResponseLike> {
    // Copy both pieces before any asynchronous work so neither a mutable URL object nor an array
    // supplied by another internal caller can change what this particular request was approved for.
    const pinnedTarget: ValidatedOutboundTarget = {
        url: new URL(target.url.href),
        addresses: [...target.addresses]
    };
    return new Promise((resolve, reject) => {
        const protocol = pinnedTarget.url.protocol;
        if (protocol !== "https:" && protocol !== "http:") {
            reject(new OutboundRequestError("DISALLOWED_SCHEME"));
            return;
        }

        const payload = typeof init.body === "string" ? Buffer.from(init.body, "utf8") : Buffer.from(init.body);
        const headers = { ...init.headers };
        for (const name of Object.keys(headers)) {
            if (name.toLowerCase() === "host" || name.toLowerCase() === "content-length") {
                delete headers[name];
            }
        }
        // These framing/identity headers are transport-owned and cannot be overridden by a caller.
        headers.Host = pinnedTarget.url.host;
        headers["Content-Length"] = String(payload.byteLength);

        let settled = false;
        let pendingError: unknown;
        let peerAddress: string | undefined;
        let bodySent = false;
        let transportClosed = Promise.resolve();
        const request = protocol === "https:" ? httpsRequest : httpRequest;
        const agent = protocol === "https:"
            ? createPinnedHttpsAgent(pinnedTarget, init.signal, assertPeer)
            : false;
        const req = request(
            pinnedTarget.url,
            {
                method: init.method,
                headers,
                signal: init.signal,
                agent,
                ...(protocol === "http:" ? { lookup: createPinnedLookup(pinnedTarget) } : {})
            },
            response => {
                if (!bodySent || !peerAddress) {
                    const targetError = new OutboundRequestError("PEER_ADDRESS_MISMATCH");
                    pendingError = targetError;
                    response.destroy(targetError);
                    return;
                }
                settled = true;
                const status = response.statusCode ?? 0;
                const closed = transportClosed;
                resolve({
                    ok: status >= 200 && status < 300,
                    status,
                    url: pinnedTarget.url.href,
                    peerAddress,
                    closed,
                    headers: {
                        get(name: string): string | null {
                            const value = response.headers[name.toLowerCase()];
                            if (value === undefined) return null;
                            return Array.isArray(value) ? value.join(", ") : String(value);
                        }
                    },
                    body: adaptNodeResponseBody(response, closed)
                });
            }
        );

        req.once("socket", socket => {
            transportClosed = new Promise<void>(resolve => socket.once("close", resolve));
            const readyEvent = protocol === "https:" ? "secureConnect" : "connect";
            socket.once(readyEvent, () => {
                try {
                    assertPeer(socket.remoteAddress, pinnedTarget);
                    peerAddress = socket.remoteAddress;
                    bodySent = true;
                    req.end(payload);
                } catch (error) {
                    pendingError = error;
                    req.destroy(error instanceof Error ? error : undefined);
                }
            });
        });
        req.once("error", error => {
            pendingError = error;
        });
        req.once("close", () => {
            void transportClosed.then(() => {
                if (settled) return;
                settled = true;
                reject(pendingError ?? new OutboundRequestError("NETWORK_ERROR"));
            });
        });
    });
}

export async function discardOutboundResponse(response: OutboundResponseLike): Promise<void> {
    try {
        await response.body?.cancel();
        await response.closed;
    } catch {
        // A failed cancellation must not turn an otherwise-complete request into a retry storm.
    }
}

export async function readBoundedResponseText(
    response: OutboundResponseLike,
    maxBytes: number
): Promise<string> {
    const limit = Number.isFinite(maxBytes)
        ? Math.max(0, Math.min(64 * 1024, Math.trunc(maxBytes)))
        : 0;
    const declared = Number(response.headers?.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > limit) {
        await discardOutboundResponse(response);
        throw new OutboundRequestError("RESPONSE_TOO_LARGE");
    }
    if (limit === 0) {
        await discardOutboundResponse(response);
        return "";
    }

    if (!response.body) {
        if (!response.text) return "";
        try {
            const text = await response.text();
            if (Buffer.byteLength(text, "utf8") > limit) {
                throw new OutboundRequestError("RESPONSE_TOO_LARGE");
            }
            return text;
        } catch (error) {
            if (error instanceof OutboundRequestError) throw error;
            throw new OutboundRequestError("RESPONSE_READ_FAILED");
        }
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) {
                await response.closed;
                break;
            }
            if (!chunk.value) {
                await reader.cancel().catch(() => undefined);
                throw new OutboundRequestError("RESPONSE_READ_FAILED");
            }
            const bytes = Buffer.from(chunk.value);
            if (bytes.byteLength === 0 || chunks.length >= MAX_BOUNDED_RESPONSE_CHUNKS) {
                await reader.cancel().catch(() => undefined);
                throw new OutboundRequestError("RESPONSE_READ_FAILED");
            }
            total += bytes.length;
            if (total > limit) {
                await reader.cancel().catch(() => undefined);
                throw new OutboundRequestError("RESPONSE_TOO_LARGE");
            }
            chunks.push(bytes);
        }
    } catch (error) {
        await response.closed?.catch(() => undefined);
        if (error instanceof OutboundRequestError) throw error;
        throw new OutboundRequestError("RESPONSE_READ_FAILED");
    }
    return Buffer.concat(chunks, total).toString("utf8");
}

/** Require peer attestation and detect a fetch implementation that followed a redirect. */
export function assertOutboundResponseTarget(
    response: OutboundResponseLike,
    target: ValidatedOutboundTarget
): void {
    if (response.url) {
        let actual: URL;
        try {
            actual = new URL(response.url);
            actual.hash = "";
        } catch {
            throw new OutboundRequestError("UNEXPECTED_REDIRECT");
        }
        if (actual.href !== target.url.href) throw new OutboundRequestError("UNEXPECTED_REDIRECT");
    }
    assertOutboundPeerAddress(response.peerAddress, target);
}
