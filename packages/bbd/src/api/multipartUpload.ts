/**
 * Multipart upload helpers shared by the attachment route (attachmentUploadRoutes.ts) and the
 * group icon route (groupIconRoutes.ts).
 */
import path from "node:path";
import type { Readable } from "node:stream";
import { failure, ResponseMessage } from "@bluebubbles/protocol";

export class UploadFileSizeLimitError extends Error {
    constructor(readonly maxBytes: number) {
        super(`upload exceeds the configured ${maxBytes}-byte file limit`);
        this.name = "UploadFileSizeLimitError";
    }
}

export class MalformedMultipartError extends Error {
    constructor() {
        super("malformed multipart/form-data body");
        this.name = "MalformedMultipartError";
    }
}

export class UploadFilenameError extends Error {
    constructor() {
        super("upload filename is invalid");
        this.name = "UploadFilenameError";
    }
}

const MULTIPART_BOUNDARY_RE = /^[0-9A-Za-z'()+_,\-./:=?](?:[0-9A-Za-z'()+_,\-./:=? ]{0,68}[0-9A-Za-z'()+_,\-./:=?])?$/;
const MAX_UPLOAD_FILENAME_BYTES = 255;

function multipartBoundary(header: string | string[] | undefined): string {
    if (typeof header !== "string") throw new MalformedMultipartError();
    const segments: string[] = [];
    let start = 0;
    let quoted = false;
    let escaped = false;
    for (let index = 0; index < header.length; index += 1) {
        const character = header[index]!;
        if (escaped) {
            escaped = false;
            continue;
        }
        if (quoted && character === "\\") {
            escaped = true;
        } else if (character === '"') {
            quoted = !quoted;
        } else if (!quoted && character === ";") {
            segments.push(header.slice(start, index));
            start = index + 1;
        }
    }
    if (quoted || escaped) throw new MalformedMultipartError();
    segments.push(header.slice(start));
    if (segments.shift()?.trim().toLowerCase() !== "multipart/form-data") {
        throw new MalformedMultipartError();
    }

    let boundary: string | undefined;
    for (const segment of segments) {
        const separator = segment.indexOf("=");
        if (separator < 0) continue;
        const name = segment.slice(0, separator).trim().toLowerCase();
        if (name !== "boundary") continue;
        if (boundary !== undefined) throw new MalformedMultipartError();
        const rawValue = segment.slice(separator + 1).trim();
        if (rawValue.startsWith('"')) {
            if (rawValue.length < 2 || !rawValue.endsWith('"')) throw new MalformedMultipartError();
            let decoded = "";
            for (let index = 1; index < rawValue.length - 1; index += 1) {
                const character = rawValue[index]!;
                if (character === "\\") {
                    index += 1;
                    if (index >= rawValue.length - 1) throw new MalformedMultipartError();
                    decoded += rawValue[index]!;
                } else if (character === '"') {
                    throw new MalformedMultipartError();
                } else {
                    decoded += character;
                }
            }
            boundary = decoded;
        } else {
            boundary = rawValue;
        }
    }
    if (!boundary || !MULTIPART_BOUNDARY_RE.test(boundary)) throw new MalformedMultipartError();
    return boundary;
}

export interface MultipartClosingBoundaryTracker {
    assertComplete(): void;
    stop(): void;
}

/** Detect the closing delimiter that @fastify/multipart currently hides on unexpected EOF. */
export function trackMultipartClosingBoundary(
    source: Readable,
    contentType: string | string[] | undefined
): MultipartClosingBoundaryTracker {
    const boundary = multipartBoundary(contentType);
    const marker = Buffer.from(`\r\n--${boundary}--`, "ascii");
    const suffixLimit = marker.length - 1;
    let suffix = Buffer.alloc(0);
    let found = false;
    const onData = (value: Buffer | string): void => {
        if (found) return;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (chunk.indexOf(marker) >= 0) {
            found = true;
            suffix = Buffer.alloc(0);
            return;
        }
        if (suffix.length > 0) {
            const prefix = chunk.subarray(0, Math.min(chunk.length, suffixLimit));
            if (Buffer.concat([suffix, prefix]).indexOf(marker) >= 0) {
                found = true;
                suffix = Buffer.alloc(0);
                return;
            }
        }
        if (chunk.length >= suffixLimit) {
            suffix = Buffer.from(chunk.subarray(chunk.length - suffixLimit));
        } else {
            const combined = Buffer.concat([suffix, chunk]);
            suffix = Buffer.from(combined.subarray(Math.max(0, combined.length - suffixLimit)));
        }
    };
    source.on("data", onData);
    return {
        assertComplete(): void {
            if (!found) throw new MalformedMultipartError();
        },
        stop(): void {
            source.off("data", onData);
            suffix = Buffer.alloc(0);
        }
    };
}

export function safeUploadFilename(value: string | undefined, fallback: string): string {
    const candidate = value === undefined || value.length === 0 ? fallback : value;
    if (candidate.includes("\0")) throw new UploadFilenameError();
    const basename = path.basename(candidate);
    if (
        basename.length === 0 ||
        basename === "." ||
        basename === ".." ||
        Buffer.byteLength(basename, "utf8") > MAX_UPLOAD_FILENAME_BYTES
    ) {
        throw new UploadFilenameError();
    }
    return basename;
}

export interface UploadHttpResponse {
    statusCode: number;
    body: unknown;
    closeConnection?: boolean;
}

const MULTIPART_LIMIT_ERROR_CODES = new Set([
    "BBD_MULTIPART_LIMIT",
    "FST_PARTS_LIMIT",
    "FST_FILES_LIMIT",
    "FST_FIELDS_LIMIT",
    "FST_REQ_FILE_TOO_LARGE"
]);
const MULTIPART_BAD_REQUEST_ERROR_CODES = new Set([
    "FST_PROTO_VIOLATION",
    "FST_INVALID_MULTIPART_CONTENT_TYPE",
    "FST_INVALID_JSON_FIELD_ERROR"
]);

/**
 * Turn parser failures caused by a bad multipart request into stable client-error envelopes.
 * The message test also matches MalformedMultipartError and the upload routes' own "Premature close
 * while ..." errors. If one of those texts stops matching, its 400 becomes a 500.
 */
export function multipartClientError(error: unknown): UploadHttpResponse | undefined {
    const code =
        typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
            ? error.code
            : undefined;
    const message = error instanceof Error ? error.message : String(error);

    if (code && MULTIPART_LIMIT_ERROR_CODES.has(code)) {
        return {
            statusCode: 413,
            closeConnection: true,
            body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                type: "multipart_limit",
                retryable: false,
                message
            })
        };
    }

    if (
        (code && MULTIPART_BAD_REQUEST_ERROR_CODES.has(code)) ||
        /unexpected end of (?:form|multipart data)|part terminated early|premature close|malformed (?:multipart|part)|multipart.*boundary not found/i.test(
            message
        )
    ) {
        return {
            statusCode: 400,
            closeConnection: true,
            body: failure(400, ResponseMessage.BAD_REQUEST, {
                type: "malformed_multipart",
                retryable: false,
                message: "malformed multipart/form-data body"
            })
        };
    }

    return undefined;
}

export function declaredUploadLength(header: string | string[] | undefined): number | undefined {
    if (typeof header !== "string" || !/^\d+$/.test(header)) return undefined;
    const value = Number(header);
    return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * The signal's abort reason when it is an Error. Otherwise a generic Error, whose text is the
 * attachment route's original wording.
 */
export function abortReason(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error("attachment upload aborted");
}

/** Await one multipart iterator step, but reject immediately when the upload deadline/client abort fires. */
export function nextWithAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            signal.removeEventListener("abort", onAbort);
            reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        iterator.next().then(
            value => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            error => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            }
        );
    });
}
