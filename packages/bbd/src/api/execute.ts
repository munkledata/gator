import { randomUUID } from "node:crypto";
import { type ResponseFormat, type ValidStatus, success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Operation, OperationContext } from "./Operation";
import { authorizeDevicePrincipal, checkApiCredentialAsync, RateLimiter } from "./auth";
import type { AuthPrincipal, DeviceCredentialAuthority } from "./authPrincipal";
import type { SharedPasswordVerification } from "./sharedPasswordAuthority";
import { DASHBOARD_SESSION_ALLOWLIST, uiSessionForbidden, type UiSessionAllowlist } from "./uiSessionAllowlist";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCacheErrorType
} from "../messaging/IdempotencyCache";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { Logger } from "../core/logger";

/**
 * Thrown by a handler when the requested resource doesn't exist (e.g. `get-chat` for an
 * unknown guid). {@link executeOperation} maps it to a 404 envelope instead of the generic
 * 500 a bare throw produces, so clients can cleanly distinguish "not found" from a server
 * error (and fall back — e.g. the RN client re-queries the chat list).
 */
export class NotFoundError extends Error {
    constructor(message = "not found") {
        super(message);
        this.name = "NotFoundError";
    }
}

/**
 * Thrown by the RCS send paths when the bridge is temporarily unable to dispatch — the sidecar
 * child process is down/restarting (its supervisor relaunches it with backoff). {@link executeOperation}
 * maps it to a **503 + `retryable: true`** envelope instead of the generic 500, so a client can
 * tell "bridge restarting — retry shortly" (the app's outgoing queue retries any 5xx; the flag
 * and distinct status make the intent explicit and the failure diagnosable in logs).
 */
export class BridgeUnavailableError extends Error {
    constructor(message = "the RCS bridge is restarting — retry shortly") {
        super(message);
        this.name = "BridgeUnavailableError";
    }
}

export interface AuthConfig {
    /** Explicit runtime/test plaintext fallback. Packaged production keeps this empty. */
    password: string;
    /** Versioned, non-recoverable shared-password authority used by packaged production. */
    verifySharedPassword?: (presented: string | undefined) => Promise<SharedPasswordVerification>;
    /** Live, value-free revision when the async password authority supports rotation. */
    readonly sharedPasswordGeneration?: number;
    /**
     * Per-boot secret owned by Electron main's closed privileged proxy. It is never exposed to
     * renderer JavaScript and never derived from source IP (see {@link file://./auth.ts}
     * `isTrustedLocal`). Undefined in headless runs: password-authenticated traffic remains
     * untrusted and local-admin-only operations are unavailable.
     */
    localToken?: string;
    /**
     * Per-boot, non-admin session recognized only by explicitly opted-in loopback transports.
     * Adapters use it to authenticate the Electron renderer without exposing the reusable server
     * password or the stronger local-admin token to renderer JavaScript. It never sets `trusted`.
     */
    uiSessionToken?: string;
    /**
     * What that session may call. Absent means the dashboard's own list
     * ({@link file://./uiSessionAllowlist.ts}); only focused tests with synthetic operations pass one.
     */
    uiSessionAllowlist?: UiSessionAllowlist;
    rateLimiter?: RateLimiter;
    /** SQLite-backed verifier authority for locally approved, revocable device bearers. */
    deviceCredentials?: DeviceCredentialAuthority;
}

export interface InvocationRequest {
    /** Raw input, already merged from query/params/body or the socket payload. */
    input: unknown;
    /** The credential the caller presented (password / token / guid). */
    credential?: string;
    /** Rate-limit key (e.g. client IP). */
    rateLimitKey?: string;
    /**
     * The caller came through Electron main's privileged proxy (which presented its per-boot
     * local token), not merely from a loopback IP. Trusted callers skip the password; an ordinary
     * renderer UI session deliberately leaves this false.
     */
    trusted?: boolean;
    /** A transport-authenticated principal; avoids repeating password or bearer verification. */
    principal?: AuthPrincipal;
    /** Optional HTTP-only repair lease metadata. It never participates in authentication. */
    repairSnapshotToken?: string;
}

/**
 * A handler may attach a numeric `status` to a thrown Error to request a specific
 * response status (e.g. scheduled-message validation → 400, unknown id → 404) without
 * needing a dedicated Error subclass. {@link executeOperation} honors any status in this
 * map; anything else falls through to the logged generic 500. 500 is intentionally NOT
 * listed so a genuine server error is still logged via the fallback.
 */
const HANDLER_STATUS_MESSAGE: Partial<Record<ValidStatus, ResponseMessage>> = {
    400: ResponseMessage.BAD_REQUEST,
    401: ResponseMessage.UNAUTHORIZED,
    403: ResponseMessage.FORBIDDEN,
    404: ResponseMessage.NOT_FOUND,
    409: ResponseMessage.CONFLICT,
    413: ResponseMessage.PAYLOAD_TOO_LARGE,
    503: ResponseMessage.SERVICE_UNAVAILABLE
};

/** Public prose for an unexpected handler failure. Private error details stay in local diagnostics. */
const INTERNAL_ERROR_MESSAGE = "an internal server error occurred";
/** Public prose when the shared-password authority is mid-derivation for another candidate. */
const AUTH_UNAVAILABLE_MESSAGE = "authentication is temporarily busy; retry shortly";

/** Fixed public detail for each reviewed class branch. Never publish the thrown object's message. */
const NOT_FOUND_MESSAGE = "requested resource was not found";
const BRIDGE_UNAVAILABLE_MESSAGE = "the RCS bridge is restarting — retry shortly";
const IDEMPOTENCY_OUTCOME_UNKNOWN_MESSAGE =
    "the original send outcome is unknown; the same idempotency key was not dispatched again";

const IDEMPOTENCY_ERROR_RESPONSES: Readonly<
    Record<
        IdempotencyCacheErrorType,
        {
            status: 400 | 409 | 503;
            responseMessage: ResponseMessage;
            message: string;
            retryable: boolean;
        }
    >
> = {
    idempotency_key_invalid: {
        status: 400,
        responseMessage: ResponseMessage.BAD_REQUEST,
        message: "the idempotency key is invalid",
        retryable: false
    },
    idempotency_key_reused: {
        status: 409,
        responseMessage: ResponseMessage.CONFLICT,
        message: "the idempotency key was already used for a different request",
        retryable: false
    },
    idempotency_capacity_exhausted: {
        status: 503,
        responseMessage: ResponseMessage.SERVICE_UNAVAILABLE,
        message: "idempotency capacity is temporarily exhausted",
        retryable: true
    },
    idempotency_persistence_unavailable: {
        status: 503,
        responseMessage: ResponseMessage.SERVICE_UNAVAILABLE,
        message: "idempotency persistence is temporarily unavailable",
        retryable: true
    }
};

/** Operation names are code-owned identifiers; reject everything outside that narrow shape. */
function operationLogLabel(name: string): string {
    return /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,7}$/.test(name) && name.length <= 64 ? name : "unknown";
}

/** Top-level input key names for the admin audit line: the reviewed shape only, never values. */
function auditInputKeys(input: unknown): string {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return "none";
    const keys = Object.keys(input)
        .filter(key => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key))
        .sort();
    if (keys.length === 0) return "none";
    return keys.slice(0, 32).join(",") + (keys.length > 32 ? ",…" : "");
}

type SafeInstanceConstructor = abstract new (...args: never[]) => unknown;

/** `instanceof` can itself throw for a hostile Proxy with a `getPrototypeOf` trap. */
function safeInstanceOf(value: unknown, constructor: SafeInstanceConstructor): boolean {
    try {
        return value instanceof constructor;
    } catch {
        return false;
    }
}

/** Read an error-like field without trusting accessors supplied by a thrown object. */
function readThrownField(value: unknown, key: string): unknown {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") return undefined;
    try {
        return (value as Record<string, unknown>)[key];
    } catch {
        return undefined;
    }
}

export type InternalErrorLogContext =
    { kind: "operation"; operationName: string } | { kind: "http-request" } | { kind: "socket-operation" };

/**
 * Build the one public shape used when a reviewed boundary catches an unexpected failure.
 * Logging is best-effort: a broken logger must not turn this last-resort response into another
 * rejection. Context labels are closed above, and arbitrary error prose is never retained.
 */
export function createInternalErrorEnvelope(
    logger: Logger,
    error: unknown,
    context: InternalErrorLogContext
): ResponseFormat<never> {
    const requestId = randomUUID();
    const label =
        context.kind === "operation"
            ? `operation "${operationLogLabel(context.operationName)}"`
            : context.kind === "http-request"
              ? "http request"
              : "socket operation";
    try {
        logger.error(`${label} failed; requestId=${requestId}; ${formatSafeErrorMetadata(error)}`);
    } catch {
        // A last-resort response must survive a broken logger implementation.
    }
    return failure(500, ResponseMessage.SERVER_ERROR, {
        type: "internal_error",
        message: INTERNAL_ERROR_MESSAGE,
        retryable: false,
        requestId
    });
}

type OutputContractFailure =
    { kind: "schema_mismatch"; issueCount: number; issueCodes: string } | { kind: "schema_callback_failure" };

/** Correlate an output-contract fault without retaining response values, issue paths, or callback errors. */
function createOutputContractViolationEnvelope(
    logger: Logger,
    operationName: string,
    diagnostic: OutputContractFailure
): ResponseFormat<never> {
    const requestId = randomUUID();
    const detail =
        diagnostic.kind === "schema_mismatch"
            ? `violated its output schema (${diagnostic.issueCount} issue(s); codes=${diagnostic.issueCodes})`
            : "output schema validation threw";
    try {
        logger.error(`operation "${operationLogLabel(operationName)}" ${detail}; requestId=${requestId}`);
    } catch {
        // Preserve the contract-violation response even if diagnostics are unavailable.
    }
    return failure(500, ResponseMessage.SERVER_ERROR, {
        type: "contract_violation",
        retryable: false,
        message: "operation returned an invalid response",
        requestId
    });
}

/** Map only reviewed class identities to fixed, code-owned public details. */
function classifiedErrorResponse(error: unknown): ResponseFormat<never> | undefined {
    if (safeInstanceOf(error, NotFoundError)) {
        return failure(404, ResponseMessage.NOT_FOUND, { message: NOT_FOUND_MESSAGE });
    }
    if (safeInstanceOf(error, BridgeUnavailableError)) {
        return failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "bridge_unavailable",
            retryable: true,
            message: BRIDGE_UNAVAILABLE_MESSAGE
        });
    }
    if (safeInstanceOf(error, IdempotencyCacheError)) {
        const type = readThrownField(error, "type");
        if (typeof type !== "string" || !Object.hasOwn(IDEMPOTENCY_ERROR_RESPONSES, type)) return undefined;
        const reviewed = IDEMPOTENCY_ERROR_RESPONSES[type as IdempotencyCacheErrorType];
        return failure(reviewed.status, reviewed.responseMessage, {
            type: type as IdempotencyCacheErrorType,
            retryable: reviewed.retryable,
            message: reviewed.message
        });
    }
    if (safeInstanceOf(error, IdempotencyOutcomeUnknownError)) {
        return failure(500, ResponseMessage.SERVER_ERROR, {
            type: "idempotency_outcome_unknown",
            retryable: false,
            message: IDEMPOTENCY_OUTCOME_UNKNOWN_MESSAGE
        });
    }
    return undefined;
}

/** A declared status/type pair admits metadata, but never arbitrary thrown prose. */
function declaredErrorResponse<I, O>(op: Operation<I, O>, error: unknown): ResponseFormat<never> | undefined {
    if (!safeInstanceOf(error, Error)) return undefined;
    const wanted = readThrownField(error, "status");
    if (typeof wanted !== "number") return undefined;
    const mapped = HANDLER_STATUS_MESSAGE[wanted as ValidStatus];
    if (!mapped) return undefined;

    const requestedType = readThrownField(error, "type");
    if (typeof requestedType !== "string" || !/^[a-z0-9_]{1,64}$/.test(requestedType)) return undefined;

    try {
        const declared = op.errors?.find(candidate => candidate.status === wanted && candidate.type === requestedType);
        if (declared?.type === undefined) return undefined;
        // Examples and additional messages form a closed exact-match allowlist; they do not grant
        // permission to reflect arbitrary prose carried by this status/type pair. If no exact
        // match exists, only the separately reviewed fallback (or fixed status label) is public.
        const thrownMessage = readThrownField(error, "message");
        const publicMessages = [
            ...(declared.exampleMessage === undefined ? [] : [declared.exampleMessage]),
            ...(declared.additionalPublicMessages ?? [])
        ];
        const message =
            typeof thrownMessage === "string" && publicMessages.includes(thrownMessage)
                ? thrownMessage
                : (declared.fallbackMessage ?? mapped);
        return failure(wanted as Exclude<ValidStatus, 200 | 201>, mapped, {
            message,
            type: declared.type,
            ...(declared.retryable === undefined ? {} : { retryable: declared.retryable })
        });
    } catch {
        // Operation metadata is code-owned, but a later mutation/proxy still fails closed.
        return undefined;
    }
}

/** Let an operation's reviewed validation contract own public input-schema failure prose. */
function declaredInputValidationResponse<I, O>(op: Operation<I, O>): ResponseFormat<never> | undefined {
    try {
        const declared = op.errors?.find(
            candidate =>
                candidate.status === 400 && candidate.type === "validation" && candidate.fallbackMessage !== undefined
        );
        if (declared?.type !== "validation" || declared.fallbackMessage === undefined) return undefined;
        return failure(400, ResponseMessage.BAD_REQUEST, {
            type: declared.type,
            message: declared.fallbackMessage,
            ...(declared.retryable === undefined ? {} : { retryable: declared.retryable })
        });
    } catch {
        // Operation metadata is code-owned, but a later mutation/proxy still fails closed.
        return undefined;
    }
}

/**
 * The single execution path **both** transports call: auth → validate → handle →
 * envelope. Because the REST and socket adapters route through here, an operation's
 * behavior, validation, error mapping, and the v1 response envelope are guaranteed
 * identical across both surfaces — which is the whole point of Phase 4.
 */
export async function executeOperation<I, O>(
    op: Operation<I, O>,
    req: InvocationRequest,
    ctx: Omit<
        OperationContext,
        | "credential"
        | "trusted"
        | "rateLimitKey"
        | "principal"
        | "repairSnapshotToken"
        | "completeRepairSnapshotPageOnSuccess"
        | "cancelRepairSnapshotPageOnFailure"
    >,
    auth: AuthConfig
): Promise<ResponseFormat<O>> {
    let principal = req.principal;
    if (req.trusted) principal = { kind: "local-admin" };

    // 1. Authenticate a direct invocation. HTTP and Socket.IO normally supply the principal they
    // already established before body/event admission; focused callers may still present a raw
    // compatibility credential here.
    if (op.auth && !req.trusted && principal === undefined) {
        const key = req.rateLimitKey ?? "global";
        const decision = await checkApiCredentialAsync(
            req.credential,
            auth.password,
            key,
            auth.rateLimiter,
            auth.deviceCredentials,
            op.allowRevokedDeviceCredential === true,
            auth.verifySharedPassword
        );
        if (decision.result === "ok") {
            principal = decision.principal;
        } else if (decision.result === "locked") {
            return failure(403, ResponseMessage.FORBIDDEN, {
                type: "rate_limit",
                message: "too many failed attempts"
            });
        } else if (decision.result === "unavailable") {
            return failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                type: "auth_unavailable",
                retryable: true,
                message: AUTH_UNAVAILABLE_MESSAGE
            });
        } else {
            return failure(401, ResponseMessage.UNAUTHORIZED);
        }
    }

    // 1a. The dashboard's renderer session needs no native prompt, so any script in the dashboard's
    // page could use it. It may call only the dashboard's own operations; the HTTP adapter also
    // refuses everything else before reading the body, and its socket gets no operation handlers.
    if (
        principal?.kind === "ui-session" &&
        !(auth.uiSessionAllowlist ?? DASHBOARD_SESSION_ALLOWLIST).operations.has(op.name)
    ) {
        return uiSessionForbidden();
    }

    // 1b. Admin-only ops require Electron main's trusted proxy (the per-boot local token), never
    // the shared password — even a correct password is rejected (audit F15). Destructive
    // local-admin surfaces are off-limits to remote password-authenticated clients.
    if (op.adminOnly && !req.trusted) {
        return failure(403, ResponseMessage.FORBIDDEN, {
            type: "admin_only",
            message: "admin operation requires local access"
        });
    }

    // A device bearer is useful only where the operation explicitly opts into every required
    // capability. Re-read the active SQLite row on each invocation so revocation also applies to
    // an already-established Socket.IO connection.
    if (op.auth && principal?.kind === "device") {
        const authorization = authorizeDevicePrincipal(
            principal,
            op.deviceScopes,
            auth.deviceCredentials,
            op.allowRevokedDeviceCredential === true
        );
        if (authorization === "unauthorized") return failure(401, ResponseMessage.UNAUTHORIZED);
        if (authorization === "insufficient_scope") {
            return failure(403, ResponseMessage.FORBIDDEN, {
                type: "insufficient_scope",
                message: "device credential does not permit this operation"
            });
        }
    }

    // 2. Validate. Custom schema callbacks can throw; keep those failures inside the same
    // correlated boundary instead of making either transport handle a rejected invocation.
    let parsed: ReturnType<typeof op.input.safeParse>;
    try {
        parsed = op.input.safeParse(req.input);
    } catch (error) {
        return createInternalErrorEnvelope(ctx.logger, error, { kind: "operation", operationName: op.name });
    }
    if (!parsed.success) {
        const declared = declaredInputValidationResponse(op);
        if (declared) return declared;
        // Zod's generated text repeats request keys, expected types, enum values and patterns, so it
        // is never published. An operation's own refinement messages (`code: "custom"`) are fixed,
        // reviewed sentences written in code, and those are kept; everything else is summarized by
        // issue code. A declared validation contract (above) still owns richer prose when present.
        const customMessages = [
            ...new Set(
                parsed.error.issues
                    .filter(issue => issue.code === "custom" && typeof issue.message === "string" && issue.message.length > 0)
                    .map(issue => issue.message)
            )
        ];
        const codes = [...new Set(parsed.error.issues.map(issue => issue.code))].sort().join(",");
        return failure(400, ResponseMessage.BAD_REQUEST, {
            type: "validation",
            message:
                customMessages.length > 0
                    ? customMessages.join("; ")
                    : codes
                      ? `request validation failed; codes=${codes}`
                      : "request validation failed"
        });
    }

    // 2a. Some listed operations the dashboard's session may call only with the dashboard's own
    // input: get-chats asks for participants and nothing else (see uiSessionAllowlist.ts).
    if (principal?.kind === "ui-session") {
        const inputCheck = (auth.uiSessionAllowlist ?? DASHBOARD_SESSION_ALLOWLIST).inputChecks?.get(op.name);
        if (inputCheck && !inputCheck(parsed.data)) return uiSessionForbidden();
    }

    // 3. Handle. Forward the authenticated trust bit and adapter-computed source key so handlers
    // can apply their reviewed policy without trusting request payload data.
    try {
        let completeRepairSnapshotPage: (() => void) | undefined;
        let cancelRepairSnapshotPage: (() => void) | undefined;
        const operationContext: OperationContext = {
            ...ctx,
            credential: req.credential,
            trusted: req.trusted,
            principal,
            repairSnapshotToken: req.repairSnapshotToken,
            completeRepairSnapshotPageOnSuccess: effect => {
                if (completeRepairSnapshotPage) {
                    throw new Error("operation registered more than one repair snapshot page completion");
                }
                completeRepairSnapshotPage = effect;
            },
            cancelRepairSnapshotPageOnFailure: effect => {
                if (cancelRepairSnapshotPage) {
                    throw new Error("operation registered more than one repair snapshot page cancellation");
                }
                cancelRepairSnapshotPage = effect;
            },
            rateLimitKey: req.rateLimitKey ?? "global"
        };
        const data = await op.handler(operationContext, parsed.data);
        // `await` gives TypeScript `Awaited<O>` while a Zod schema parses to the operation's
        // declared `O`. Operation outputs are value types, so keep that declared type through
        // validation (including schemas that transform or strip fields).
        let responseData: O;
        try {
            const checked = await op.outputSchema.safeParseAsync(data);
            if (!checked.success) {
                // Never log the returned value or Zod issue paths: response objects can contain
                // messages, addresses, tokens, or user-controlled record keys. The operation
                // name, issue count, and issue codes are sufficient to diagnose schema drift.
                const codes = [...new Set(checked.error.issues.map(issue => issue.code))].join(",");
                cancelRepairSnapshotPage?.();
                return createOutputContractViolationEnvelope(ctx.logger, op.name, {
                    kind: "schema_mismatch",
                    issueCount: checked.error.issues.length,
                    issueCodes: codes || "unknown"
                });
            }
            // Send the schema's parsed output. Zod may deliberately strip unknown keys or
            // normalize values; using the original handler value after validating a clone would
            // let the runtime response disagree with the generated output schema.
            responseData = checked.data;
        } catch {
            // A custom/async schema callback can itself throw. Treat that as the same server
            // contract fault without reflecting the thrown error or response data to logs.
            cancelRepairSnapshotPage?.();
            return createOutputContractViolationEnvelope(ctx.logger, op.name, {
                kind: "schema_callback_failure"
            });
        }
        completeRepairSnapshotPage?.();
        if (op.adminOnly && req.trusted) {
            // The only record of who changed what: one fixed line per successful local-admin action,
            // naming the operation and the top-level input keys (never their values).
            try {
                ctx.logger.info(
                    `admin operation succeeded; operation=${operationLogLabel(op.name)}; inputKeys=${auditInputKeys(parsed.data)}`
                );
            } catch {
                // Diagnostics never change the response.
            }
        }
        return success(responseData);
    } catch (e) {
        const classified = classifiedErrorResponse(e);
        if (classified) return classified;

        const declared = declaredErrorResponse(op, e);
        if (declared) return declared;

        // Unclassified failures may contain message text, credentials, SQL, URLs, or private paths.
        return createInternalErrorEnvelope(ctx.logger, e, { kind: "operation", operationName: op.name });
    }
}
