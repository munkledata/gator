import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { Server as SocketServer } from "socket.io";

import type { Logger } from "../core/logger";
import { clientIpForRateLimit, isLoopbackIp } from "./auth";

/**
 * These are Socket.IO 4.8's existing defaults, made explicit so upgrades cannot silently turn a
 * connection into an unbounded wait.
 */
export const SOCKET_POLICY_TIMEOUTS = {
    pingTimeout: 20_000,
    pingInterval: 25_000,
    upgradeTimeout: 10_000,
    connectTimeout: 45_000
} as const;
/** Per-listener cap across established clients and asynchronous handshake reservations. */
export const SOCKET_POLICY_MAX_CONNECTIONS = 64;
/**
 * One client address may hold at most this many connections that have not signed in yet, so a
 * single client cannot fill the shared cap above. Signed-in connections never count, so several
 * devices behind one home router are unaffected. Behind Caddy, the address is the one Caddy writes
 * in X-Forwarded-For.
 */
export const SOCKET_POLICY_MAX_UNAUTHENTICATED_PER_SOURCE = 8;
/**
 * A new connection must authenticate within this time or it is closed, so a client without
 * credentials cannot hold a slot under the cap above for longer than this.
 */
export const SOCKET_POLICY_AUTHENTICATION_DEADLINE_MS = 10_000;
export const SOCKET_POLICY_CAPACITY_MESSAGE = "Socket.IO connection capacity reached";
export const SOCKET_POLICY_REQUEST_REJECTION_MESSAGE = "Socket.IO request rejected";

export type SocketListenerName = "primary" | "tls" | "tunnel";

const TELEMETRY_REPORT_EVERY = 100;
const TELEMETRY_COUNT_MAX = 1_000_000_000;
const HEADER_PARSE_LENGTH_MAX = 1_024;
const REQUEST_URL_PARSE_LENGTH_MAX = 8_192;

type HostCategory = "missing" | "valid" | "malformed" | "multiple";
type OriginCategory = "missing" | "same-host" | "different-host" | "host-unavailable" | "malformed" | "multiple";
type EioCategory = "3" | "4" | "missing" | "other";
type Outcome = "accepted" | "rejected";

export interface SocketPolicyTelemetrySnapshot {
    total: number;
    outcomes: Record<Outcome, number>;
    hosts: Record<HostCategory, number>;
    origins: Record<OriginCategory, number>;
    eio: Record<EioCategory, number>;
}

interface TelemetryOptions {
    /** Test seam; production deliberately uses the fixed defaults above. */
    reportEvery?: number;
    /** Test seam for exercising saturation without a billion observations. */
    countMax?: number;
}

interface EngineSocketObservation {
    protocol?: unknown;
    request?: IncomingMessage;
}

interface EngineConnectionErrorObservation {
    req?: IncomingMessage;
}

/** The parts of an Engine.IO connection that the authentication deadline uses. */
interface EngineConnection {
    close(discard?: boolean): void;
    once(event: "close", listener: () => void): unknown;
    request?: IncomingMessage;
}

type ObservedHeaders = Readonly<Record<string, string | string[] | undefined>>;

type HeaderRead = { kind: "missing" } | { kind: "multiple" } | { kind: "value"; value: string };

function emptySnapshot(): SocketPolicyTelemetrySnapshot {
    return {
        total: 0,
        outcomes: { accepted: 0, rejected: 0 },
        hosts: { missing: 0, valid: 0, malformed: 0, multiple: 0 },
        origins: {
            missing: 0,
            "same-host": 0,
            "different-host": 0,
            "host-unavailable": 0,
            malformed: 0,
            multiple: 0
        },
        eio: { "3": 0, "4": 0, missing: 0, other: 0 }
    };
}

function boundedPositiveInteger(value: number | undefined, fallback: number, max: number): number {
    return Number.isSafeInteger(value) && value! > 0 && value! <= max ? value! : fallback;
}

function readHeader(headers: ObservedHeaders | undefined, name: "host" | "origin"): HeaderRead {
    let value: string | string[] | undefined;
    try {
        value = headers?.[name];
    } catch {
        return { kind: "missing" };
    }
    if (value === undefined) return { kind: "missing" };
    if (Array.isArray(value)) {
        if (value.length !== 1) return { kind: "multiple" };
        return { kind: "value", value: value[0] ?? "" };
    }
    return { kind: "value", value };
}

function headerValues(values: readonly unknown[]): HeaderRead {
    if (values.length === 0) return { kind: "missing" };
    if (values.length !== 1 || typeof values[0] !== "string") return { kind: "multiple" };
    return { kind: "value", value: values[0] };
}

/** Read the physical header instances before Node can join or discard duplicate values. */
function readRequestHeader(request: IncomingMessage, name: "host" | "origin"): HeaderRead {
    let rawHeaders: unknown;
    try {
        rawHeaders = request.rawHeaders;
    } catch {
        return { kind: "multiple" };
    }
    if (rawHeaders !== undefined) {
        if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) return { kind: "multiple" };
        if (rawHeaders.length > 0) {
            const values: unknown[] = [];
            for (let index = 0; index < rawHeaders.length; index += 2) {
                const headerName = rawHeaders[index];
                const headerValue = rawHeaders[index + 1];
                if (typeof headerName !== "string" || typeof headerValue !== "string") {
                    return { kind: "multiple" };
                }
                if (headerName.toLowerCase() === name) values.push(headerValue);
            }
            return headerValues(values);
        }
    }

    let headersDistinct: unknown;
    try {
        headersDistinct = request.headersDistinct;
    } catch {
        return { kind: "multiple" };
    }
    if (headersDistinct !== undefined) {
        if (headersDistinct === null || typeof headersDistinct !== "object" || Array.isArray(headersDistinct)) {
            return { kind: "multiple" };
        }
        let values: unknown;
        try {
            values = (headersDistinct as Record<string, unknown>)[name];
        } catch {
            return { kind: "multiple" };
        }
        if (values === undefined) return { kind: "missing" };
        return Array.isArray(values) ? headerValues(values) : { kind: "multiple" };
    }

    return { kind: "missing" };
}

function normalizeHost(value: string): string | undefined {
    if (value.length === 0 || value.length > HEADER_PARSE_LENGTH_MAX) return undefined;
    if (/\s|[\\/?#@]/.test(value)) return undefined;
    try {
        const parsed = new URL(`http://${value}`);
        if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
            return undefined;
        }
        return parsed.host.toLowerCase();
    } catch {
        return undefined;
    }
}

function classifyHost(value: HeaderRead): { category: HostCategory; normalized?: string } {
    if (value.kind === "missing") return { category: "missing" };
    if (value.kind === "multiple") return { category: "multiple" };
    const normalized = normalizeHost(value.value);
    return normalized === undefined ? { category: "malformed" } : { category: "valid", normalized };
}

function classifyOrigin(value: HeaderRead, normalizedHost: string | undefined): OriginCategory {
    if (value.kind === "missing") return "missing";
    if (value.kind === "multiple") return "multiple";
    if (value.value.length === 0 || value.value.length > HEADER_PARSE_LENGTH_MAX || /\s/.test(value.value)) {
        return "malformed";
    }
    try {
        const parsed = new URL(value.value);
        if (
            (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
            parsed.username ||
            parsed.password ||
            parsed.pathname !== "/" ||
            parsed.search ||
            parsed.hash
        ) {
            return "malformed";
        }
        if (normalizedHost === undefined) return "host-unavailable";
        return parsed.host.toLowerCase() === normalizedHost ? "same-host" : "different-host";
    } catch {
        return "malformed";
    }
}

function requestHasAllowedHostAndOrigin(request: IncomingMessage): boolean {
    const host = classifyHost(readRequestHeader(request, "host"));
    if (host.category !== "valid") return false;
    const origin = classifyOrigin(readRequestHeader(request, "origin"), host.normalized);
    return origin === "missing" || origin === "same-host";
}

function classifyProtocol(protocol: unknown): EioCategory {
    if (protocol === 3 || protocol === "3") return "3";
    if (protocol === 4 || protocol === "4") return "4";
    return protocol === undefined || protocol === null || protocol === "" ? "missing" : "other";
}

function protocolFromRequestUrl(rawUrl: unknown): EioCategory {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) return "missing";
    if (rawUrl.length > REQUEST_URL_PARSE_LENGTH_MAX) return "other";
    try {
        const values = new URL(rawUrl, "http://socket-policy.invalid").searchParams.getAll("EIO");
        if (values.length === 0) return "missing";
        if (values.length !== 1) return "other";
        return classifyProtocol(values[0]);
    } catch {
        return "other";
    }
}

function safeListenerName(listener: unknown): SocketListenerName | "unknown" {
    return listener === "primary" || listener === "tls" || listener === "tunnel" ? listener : "unknown";
}

/**
 * Fixed-bucket observations of Host, Origin, and Engine.IO policy outcomes.
 * No header, URL, address, socket id, or attacker-chosen map key is retained or logged.
 */
export class SocketPolicyTelemetry {
    readonly #listener: SocketListenerName | "unknown";
    readonly #logger: Logger;
    readonly #reportEvery: number;
    readonly #countMax: number;
    readonly #counts = emptySnapshot();

    constructor(listener: SocketListenerName, logger: Logger, options: TelemetryOptions = {}) {
        this.#listener = safeListenerName(listener);
        this.#logger = logger;
        this.#reportEvery = boundedPositiveInteger(options.reportEvery, TELEMETRY_REPORT_EVERY, 10_000);
        this.#countMax = boundedPositiveInteger(options.countMax, TELEMETRY_COUNT_MAX, TELEMETRY_COUNT_MAX);
    }

    observeAccepted(headers: ObservedHeaders | undefined, protocol: unknown): void {
        this.#observe("accepted", headers, classifyProtocol(protocol));
    }

    observeRejected(headers: ObservedHeaders | undefined, requestUrl: unknown): void {
        this.#observe("rejected", headers, protocolFromRequestUrl(requestUrl));
    }

    snapshot(): SocketPolicyTelemetrySnapshot {
        return {
            total: this.#counts.total,
            outcomes: { ...this.#counts.outcomes },
            hosts: { ...this.#counts.hosts },
            origins: { ...this.#counts.origins },
            eio: { ...this.#counts.eio }
        };
    }

    #increment(record: Record<string, number>, key: string): void {
        record[key] = Math.min(this.#countMax, (record[key] ?? 0) + 1);
    }

    #observe(outcome: Outcome, headers: ObservedHeaders | undefined, eio: EioCategory): void {
        if (this.#counts.total >= this.#countMax) return;
        this.#counts.total += 1;
        this.#increment(this.#counts.outcomes, outcome);

        const host = classifyHost(readHeader(headers, "host"));
        this.#increment(this.#counts.hosts, host.category);
        this.#increment(this.#counts.origins, classifyOrigin(readHeader(headers, "origin"), host.normalized));
        this.#increment(this.#counts.eio, eio);

        if (this.#counts.total !== 1 && this.#counts.total % this.#reportEvery !== 0) return;
        const c = this.#counts;
        try {
            this.#logger.info(
                `socket policy observation; listener=${this.#listener}; mode=enforced; total=${c.total}; ` +
                    `accepted=${c.outcomes.accepted}; rejected=${c.outcomes.rejected}; ` +
                    `host_missing=${c.hosts.missing}; host_valid=${c.hosts.valid}; ` +
                    `host_malformed=${c.hosts.malformed}; host_multiple=${c.hosts.multiple}; ` +
                    `origin_missing=${c.origins.missing}; origin_same_host=${c.origins["same-host"]}; ` +
                    `origin_different_host=${c.origins["different-host"]}; ` +
                    `origin_host_unavailable=${c.origins["host-unavailable"]}; ` +
                    `origin_malformed=${c.origins.malformed}; origin_multiple=${c.origins.multiple}; ` +
                    `eio3=${c.eio["3"]}; eio4=${c.eio["4"]}; eio_missing=${c.eio.missing}; eio_other=${c.eio.other}`
            );
        } catch {
            // Logging is diagnostic only and must never change connection behavior.
        }
    }
}

export function createSocketServerOptions(maxHttpBufferSize: number) {
    if (!Number.isSafeInteger(maxHttpBufferSize) || maxHttpBufferSize <= 0) {
        throw new TypeError("maxHttpBufferSize must be a positive safe integer");
    }
    return {
        allowEIO3: false,
        maxHttpBufferSize,
        serveClient: false,
        ...SOCKET_POLICY_TIMEOUTS
    } as const;
}

export function attachSocketPolicyTelemetry(
    io: SocketServer,
    listener: SocketListenerName,
    logger: Logger
): SocketPolicyTelemetry {
    const telemetry = new SocketPolicyTelemetry(listener, logger);
    io.engine.on("connection", (socket: EngineSocketObservation) => {
        let headers: IncomingHttpHeaders | undefined;
        let protocol: unknown;
        try {
            headers = socket?.request?.headers;
            protocol = socket?.protocol;
        } catch {
            // Treat hostile/unavailable observation fields as missing; telemetry never gates access.
        }
        telemetry.observeAccepted(headers, protocol);
    });
    io.engine.on("connection_error", (error: EngineConnectionErrorObservation) => {
        let headers: IncomingHttpHeaders | undefined;
        let requestUrl: unknown;
        try {
            headers = error?.req?.headers;
            requestUrl = error?.req?.url;
        } catch {
            // Treat hostile/unavailable observation fields as missing; telemetry never gates access.
        }
        telemetry.observeRejected(headers, requestUrl);
    });
    return telemetry;
}

/** Build every production Socket.IO listener with the same reviewed compatibility policy. */
export function createPolicySocketServer(
    server: SocketServer["httpServer"],
    deps: {
        listener: SocketListenerName;
        logger: Logger;
        maxHttpBufferSize: number;
        /** Test seam; production uses the fixed shared connection cap. */
        maxConnections?: number;
        /** Test seam; production uses the fixed authentication deadline. */
        authenticationDeadlineMs?: number;
    }
): SocketServer {
    const maxConnections = deps.maxConnections ?? SOCKET_POLICY_MAX_CONNECTIONS;
    if (!Number.isSafeInteger(maxConnections) || maxConnections <= 0) {
        throw new TypeError("maxConnections must be a positive safe integer");
    }
    const authenticationDeadlineMs = deps.authenticationDeadlineMs ?? SOCKET_POLICY_AUTHENTICATION_DEADLINE_MS;
    if (!Number.isSafeInteger(authenticationDeadlineMs) || authenticationDeadlineMs <= 0) {
        throw new TypeError("authenticationDeadlineMs must be a positive safe integer");
    }

    let pendingAdmissions = 0;
    /** Each reserved handshake, mapped to a function that cancels its fallback releases. */
    const reservations = new WeakMap<IncomingMessage, () => void>();
    const releaseReservation = (request: IncomingMessage | undefined): void => {
        const cancelFallbacks = request ? reservations.get(request) : undefined;
        if (!request || !cancelFallbacks) return;
        reservations.delete(request);
        cancelFallbacks();
        pendingAdmissions -= 1;
    };

    /**
     * How many connections from each client address have not signed in yet. It holds at most
     * maxConnections keys, because every counted connection also holds a slot, and a key is deleted
     * when its count reaches 0.
     */
    const unauthenticatedBySource = new Map<string, number>();
    /**
     * The client address a handshake counts against, or null when it is not counted. Only two kinds
     * of request are not counted: a local request with no X-Forwarded-For header at all, such as the
     * dashboard's, and one without a readable peer address (the shared "global" key). A request whose
     * X-Forwarded-For bbd cannot use also falls back to the loopback address, but it IS counted: some
     * proxies add the client's address to a header the client sent itself, so otherwise a remote
     * client could send a junk header to skip this limit. All such requests share the loopback key,
     * just as they share one bucket in the password limiter.
     */
    const sourceOf = (request: IncomingMessage): string | null => {
        const forwardedFor = request.headers["x-forwarded-for"];
        const source = clientIpForRateLimit(request.socket?.remoteAddress, forwardedFor);
        return source === "global" || (isLoopbackIp(source) && forwardedFor === undefined) ? null : source;
    };
    /**
     * Count one more connection for this address. The returned function removes it again, and does
     * nothing when it is called a second time.
     */
    const countUnauthenticated = (source: string): (() => void) => {
        unauthenticatedBySource.set(source, (unauthenticatedBySource.get(source) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const remaining = (unauthenticatedBySource.get(source) ?? 0) - 1;
            if (remaining > 0) unauthenticatedBySource.set(source, remaining);
            else unauthenticatedBySource.delete(source);
        };
    };
    /** Each counted handshake's release function, first by its request and then by its connection. */
    const uncountByRequest = new WeakMap<IncomingMessage, () => void>();
    const uncountByConnection = new WeakMap<EngineConnection, () => void>();

    const io = new SocketServer(server, {
        ...createSocketServerOptions(deps.maxHttpBufferSize),
        // Engine.IO calls this only for a new polling/WebSocket handshake, not for an existing
        // session's polling request or transport upgrade. Reserve synchronously so simultaneous
        // handshakes cannot all pass while their asynchronous IDs are still being generated.
        allowRequest: (request, callback) => {
            if (!requestHasAllowedHostAndOrigin(request)) {
                callback(SOCKET_POLICY_REQUEST_REJECTION_MESSAGE, false);
                return;
            }
            if ((engine?.clientsCount ?? 0) + pendingAdmissions >= maxConnections) {
                callback(SOCKET_POLICY_CAPACITY_MESSAGE, false);
                return;
            }
            // A connection counts against its address from here until it signs in, its connection
            // closes, or its handshake fails.
            const source = sourceOf(request);
            if (
                source !== null &&
                (unauthenticatedBySource.get(source) ?? 0) >= SOCKET_POLICY_MAX_UNAUTHENTICATED_PER_SOURCE
            ) {
                callback(SOCKET_POLICY_CAPACITY_MESSAGE, false);
                return;
            }
            const uncount = source === null ? () => undefined : countUnauthenticated(source);
            uncountByRequest.set(request, uncount);
            // Engine.IO normally settles a reservation through the connection/connection_error
            // events below. It emits neither when its `ws` WebSocket library refuses an upgrade (for
            // example a bad Sec-WebSocket-Key), or when `ws` accepts a WebSocket sent for the polling
            // transport and Engine.IO then closes it. So the slot, and the address's count, also come
            // back when the request's connection closes, and at the latest at the authentication deadline.
            const release = (): void => {
                releaseReservation(request);
                uncount();
            };
            const deadline = setTimeout(release, authenticationDeadlineMs).unref();
            request.socket?.once("close", release);
            reservations.set(request, () => {
                clearTimeout(deadline);
                request.socket?.off("close", release);
            });
            pendingAdmissions += 1;
            try {
                callback(null, true);
            } catch (error) {
                releaseReservation(request);
                uncount();
                throw error;
            }
        }
    });
    const engine = io.engine;
    engine.on("connection", (socket: EngineSocketObservation) => releaseReservation(socket.request));
    engine.on("connection_error", (error: EngineConnectionErrorObservation) => {
        releaseReservation(error.req);
        if (error.req) uncountByRequest.get(error.req)?.();
    });
    // Authentication is Socket.IO namespace middleware (socketAdapter.ts), so a client reaches io's
    // "connection" event only after it has authenticated. Any Engine.IO connection that has not got
    // there by the deadline is closed. `close(true)` drops the transport at once; a plain close can
    // leave an idle polling session holding its slot for up to 30 more seconds.
    const authenticationDeadlines = new WeakMap<EngineConnection, NodeJS.Timeout>();
    engine.on("connection", (socket: EngineConnection) => {
        const deadline = setTimeout(() => socket.close(true), authenticationDeadlineMs).unref();
        authenticationDeadlines.set(socket, deadline);
        socket.once("close", () => clearTimeout(deadline));
        // The first "connection" handler above has already cancelled the request's fallback
        // releases, so from here the address's count belongs to this connection.
        const uncount = socket.request ? uncountByRequest.get(socket.request) : undefined;
        if (uncount) {
            uncountByConnection.set(socket, uncount);
            socket.once("close", uncount);
        }
    });
    io.on("connection", socket => {
        clearTimeout(authenticationDeadlines.get(socket.conn));
        // This connection has signed in, so it no longer counts against its address.
        uncountByConnection.get(socket.conn)?.();
    });
    attachSocketPolicyTelemetry(io, deps.listener, deps.logger);
    return io;
}
