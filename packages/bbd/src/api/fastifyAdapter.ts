import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { OperationRegistry } from "./registry";
import { executeOperation, type AuthConfig } from "./execute";
import {
    authorizeDevicePrincipal,
    checkApiCredentialAsync,
    clientIpForRateLimit,
    isLoopbackAddress,
    isTrustedLocal,
    isUiSession,
    UI_SESSION_HEADER,
    type PasswordAuthResult
} from "./auth";
import type { AuthPrincipal } from "./authPrincipal";
import type { DeviceCredentialScope } from "@bluebubbles/admin-contract";
import { installSafeFastifyErrorHandler } from "./frameworkErrors";
import type { Logger } from "../core/logger";
import { DOWNLOAD_GRANT_MINT_PATH, DOWNLOAD_GRANT_QUERY_PARAMETER, type DownloadGrantService } from "./downloadGrant";
import { REPAIR_SNAPSHOT_HEADER } from "./operations/recoveryOperations";
import { DASHBOARD_SESSION_ALLOWLIST, uiSessionForbidden } from "./uiSessionAllowlist";

export interface FastifyAdapterDeps {
    logger: Logger;
    auth: AuthConfig;
    /** Per-boot signer for narrowly-scoped concealed read URLs. */
    downloadGrants?: DownloadGrantService;
    /** Accept the renderer-only session on this listener. Must be opted in by the primary listener. */
    allowUiSession?: boolean;
    /** Accept Electron main's admin capability. Production enables this only on the primary listener. */
    allowLocalAdmin?: boolean;
    /** Optional raw-body ceilings keyed by operation name; all other routes use Fastify's small global default. */
    operationBodyLimits?: Readonly<Record<string, number>>;
}

/** Header reserved for Electron main's closed privileged proxy; renderer JavaScript never sees it. */
export const LOCAL_AUTH_HEADER = "x-bbd-local-auth";

/** True for an exact loopback peer (used to keep the OAuth callback off the public iface). */
export function isLoopback(ip: string | undefined): boolean {
    return isLoopbackAddress(ip);
}

export type FastifyCredentialSource =
    | "authorization"
    | "http-query-password"
    | "http-query-guid"
    | "http-query-token"
    | "ui-session"
    | "download-grant"
    | "none";

interface FastifyCredentialSelection {
    credential?: string;
    source: FastifyCredentialSource;
}

function selectCredential(request: FastifyRequest): FastifyCredentialSelection {
    // The presence of Authorization owns the decision even when it is malformed or wrong. Never
    // downgrade from a supplied header to a query credential an intermediary could append.
    const authz = request.headers["authorization"];
    if (authz !== undefined) {
        return {
            ...(typeof authz === "string" && authz.startsWith("Bearer ") ? { credential: authz.slice(7) } : {}),
            source: "authorization"
        };
    }

    const q = (request.query ?? {}) as Record<string, unknown>;
    for (const key of ["password", "guid", "token"] as const) {
        if (typeof q[key] === "string") {
            return {
                source: `http-query-${key}`
            };
        }
    }
    return { source: "none" };
}

export function extractCredential(request: FastifyRequest): string | undefined {
    return selectCredential(request).credential;
}

/** Classify legacy query aliases without ever reading or retaining their values. */
function observedLegacyQuerySources(request: FastifyRequest): FastifyCredentialSource[] {
    const query = (request.query ?? {}) as Record<string, unknown>;
    return (["password", "guid", "token"] as const)
        .filter(key => Object.hasOwn(query, key))
        .map(key => `http-query-${key}` as const);
}

/** Electron main's privileged token (header only — never query/body or renderer-visible state). */
export function extractLocalToken(request: FastifyRequest): string | undefined {
    const h = request.headers[LOCAL_AUTH_HEADER];
    return typeof h === "string" ? h : undefined;
}

/** Preserve malformed presence as an invalid token instead of silently dropping the page fence. */
function extractRepairSnapshotToken(request: FastifyRequest): string | undefined {
    const value = request.headers[REPAIR_SNAPSHOT_HEADER];
    if (value === undefined) return undefined;
    return typeof value === "string" ? value : "";
}

interface PresentedUiSession {
    present: boolean;
    value?: string;
}

/** Preserve presence separately so malformed/duplicate headers own a failing auth decision. */
function extractUiSession(request: FastifyRequest): PresentedUiSession {
    const header = request.headers[UI_SESSION_HEADER];
    if (header === undefined) return { present: false };
    return typeof header === "string" ? { present: true, value: header } : { present: true };
}

/**
 * These are the only public HTTP API routes. Keeping this as a method + exact-path allowlist
 * makes a newly-added `/api/**` route protected by default until it receives an explicit review.
 * OAuth and static UI routes live outside `/api/**`, so this hook ignores them. They have separate
 * boundaries: static assets follow the primary listener (including explicit LAN mode), while OAuth
 * independently rejects non-loopback peers.
 */
const PUBLIC_API_ROUTES = new Set([
    "GET /api/v1/ping",
    "HEAD /api/v1/ping",
    "GET /api/v1/health",
    "HEAD /api/v1/health"
]);

/** Read routes that deliberately conceal auth failures as not-found to avoid resource oracles. */
const CONCEALED_AUTH_ROUTE_PATTERNS = new Set([
    "/api/v1/attachment/:guid/download",
    "/api/v1/attachment/:guid/metadata",
    "/api/v1/attachment/:guid/poster",
    "/api/v1/attachment/:guid/live",
    "/api/v1/rcs/attachment/:mediaID/download",
    "/api/v1/contact/:id/avatar",
    "/api/v1/chat/:guid/background",
    "/api/v1/chat/:guid/icon"
]);

function requestPath(request: FastifyRequest): string {
    return request.url.split("?", 1)[0] ?? request.url;
}

/**
 * Build transport-neutral input without erasing a malformed top-level JSON value. An omitted body
 * remains the established empty-input convention, but null, arrays, and primitives must reach the
 * operation schema intact so a strict object contract can reject them.
 */
function operationInput(request: FastifyRequest): unknown {
    const body = request.body;
    if (body !== undefined && (body === null || typeof body !== "object" || Array.isArray(body))) {
        return body;
    }
    // Path params (trusted, from the route) win over query, which wins over body, so a client cannot
    // override a route :id through either of the less-trusted input sources.
    return {
        ...((body as object | undefined) ?? {}),
        ...((request.query as object) ?? {}),
        ...((request.params as object) ?? {})
    };
}

function bodyContainsPathParam(request: FastifyRequest): boolean {
    const body = request.body;
    if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
    const params = (request.params ?? {}) as Record<string, unknown>;
    return Object.keys(params).some(key => Object.hasOwn(body, key));
}

function isApiPath(pathname: string): boolean {
    return pathname === "/api" || pathname.startsWith("/api/");
}

function decodedApiPath(pathname: string): boolean {
    let decoded = pathname;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        if (isApiPath(decoded)) return true;
        let next: string;
        try {
            next = decodeURIComponent(decoded);
        } catch {
            break;
        }
        if (isApiPath(next)) return true;
        if (next === decoded) return false;
        decoded = next;
    }

    // A malformed suffix must not hide an already-recognizable encoded `/api` first segment.
    let firstSegment = pathname.split("/", 3)[1] ?? "";
    for (let attempt = 0; attempt < 4; attempt += 1) {
        if (firstSegment === "api" || firstSegment.startsWith("api/")) return true;
        let next: string;
        try {
            next = decodeURIComponent(firstSegment);
        } catch {
            return false;
        }
        if (next === "api" || next.startsWith("api/")) return true;
        if (next === firstSegment) return false;
        firstSegment = next;
    }
    return false;
}

function isApiRequest(request: FastifyRequest): boolean {
    const matchedPath = request.routeOptions.url;
    if (typeof matchedPath === "string" && isApiPath(matchedPath)) return true;

    const pathname = requestPath(request);
    return isApiPath(pathname) || decodedApiPath(pathname);
}

function concealsUnauthorized(request: FastifyRequest): boolean {
    const routePattern = request.routeOptions.url;
    return (
        routePattern != null &&
        (request.method === "GET" || request.method === "HEAD") &&
        CONCEALED_AUTH_ROUTE_PATTERNS.has(routePattern)
    );
}

const REQUEST_AUTH_STATE = Symbol("bbd.fastify-auth-state");

export interface FastifyRequestAuthState {
    result: PasswordAuthResult | "unavailable";
    trusted: boolean;
    credential?: string;
    credentialSource: FastifyCredentialSource;
    rateLimitKey: string;
    principal?: AuthPrincipal;
}

type RequestWithAuthState = FastifyRequest & { [REQUEST_AUTH_STATE]?: FastifyRequestAuthState };

/** Return the onRequest decision without evaluating credentials again. */
export function getFastifyRequestAuth(request: FastifyRequest): FastifyRequestAuthState | undefined {
    return (request as RequestWithAuthState)[REQUEST_AUTH_STATE];
}

/**
 * Evaluate Fastify request auth once, then carry the exact password/local-trust decision through
 * later hooks and separately-mounted route handlers on a symbol-keyed request property.
 */
export async function authenticateFastifyRequest(
    request: FastifyRequest,
    auth: AuthConfig,
    downloadGrants?: DownloadGrantService,
    allowUiSession = false,
    allowLocalAdmin = false,
    allowRevokedSelfRevocation = false
): Promise<FastifyRequestAuthState> {
    const cached = getFastifyRequestAuth(request);
    if (cached) return cached;

    const rateLimitKey = clientIpForRateLimit(request.ip, request.headers["x-forwarded-for"]);
    // The main-process capability is local in both senses: only an explicitly enabled listener
    // may consume it, and the raw TCP peer (never X-Forwarded-For) must be loopback. This keeps a
    // leaked token from becoming a generic TLS/tunnel or LAN admin credential.
    const trusted =
        allowLocalAdmin &&
        isLoopback(request.raw.socket.remoteAddress) &&
        isTrustedLocal(extractLocalToken(request), auth.localToken);
    const query = (request.query ?? {}) as Record<string, unknown>;
    const hasGrant = Object.hasOwn(query, DOWNLOAD_GRANT_QUERY_PARAMETER);
    const authorizationPresent = request.headers["authorization"] !== undefined;
    const uiSession = extractUiSession(request);

    // A correct local-admin token remains the strongest credential. Otherwise, a supplied
    // Authorization header owns the decision. Next, a presented UI-session header owns a
    // password-free but NEVER trusted decision and cannot downgrade to a signed URL or query
    // credential. The renderer session is accepted only when this listener explicitly opts in and
    // the raw TCP peer is loopback; X-Forwarded-For is deliberately irrelevant to that boundary.
    if (!trusted && !authorizationPresent && uiSession.present) {
        const valid =
            allowUiSession &&
            isLoopback(request.raw.socket.remoteAddress) &&
            isUiSession(uiSession.value, auth.uiSessionToken);
        const state: FastifyRequestAuthState = {
            result: valid ? "ok" : "unauthorized",
            trusted: false,
            credentialSource: "ui-session",
            rateLimitKey,
            ...(valid ? { principal: { kind: "ui-session" as const } } : {})
        };
        (request as RequestWithAuthState)[REQUEST_AUTH_STATE] = state;
        return state;
    }

    // When no higher-priority header is present, downloadGrant owns its own decision and never
    // touches the password limiter (an expired page full of images must not lock out the user's
    // real password).
    if (!trusted && !authorizationPresent && hasGrant) {
        const verification =
            downloadGrants?.verifyRequest({
                method: request.method,
                routePattern: request.routeOptions.url,
                params: request.params,
                query: request.query
            }) ?? "invalid";
        const state: FastifyRequestAuthState = {
            result: verification === "valid" ? "ok" : "unauthorized",
            trusted: false,
            credentialSource: "download-grant",
            rateLimitKey,
            ...(verification === "valid" ? { principal: { kind: "download-grant" as const } } : {})
        };
        (request as RequestWithAuthState)[REQUEST_AUTH_STATE] = state;
        return state;
    }

    const selection = selectCredential(request);
    const credential = selection.credential;
    const decision = trusted
        ? { result: "ok" as const, principal: { kind: "local-admin" as const } }
        : await checkApiCredentialAsync(
              credential,
              auth.password,
              rateLimitKey,
              auth.rateLimiter,
              auth.deviceCredentials,
              allowRevokedSelfRevocation,
              auth.verifySharedPassword
          );
    const state: FastifyRequestAuthState = {
        result: decision.result,
        trusted,
        ...(decision.result === "ok" && decision.principal.kind === "device" ? {} : { credential }),
        credentialSource: selection.source,
        rateLimitKey,
        ...(decision.result === "ok" ? { principal: decision.principal } : {})
    };
    (request as RequestWithAuthState)[REQUEST_AUTH_STATE] = state;
    return state;
}

/**
 * Send the established auth envelope and close the connection so an unread request body cannot
 * remain on a keep-alive socket. Returns true when a denial was sent.
 */
export function rejectFastifyAuth(
    reply: FastifyReply,
    state: FastifyRequestAuthState,
    options: { concealUnauthorized?: boolean } = {}
): boolean {
    if (state.result === "ok") return false;
    reply.header("Connection", "close");
    if (state.result === "locked") {
        reply
            .status(403)
            .send(failure(403, ResponseMessage.FORBIDDEN, { type: "rate_limit", message: "too many failed attempts" }));
        return true;
    }
    if (state.result === "unavailable") {
        // The shared-password authority is deriving another candidate; this one was never checked.
        reply.header("Retry-After", "1");
        reply.status(503).send(
            failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                type: "auth_unavailable",
                retryable: true,
                message: "authentication is temporarily busy; retry shortly"
            })
        );
        return true;
    }
    if (options.concealUnauthorized) {
        reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        return true;
    }
    reply.status(401).send(failure(401, ResponseMessage.UNAUTHORIZED));
    return true;
}

/**
 * Mount every operation as a Fastify route. The handler is a thin shim: gather the
 * credential + merged input, call the shared {@link executeOperation}, and send the
 * resulting v1 envelope with its status code. No business logic lives here.
 */
export function mountFastify(app: FastifyInstance, registry: OperationRegistry, deps: FastifyAdapterDeps): void {
    // Covers failures from Fastify hooks/parsers and separately mounted routes. Operation handlers
    // normally resolve their own envelopes; this is the last boundary when anything rejects first.
    installSafeFastifyErrorHandler(app, deps.logger);

    // Fixed, once-per-alias notices provide migration evidence without retaining URL, credential,
    // client address, or request metadata. The closed set is inherently bounded to three lines per
    // listener lifetime even under hostile traffic.
    const warnedLegacySources = new Set<FastifyCredentialSource>();
    const warnLegacyCredentialSource = (source: FastifyCredentialSource): void => {
        if (!source.startsWith("http-query-") || warnedLegacySources.has(source)) return;
        warnedLegacySources.add(source);
        const alias = source.slice("http-query-".length);
        deps.logger.warn(
            `legacy authentication transport observed; transport=http source=query alias=${alias} deprecated=true`
        );
    };

    const operationDeviceScopes = new Map<string, readonly DeviceCredentialScope[] | undefined>(
        registry
            .all()
            .filter(op => op.auth)
            .map(op => [`${op.method} ${op.path}`, op.deviceScopes])
    );
    const revokedDeviceCredentialRoutes = new Set(
        registry
            .all()
            .filter(op => op.allowRevokedDeviceCredential === true)
            .map(op => `${op.method} ${op.path}`)
    );
    const manualDeviceScopes = new Map<string, readonly DeviceCredentialScope[]>([
        ["GET /api/v1/attachment/:guid/download", ["messages:read"]],
        ["HEAD /api/v1/attachment/:guid/download", ["messages:read"]],
        ["GET /api/v1/attachment/:guid/metadata", ["messages:read"]],
        ["HEAD /api/v1/attachment/:guid/metadata", ["messages:read"]],
        ["GET /api/v1/attachment/:guid/poster", ["messages:read"]],
        ["GET /api/v1/attachment/:guid/live", ["messages:read"]],
        ["GET /api/v1/rcs/attachment/:mediaID/download", ["messages:read"]],
        ["HEAD /api/v1/rcs/attachment/:mediaID/download", ["messages:read"]],
        ["GET /api/v1/contact/:id/avatar", ["personal-data:read"]],
        ["HEAD /api/v1/contact/:id/avatar", ["personal-data:read"]],
        ["GET /api/v1/chat/:guid/background", ["messages:read"]],
        ["HEAD /api/v1/chat/:guid/background", ["messages:read"]],
        ["GET /api/v1/chat/:guid/icon", ["messages:read"]],
        ["HEAD /api/v1/chat/:guid/icon", ["messages:read"]],
        ["POST /api/v1/message/attachment/upload", ["messages:write"]],
        ["POST /api/v1/message/attachments/upload", ["messages:write"]],
        ["POST /api/v1/chat/:guid/icon", ["messages:write"]]
    ]);

    const rejectDeviceAuthorization = (
        request: FastifyRequest,
        reply: FastifyReply,
        state: FastifyRequestAuthState
    ): boolean => {
        if (state.principal?.kind !== "device") return false;
        const route = request.routeOptions.url;
        const method = request.method.toUpperCase();
        const key = `${method} ${route}`;
        const getKey = method === "HEAD" ? `GET ${route}` : key;
        const requiredScopes = operationDeviceScopes.has(key)
            ? operationDeviceScopes.get(key)
            : operationDeviceScopes.has(getKey)
              ? operationDeviceScopes.get(getKey)
              : manualDeviceScopes.get(key);
        const decision = authorizeDevicePrincipal(
            state.principal,
            requiredScopes,
            deps.auth.deviceCredentials,
            revokedDeviceCredentialRoutes.has(key) || revokedDeviceCredentialRoutes.has(getKey)
        );
        if (decision === "ok") return false;
        reply.header("Connection", "close");
        if (concealsUnauthorized(request)) {
            reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            return true;
        }
        if (decision === "unauthorized") {
            reply.status(401).send(failure(401, ResponseMessage.UNAUTHORIZED));
            return true;
        }
        reply.status(403).send(
            failure(403, ResponseMessage.FORBIDDEN, {
                type: "insufficient_scope",
                message: "device credential does not permit this operation"
            })
        );
        return true;
    };

    // The dashboard's renderer session may reach only the dashboard's own routes. Binary routes
    // (uploads, downloads, photos) never pass through executeOperation, so this is checked here,
    // before the body is read; executeOperation checks operations again.
    const uiSessionAllowlist = deps.auth.uiSessionAllowlist ?? DASHBOARD_SESSION_ALLOWLIST;
    const uiSessionRoutes = new Set([
        ...registry
            .all()
            .filter(op => uiSessionAllowlist.operations.has(op.name))
            .map(op => `${op.method} ${op.path}`),
        ...uiSessionAllowlist.manualRoutes
    ]);
    const rejectUiSessionRoute = (
        request: FastifyRequest,
        reply: FastifyReply,
        state: FastifyRequestAuthState
    ): boolean => {
        if (state.principal?.kind !== "ui-session") return false;
        if (uiSessionRoutes.has(`${request.method.toUpperCase()} ${request.routeOptions.url}`)) return false;
        reply.header("Connection", "close");
        reply.status(403).send(uiSessionForbidden());
        return true;
    };

    // Fastify runs `onRequest` before its content-type parser. This closes the unauthenticated
    // memory-DoS gap where a large JSON body was buffered before executeOperation checked auth.
    const authenticateBeforeBody = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        const route = request.routeOptions.url;
        const key = `${request.method.toUpperCase()} ${route}`;
        const state = await authenticateFastifyRequest(
            request,
            deps.auth,
            deps.downloadGrants,
            deps.allowUiSession === true,
            deps.allowLocalAdmin === true,
            revokedDeviceCredentialRoutes.has(key)
        );
        // Observe attempted URL credentials even when a safer, higher-priority header owns the
        // authentication decision. The warning contains only a closed alias name, never its value.
        for (const source of observedLegacyQuerySources(request)) warnLegacyCredentialSource(source);
        if (rejectFastifyAuth(reply, state, { concealUnauthorized: concealsUnauthorized(request) })) return;
        if (rejectDeviceAuthorization(request, reply, state)) return;
        if (rejectUiSessionRoute(request, reply, state)) return;
    };

    // API responses can contain message, contact, and configuration data, so this shared response
    // boundary supplies privacy-safe defaults when a reviewed binary route has not set its own
    // policy. In the current route inventory, grant URLs and mint responses override even an
    // explicit handler-set cache policy because their URL must never become a referrer. Any future
    // route-level onSend hook remains responsible for preserving that stricter grant policy.
    app.addHook("onSend", async (request, reply) => {
        const query = (request.query ?? {}) as Record<string, unknown>;
        const carriesDownloadGrant =
            request.routeOptions.url === DOWNLOAD_GRANT_MINT_PATH ||
            Object.hasOwn(query, DOWNLOAD_GRANT_QUERY_PARAMETER);
        const apiResponse = isApiRequest(request);

        if (apiResponse) {
            if (carriesDownloadGrant) {
                reply.header("Cache-Control", "no-store");
                reply.header("Referrer-Policy", "no-referrer");
            } else {
                if (!reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store");
                if (!reply.hasHeader("Referrer-Policy")) reply.header("Referrer-Policy", "no-referrer");
            }
            if (!reply.hasHeader("X-Content-Type-Options")) {
                reply.header("X-Content-Type-Options", "nosniff");
            }
        }
    });

    // Protect every current and future `/api/**` route, including the separately-mounted
    // multipart/download routes. Only the exact ping/health method+path pairs above bypass auth.
    app.addHook("onRequest", async (request, reply) => {
        const pathname = requestPath(request);
        const matchedPath = request.routeOptions.url;
        const policyPath = typeof matchedPath === "string" && isApiPath(matchedPath) ? matchedPath : pathname;
        if (!isApiRequest(request) || PUBLIC_API_ROUTES.has(`${request.method.toUpperCase()} ${policyPath}`)) return;
        await authenticateBeforeBody(request, reply);
    });

    for (const op of registry.all()) {
        // Operation routes outside `/api/**` are unusual (mainly focused tests), but an auth:true
        // declaration must still guarantee pre-body auth. For `/api/**`, this hook is idempotent
        // with the default-deny hook above.
        const onRequest = op.auth ? authenticateBeforeBody : undefined;
        const bodyLimit = deps.operationBodyLimits?.[op.name];
        app.route({
            method: op.method,
            url: op.path,
            ...(onRequest ? { onRequest } : {}),
            ...(bodyLimit == null ? {} : { bodyLimit }),
            handler: async (request, reply) => {
                if (
                    op.rejectHttpQuery === true &&
                    Object.keys((request.query ?? {}) as Record<string, unknown>).length > 0
                ) {
                    await reply.status(400).send(
                        failure(400, ResponseMessage.BAD_REQUEST, {
                            type: "validation",
                            message: "query parameters are not allowed for this operation"
                        })
                    );
                    return;
                }
                if (op.rejectHttpBodyPathParams === true && bodyContainsPathParam(request)) {
                    await reply.status(400).send(
                        failure(400, ResponseMessage.BAD_REQUEST, {
                            type: "validation",
                            message: "path parameters are not allowed in the JSON body for this operation"
                        })
                    );
                    return;
                }
                const requestAuth = getFastifyRequestAuth(request);
                const envelope = await executeOperation(
                    op,
                    {
                        input: operationInput(request),
                        credential: requestAuth ? requestAuth.credential : extractCredential(request),
                        rateLimitKey:
                            requestAuth?.rateLimitKey ??
                            clientIpForRateLimit(request.ip, request.headers["x-forwarded-for"]),
                        trusted:
                            requestAuth?.trusted ??
                            (deps.allowLocalAdmin === true &&
                                isLoopback(request.raw.socket.remoteAddress) &&
                                isTrustedLocal(extractLocalToken(request), deps.auth.localToken)),
                        principal: requestAuth?.principal,
                        repairSnapshotToken: extractRepairSnapshotToken(request)
                    },
                    {
                        logger: deps.logger,
                        acknowledgeRepairSnapshotPage: token => reply.header(REPAIR_SNAPSHOT_HEADER, token)
                    },
                    deps.auth
                );
                await reply.status(envelope.status).send(envelope);
            }
        });
    }
}
