import type { Server, Socket } from "socket.io";
import { isDeviceCredentialToken, type DeviceCredentialScope } from "@bluebubbles/admin-contract";
import type { OperationRegistry } from "./registry";
import { createInternalErrorEnvelope, executeOperation, type AuthConfig } from "./execute";
import {
    authorizeDevicePrincipal,
    checkApiCredentialAsync,
    clientIpForRateLimit,
    isLoopbackAddress,
    isUiSession,
    UI_SESSION_HEADER
} from "./auth";
import type { AuthPrincipal } from "./authPrincipal";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";

export interface SocketAdapterDeps {
    logger: Logger;
    auth: AuthConfig;
    /** Accept the renderer-only session on this listener. Must be opted in by the primary listener. */
    allowUiSession?: boolean;
}

export interface SocketOperationOwner {
    /** Reject new operation callbacks synchronously before listener shutdown begins. */
    closeAdmission(): void;
    /** Settle after every callback admitted by this exact listener, or reject on the fixed bound. */
    drain(): Promise<void>;
}

const SOCKET_OPERATION_DRAIN_TIMEOUT_MS = 5_000;
const SOCKET_OPERATION_DRAIN_INCOMPLETE_MESSAGE = "socket operation shutdown did not complete";

function createSocketOperationOwner(): SocketOperationOwner & {
    admit(operation: () => Promise<void>): boolean;
    accepting(): boolean;
} {
    const tasks = new Set<Promise<void>>();
    let accepting = true;
    return {
        accepting: () => accepting,
        admit(operation) {
            if (!accepting) return false;
            // Install ownership before invoking peer-controlled operation/ack code in a microtask.
            const task = Promise.resolve().then(operation);
            tasks.add(task);
            void task.then(
                () => tasks.delete(task),
                () => tasks.delete(task)
            );
            void task.catch(() => undefined);
            return true;
        },
        closeAdmission() {
            accepting = false;
        },
        async drain() {
            const admitted = [...tasks];
            if (admitted.length === 0) return;
            const settled = Promise.allSettled(admitted).then(() => true);
            const completed = await new Promise<boolean>(resolve => {
                const timer = setTimeout(() => resolve(false), SOCKET_OPERATION_DRAIN_TIMEOUT_MS);
                void settled.then(() => {
                    clearTimeout(timer);
                    resolve(true);
                });
            });
            if (!completed) throw new Error(SOCKET_OPERATION_DRAIN_INCOMPLETE_MESSAGE);
        }
    };
}

/**
 * Shared-password sockets join this compatibility room, which receives the phone events. Device
 * sockets instead join one private room per granted scope. The dashboard's own socket joins neither:
 * it gets only {@link DASHBOARD_ROOM}, so a script in the dashboard's page that opens a socket
 * receives no phone event (new and updated messages among them). Dashboard-only events go to
 * {@link DASHBOARD_ROOM} too, so neither the shared password nor a device credential receives
 * them. Sensitive diagnostics are never broadcast over Socket.IO; the packaged dashboard receives
 * live logs through its narrow Electron preload bridge.
 */
export const AUTHED_ROOM = "authed";

/**
 * Only the dashboard's own socket joins this room, and it joins no other: the renderer session that
 * Electron injects on the primary listener's loopback connection, never the shared password or a
 * device. Every event the dashboard listens to is sent here. Config events go here because they
 * carry file paths, the SMB address and user name, hostnames and the ACME email, which only the
 * dashboard may read. So do alerts (one names the owner's iMessage addresses), Firebase setup
 * progress (it names the Google Cloud project) and Message Backup status (when backups run and how
 * much they copy). The scheduled-message change event goes both here and to the phones.
 */
export const DASHBOARD_ROOM = "dashboard";

export const SOCKET_AUTH_PRINCIPAL_DATA_KEY = "bbdAuthPrincipal";

/** Internal room name for one already-validated persisted device scope. */
export function deviceCredentialScopeRoom(scope: DeviceCredentialScope): string {
    return `device-scope:${scope}`;
}

/**
 * Operations whose REST path lives under this prefix are NOT mounted as socket events — see
 * the filter in {@link mountSocket}. Kept in sync with the edge's `/api/v1/admin/*` rule.
 */
export const ADMIN_PATH_PREFIX = "/api/v1/admin/";

type SocketCredentialSource =
    | "none"
    | "invalid_auth"
    | "ui_session"
    | "auth_password"
    | "auth_token"
    | "auth_guid"
    | "query_password"
    | "query_token"
    | "query_guid";

type DeprecatedSocketCredentialSource = Exclude<
    SocketCredentialSource,
    "none" | "invalid_auth" | "ui_session" | "auth_password"
>;

interface SocketCredential {
    value?: string;
    source: SocketCredentialSource;
}

const DEPRECATED_SOCKET_CREDENTIAL_SOURCES = new Set<SocketCredentialSource>([
    "auth_guid",
    "query_password",
    "query_token",
    "query_guid"
]);

/** Read an own property without trusting a handshake object supplied by the peer. */
function readOwn(record: Record<string, unknown>, key: string): { present: boolean; value?: unknown } {
    try {
        if (!Object.prototype.hasOwnProperty.call(record, key)) return { present: false };
        return { present: true, value: record[key] };
    } catch {
        // A proxy/getter failure is an invalid presented credential, never permission to fall back.
        return { present: true };
    }
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

/**
 * Resolve authentication exactly once from the Socket.IO handshake.
 *
 * `auth.password` is the supported shared-password transport and `auth.token` is the supported
 * scoped-device transport. Reusing `auth.token` for the shared password, `auth.guid`, and the three
 * query spellings are permanently rejected. They are still classified so deprecated attempts
 * produce fixed, redacted telemetry. A recognized-but-invalid auth-object field blocks query
 * fallback: an attacker cannot make a higher-priority credential downgrade to a URL.
 */
function extractAuthObjectCredential(socket: Socket): SocketCredential | undefined {
    const rawAuth = socket.handshake.auth;
    const auth = asRecord(rawAuth);
    if (rawAuth != null && auth === null) return { source: "invalid_auth" };

    if (auth) {
        for (const [key, source] of [
            ["password", "auth_password"],
            ["token", "auth_token"],
            ["guid", "auth_guid"]
        ] as const) {
            const candidate = readOwn(auth, key);
            if (!candidate.present) continue;
            if (typeof candidate.value !== "string") return { source: "invalid_auth" };
            return {
                ...(source === "auth_password" || (source === "auth_token" && isDeviceCredentialToken(candidate.value))
                    ? { value: candidate.value }
                    : {}),
                source
            };
        }
    }

    return undefined;
}

function extractQueryCredential(socket: Socket): SocketCredential {
    const query = asRecord(socket.handshake.query);
    if (!query) return { source: "none" };
    for (const [key, source] of [
        ["password", "query_password"],
        ["token", "query_token"],
        ["guid", "query_guid"]
    ] as const) {
        const candidate = readOwn(query, key);
        if (!candidate.present) continue;
        return { source };
    }
    return { source: "none" };
}

/** Classify every legacy query alias without retaining peer-controlled values. */
function observedQueryCredentialSources(socket: Socket): SocketCredentialSource[] {
    const query = asRecord(socket.handshake.query);
    if (!query) return [];
    return (["password", "token", "guid"] as const)
        .filter(key => readOwn(query, key).present)
        .map(key => `query_${key}` as const);
}

/** `auth.guid` is always legacy; detect it even when an earlier supported field owns precedence. */
function observesAuthGuid(socket: Socket): boolean {
    const auth = asRecord(socket.handshake.auth);
    return auth !== null && readOwn(auth, "guid").present;
}

/** A non-device `auth.token` is the retired shared-password alias, never password authority. */
function observesRetiredAuthToken(socket: Socket): boolean {
    const auth = asRecord(socket.handshake.auth);
    if (auth === null) return false;
    const token = readOwn(auth, "token");
    return token.present && typeof token.value === "string" && !isDeviceCredentialToken(token.value);
}

interface PresentedUiSession {
    present: boolean;
    value?: string;
}

/** Header presence owns its auth decision, including malformed or duplicate header values. */
function extractUiSessionHeader(socket: Socket): PresentedUiSession {
    const header = socket.handshake.headers[UI_SESSION_HEADER];
    if (header === undefined) return { present: false };
    return typeof header === "string" ? { present: true, value: header } : { present: true };
}

/**
 * Mount every socket-eligible operation as a handler (event = `op.socketEvent ?? op.name`).
 * Operations under {@link ADMIN_PATH_PREFIX} remain REST-only by policy.
 *
 * Unlike the legacy adapter, the connection itself is authenticated **at handshake**:
 * a socket that presents neither an enabled raw-loopback renderer-session header nor a valid
 * shared-password/device credential receives `connect_error` before connection, so it never joins the
 * broadcast room and never receives a pushed event. Once authenticated, the connection can invoke
 * eligible events; the shared
 * {@link executeOperation} always receives `trusted:false`, so the socket surface can never become
 * a local-administrator side door. Electron main performs privileged work through its closed REST
 * proxy instead. A socket request produces the same v1 envelope as its REST counterpart.
 */
export function mountSocket(io: Server, registry: OperationRegistry, deps: SocketAdapterDeps): SocketOperationOwner {
    const operationOwner = createSocketOperationOwner();
    // The source vocabulary is closed and finite, so one warning per deprecated source is a hard
    // bound even under connection floods. Messages contain no peer-controlled values.
    const warnedDeprecatedSources = new Set<DeprecatedSocketCredentialSource>();
    const warnDeprecatedSource = (source: SocketCredentialSource, force = false): void => {
        // `auth.token` is deprecated only for non-device values, so that one condition is forced
        // by the caller after classifying its syntax without retaining the value.
        if (!force && !DEPRECATED_SOCKET_CREDENTIAL_SOURCES.has(source)) return;
        const deprecated = source as DeprecatedSocketCredentialSource;
        if (warnedDeprecatedSources.has(deprecated)) return;
        warnedDeprecatedSources.add(deprecated);
        deps.logger.warn(`socket authentication used deprecated credential transport; source=${deprecated}`);
    };

    type Admission = { principal: AuthPrincipal; rateKey: string; passwordGeneration: number | string };
    const admissions = new WeakMap<Socket, Admission>();
    // Packaged authority exposes only a revision. The explicit plaintext test/headless fallback
    // instead compares its current password; neither value is published to socket data or logs.
    const passwordGeneration = (): number | string => deps.auth.sharedPasswordGeneration ?? deps.auth.password;
    const isAdmissionCurrent = (admitted: Admission): boolean => {
        if (admitted.principal.kind === "device") {
            return (
                authorizeDevicePrincipal(admitted.principal, admitted.principal.scopes, deps.auth.deviceCredentials) ===
                "ok"
            );
        }
        return admitted.principal.kind !== "shared-password" || admitted.passwordGeneration === passwordGeneration();
    };
    const admissionErrors = {
        AUTH_REQUIRED: "authentication required",
        AUTH_RATE_LIMITED: "too many failed attempts",
        AUTH_UNAVAILABLE: "authentication unavailable"
    } as const;
    const rejectConnection = (
        next: (error?: Error) => void,
        code: keyof typeof admissionErrors,
        diagnostic?: ReturnType<typeof createInternalErrorEnvelope>
    ): void => {
        const message = admissionErrors[code];
        // Namespace rejection disables Socket.IO's automatic reconnect. Stable codes let clients
        // retry temporary admission failures without guessing from prose or replaying operations.
        const data = {
            ...(diagnostic ?? { message }),
            code,
            ...(code === "AUTH_RATE_LIMITED" ? { retryAfterMs: 60_000 } : {})
        };
        next(Object.assign(new Error(message), { data }));
    };
    const authenticate = async (socket: Socket, next: (error?: Error) => void): Promise<void> => {
        const generation = passwordGeneration();
        // Warn on attempted URL aliases even when a supported higher-priority credential owns the
        // decision. The bounded warning vocabulary cannot retain any peer-controlled value.
        for (const source of observedQueryCredentialSources(socket)) warnDeprecatedSource(source);
        if (observesAuthGuid(socket)) warnDeprecatedSource("auth_guid");
        if (observesRetiredAuthToken(socket)) warnDeprecatedSource("auth_token", true);
        const explicitCredential = extractAuthObjectCredential(socket);
        const uiSession = extractUiSessionHeader(socket);
        // Credential precedence is intentionally fixed: a recognized auth-object credential field
        // owns the decision, then a presented renderer-session header, and only then a retired query
        // alias that always fails. A bad higher-priority value can never downgrade to a lower one.
        const credential =
            explicitCredential ??
            (uiSession.present ? { source: "ui_session" as const } : extractQueryCredential(socket));
        warnDeprecatedSource(credential.source);
        const uiSessionAuthenticated =
            !explicitCredential &&
            uiSession.present &&
            deps.allowUiSession === true &&
            isLoopbackAddress(socket.handshake.address) &&
            isUiSession(uiSession.value, deps.auth.uiSessionToken);
        // Behind the loopback reverse proxy (Caddy/zrok) every remote client's handshake address
        // is 127.0.0.1; resolve the real client IP from X-Forwarded-For so the brute-force limiter
        // keys per-client rather than one shared bucket (audit S3) — same helper as the REST path.
        const rateKey = clientIpForRateLimit(socket.handshake.address, socket.handshake.headers["x-forwarded-for"]);

        let principal: AuthPrincipal | undefined = uiSessionAuthenticated ? { kind: "ui-session" } : undefined;
        // A credential-bearing handshake enforces the SAME brute-force lockout as REST (audit F8).
        // The UI session is a separate, per-boot capability and never reads or mutates that limiter.
        if (!uiSessionAuthenticated) {
            // A presented renderer-session header is its own password-free decision. Wrong,
            // malformed, disabled-listener, and non-loopback cases fail without mutating the
            // shared password limiter or falling back to query credentials.
            if (!explicitCredential && uiSession.present) {
                deps.logger.debug("socket authentication rejected; result=unauthorized");
                rejectConnection(next, "AUTH_REQUIRED");
                return;
            }
            let decision: Awaited<ReturnType<typeof checkApiCredentialAsync>>;
            try {
                decision = await checkApiCredentialAsync(
                    credential.value,
                    deps.auth.password,
                    rateKey,
                    deps.auth.rateLimiter,
                    deps.auth.deviceCredentials,
                    false,
                    deps.auth.verifySharedPassword
                );
            } catch (error) {
                // The scoped-device verifier performs a SQLite read and last-used write. A storage
                // failure is an unavailable authentication authority, never permission to fall
                // through to the shared password or escape into the daemon's fatal process handler.
                const envelope = createInternalErrorEnvelope(deps.logger, error, { kind: "socket-operation" });
                rejectConnection(next, "AUTH_UNAVAILABLE", envelope);
                return;
            }
            if (decision.result !== "ok") {
                const logResult =
                    decision.result === "locked"
                        ? "locked"
                        : decision.result === "unavailable"
                          ? "unavailable"
                          : "unauthorized";
                deps.logger.debug(`socket authentication rejected; result=${logResult}`);
                // A busy password authority never checked this candidate, so it is reported as
                // temporarily unavailable without spending this client's guess budget.
                rejectConnection(
                    next,
                    decision.result === "locked"
                        ? "AUTH_RATE_LIMITED"
                        : decision.result === "unavailable"
                          ? "AUTH_UNAVAILABLE"
                          : "AUTH_REQUIRED"
                );
                return;
            }
            principal = decision.principal;
        }
        if (!principal) {
            rejectConnection(next, "AUTH_REQUIRED");
            return;
        }
        // Async verification may outlive disconnect or listener shutdown. Never publish a late
        // principal or attach operation handlers to a socket that has already lost admission.
        if (socket.conn.readyState !== "open" || !operationOwner.accepting()) return;
        const admitted = { principal, rateKey, passwordGeneration: generation };
        if (!isAdmissionCurrent(admitted)) {
            rejectConnection(next, "AUTH_REQUIRED");
            return;
        }
        admissions.set(socket, admitted);
        next();
    };
    io.use((socket, next) => {
        void authenticate(socket, next).catch(error => {
            const envelope = createInternalErrorEnvelope(deps.logger, error, { kind: "socket-operation" });
            rejectConnection(next, "AUTH_UNAVAILABLE", envelope);
        });
    });
    io.on("connection", (socket: Socket) => {
        const admitted = admissions.get(socket);
        admissions.delete(socket);
        if (!admitted || !operationOwner.accepting()) {
            socket.disconnect(true);
            return;
        }
        // Socket.IO schedules connection after middleware. Revocation/rotation can happen in
        // that gap, when the hub cannot yet see this socket. Recheck synchronously before any
        // principal, private room or operation handler becomes visible.
        try {
            if (!isAdmissionCurrent(admitted)) {
                socket.disconnect(true);
                return;
            }
        } catch (error) {
            createInternalErrorEnvelope(deps.logger, error, { kind: "socket-operation" });
            socket.disconnect(true);
            return;
        }
        const { principal, rateKey } = admitted;
        (socket.data as Record<string, unknown>)[SOCKET_AUTH_PRINCIPAL_DATA_KEY] = principal;
        if (principal.kind === "device") {
            for (const scope of principal.scopes) void socket.join(deviceCredentialScopeRoom(scope));
        } else if (principal.kind === "ui-session") {
            void socket.join(DASHBOARD_ROOM);
        } else {
            void socket.join(AUTHED_ROOM);
        }
        // The dashboard's socket only listens; the dashboard calls every operation over HTTP. So its
        // socket gets no operation handlers at all (executeOperation would refuse most of them anyway).
        if (principal.kind === "ui-session") return;

        for (const op of registry.all()) {
            // The socket surface must never be WIDER than the REST surface. A TLS-terminating
            // reverse proxy can only filter by path, so an operator who 404s `/api/v1/admin/*`
            // at the edge reasonably believes the admin surface is unreachable — but every op is
            // also published here as an event name under `/socket.io/*`, which the same proxy
            // forwards. Keeping admin-path ops off the socket makes the edge filter meaningful
            // instead of cosmetic (audit 2026-07-30 #2). Electron main's privileged proxy drives
            // admin over REST with `x-bbd-local-auth`; it never needs an admin socket event.
            if (op.restOnly || op.path?.startsWith(ADMIN_PATH_PREFIX)) continue;
            const event = op.socketEvent ?? op.name;
            socket.on(event, (data: unknown, ack?: (response: unknown) => void) => {
                operationOwner.admit(async () => {
                    let envelope;
                    try {
                        envelope = await executeOperation(
                            op,
                            {
                                input: data ?? {},
                                // Reuse the one handshake decision. Event bodies are operation data,
                                // never a second credential transport.
                                rateLimitKey: rateKey,
                                // Socket.IO intentionally has no local-admin credential transport.
                                // Privileged calls use Electron main's closed REST proxy instead.
                                trusted: false,
                                principal
                            },
                            { logger: deps.logger },
                            deps.auth
                        );
                    } catch (error) {
                        // Covers any future invocation path accidentally added outside
                        // executeOperation's own error boundary.
                        envelope = createInternalErrorEnvelope(deps.logger, error, { kind: "socket-operation" });
                    }

                    if (typeof ack !== "function") return;
                    try {
                        // Await a promise-returning callback too, even though Socket.IO's public type is
                        // synchronous, so a test/client shim cannot create an unhandled rejection here.
                        await ack(envelope);
                    } catch (error) {
                        try {
                            deps.logger.error(`socket acknowledgement failed; ${formatSafeErrorMetadata(error)}`);
                        } catch {
                            // A peer callback and the logger are both outside this boundary's control.
                        }
                    }
                });
            });
        }
    });
    return operationOwner;
}
