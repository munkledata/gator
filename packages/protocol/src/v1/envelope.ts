/**
 * BlueBubbles v1 wire envelope — **FROZEN**.
 *
 * Every REST (`/api/v1`) and Socket.IO response a client receives is shaped by
 * `ResponseFormat`. Thousands of deployed Android/iOS/desktop/web clients parse
 * these fields by name, so this contract must remain byte-compatible forever.
 *
 * This file is the single typed source of truth for that contract. New, additive
 * fields (e.g. a v2 capability object) are allowed; renames/removals are not.
 */

/** HTTP-style status codes the server is allowed to emit on the wire. 409/413/503 are additive:
 *  409 = an idempotency key reused for a different send; 413 = an upload over a hard media limit;
 *  503 = a transient service boundary failure. Clients treat unknown 4xx/5xx by range. */
export type ValidStatus = 200 | 201 | 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503;

/** Human-readable status strings paired with {@link ValidStatus}. */
export enum ResponseMessage {
    SUCCESS = "Success",
    CREATED = "Created",
    BAD_REQUEST = "Bad Request",
    SERVER_ERROR = "Server Error",
    UNAUTHORIZED = "Unauthorized",
    FORBIDDEN = "Forbidden",
    NOT_FOUND = "Not Found",
    CONFLICT = "Conflict",
    NO_DATA = "No Data",
    PAYLOAD_TOO_LARGE = "Payload Too Large",
    SERVICE_UNAVAILABLE = "Service Unavailable"
}

/** Optional structured error block returned alongside a non-2xx status. */
export interface ResponseError {
    type?: string;
    message: string;
    /** When present, tells the client whether retrying the SAME request can succeed
     *  (true: transient bridge outage; false/absent: caller judgment). */
    retryable?: boolean;
    /** Opaque correlation ID for an unexpected server error. Clients may include it in support
     *  reports; it contains no user, request, or machine data. */
    requestId?: string;
}

/**
 * The container every response is wrapped in.
 *
 * @typeParam T - the shape of `data` for this particular endpoint.
 */
export interface ResponseFormat<T = unknown> {
    status: ValidStatus;
    message: ResponseMessage | string;
    error?: ResponseError;
    data?: T | null;
    /** Present on paginated list endpoints. */
    metadata?: ResponseMetadata;
}

/** Pagination/economy metadata attached to list responses. */
export interface ResponseMetadata {
    offset?: number;
    limit?: number;
    total?: number;
    count?: number;
}

/** Convenience constructor for a success envelope. Keeps the frozen shape in one place. */
export function success<T>(data: T, message: string = ResponseMessage.SUCCESS): ResponseFormat<T> {
    return { status: 200, message, data };
}

/** Convenience constructor for an error envelope. */
export function failure(
    status: Exclude<ValidStatus, 200 | 201>,
    message: string,
    error?: ResponseError
): ResponseFormat<never> {
    // Omit the key entirely (not `error: undefined`) so in-memory consumers using
    // `"error" in env` / Object.keys see the same shape the JSON wire carries.
    return error === undefined ? { status, message } : { status, message, error };
}
