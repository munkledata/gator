import type { Server, Socket } from "socket.io";
import type { OperationRegistry } from "./registry";
import { executeOperation, type AuthConfig } from "./execute";
import { isTrustedLocal, checkPasswordAuth, clientIpForRateLimit } from "./auth";
import type { Logger } from "../core/logger";

export interface SocketAdapterDeps {
    logger: Logger;
    auth: AuthConfig;
}

/**
 * Authenticated sockets join this room; all server-push broadcasts target it, so an
 * unauthenticated connection can never receive message DTOs, logs, or config events
 * (audit S6).
 */
export const AUTHED_ROOM = "authed";

/**
 * Operations whose REST path lives under this prefix are NOT mounted as socket events — see
 * the filter in {@link mountSocket}. Kept in sync with the edge's `/api/v1/admin/*` rule.
 */
export const ADMIN_PATH_PREFIX = "/api/v1/admin/";

function extractCredential(socket: Socket, data: unknown): string | undefined {
    const a = (socket.handshake.auth ?? {}) as Record<string, unknown>;
    const fromAuth = a["password"] ?? a["token"] ?? a["guid"];
    if (typeof fromAuth === "string") return fromAuth;
    const q = (socket.handshake.query ?? {}) as Record<string, unknown>;
    const fromHandshake = q["password"] ?? q["guid"] ?? q["token"];
    if (typeof fromHandshake === "string") return fromHandshake;
    if (data && typeof data === "object") {
        const d = data as Record<string, unknown>;
        const fromData = d["password"] ?? d["guid"] ?? d["token"];
        if (typeof fromData === "string") return fromData;
    }
    return undefined;
}

/** The local-trust token a socket presents (handshake auth/query/header). */
function extractLocalToken(socket: Socket): string | undefined {
    const a = (socket.handshake.auth ?? {}) as Record<string, unknown>;
    if (typeof a["localAuth"] === "string") return a["localAuth"];
    const q = (socket.handshake.query ?? {}) as Record<string, unknown>;
    if (typeof q["localAuth"] === "string") return q["localAuth"];
    const h = (socket.handshake.headers ?? {})["x-bbd-local-auth"];
    return typeof h === "string" ? h : undefined;
}

/**
 * Mount every operation as a Socket.IO handler (event = `op.socketEvent ?? op.name`).
 *
 * Unlike the legacy adapter, the connection itself is authenticated **at handshake**:
 * a socket that presents neither the local token nor the password is disconnected
 * immediately (audit S6), so it never joins the broadcast room and never receives a
 * pushed event. Once authenticated, the connection is trusted for its events (the
 * shared {@link executeOperation} still re-checks per call as defense in depth) and a
 * request over the socket produces a byte-identical v1 envelope to the same request
 * over REST.
 */
export function mountSocket(io: Server, registry: OperationRegistry, deps: SocketAdapterDeps): void {
    io.on("connection", (socket: Socket) => {
        const localToken = extractLocalToken(socket);
        const credential = extractCredential(socket, undefined);
        const trusted = isTrustedLocal(localToken, deps.auth.localToken);
        // Behind the loopback reverse proxy (Caddy/zrok) every remote client's handshake address
        // is 127.0.0.1; resolve the real client IP from X-Forwarded-For so the brute-force limiter
        // keys per-client rather than one shared bucket (audit S3) — same helper as the REST path.
        const rateKey = clientIpForRateLimit(socket.handshake.address, socket.handshake.headers["x-forwarded-for"]);

        // The handshake is a password surface, so it must enforce the SAME brute-force lockout
        // as the REST/operation path (audit F8) — otherwise an attacker can hammer passwords by
        // opening sockets. Route through the shared helper keyed on the resolved client IP: a
        // locked key is rejected, a mismatch records a failure, a success resets the counter.
        if (!trusted) {
            const result = checkPasswordAuth(
                credential,
                deps.auth.password,
                rateKey,
                deps.auth.rateLimiter
            );
            if (result !== "ok") {
                const reason = result === "locked" ? "too many failed attempts" : "authentication required";
                deps.logger.debug(
                    `rejecting socket ${socket.id} from ${rateKey} (${result})`
                );
                socket.emit("unauthorized", { message: reason });
                socket.disconnect(true);
                return;
            }
        }
        void socket.join(AUTHED_ROOM);

        for (const op of registry.all()) {
            // The socket surface must never be WIDER than the REST surface. A TLS-terminating
            // reverse proxy can only filter by path, so an operator who 404s `/api/v1/admin/*`
            // at the edge reasonably believes the admin surface is unreachable — but every op is
            // also published here as an event name under `/socket.io/*`, which the same proxy
            // forwards. Keeping admin-path ops off the socket makes the edge filter meaningful
            // instead of cosmetic (audit 2026-07-30 #2). The local dashboard is unaffected: it
            // drives admin exclusively over REST with `x-bbd-local-auth` and never emits.
            if (op.path?.startsWith(ADMIN_PATH_PREFIX)) continue;
            const event = op.socketEvent ?? op.name;
            socket.on(event, async (data: unknown, ack?: (response: unknown) => void) => {
                const envelope = await executeOperation(
                    op,
                    {
                        input: data ?? {},
                        credential: extractCredential(socket, data),
                        rateLimitKey: rateKey,
                        // Forward the connection's REAL trust value (the per-boot local-token
                        // check from the handshake), NOT a blanket `true`. A password-only socket
                        // must stay untrusted so executeOperation enforces the SAME op-level `auth`
                        // + `adminOnly` gates it enforces over REST (audit F15) — otherwise any
                        // remote password holder could invoke admin-only ops the REST path 403s.
                        // Only the local admin UI (valid localToken) is trusted here.
                        trusted
                    },
                    { logger: deps.logger },
                    deps.auth
                );
                ack?.(envelope);
            });
        }
    });
}
