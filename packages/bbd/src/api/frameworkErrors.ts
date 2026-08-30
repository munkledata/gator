import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";
import { createInternalErrorEnvelope } from "./execute";
import { setSecurityHeaders } from "./securityHeaders";
import type { Logger } from "../core/logger";

function errorCode(error: unknown): unknown {
    if ((typeof error !== "object" || error === null) && typeof error !== "function") return undefined;
    try {
        return (error as Record<string, unknown>)["code"];
    } catch {
        return undefined;
    }
}

/**
 * Bind Fastify's pre-routing error boundary to the application logger. Malformed URLs and
 * overlong route parameters keep their reviewed fixed text responses. A future/unexpected
 * framework failure uses the same correlated, generic JSON envelope as the global route error
 * handler, because Fastify invokes this callback instead of `setErrorHandler` for these failures.
 */
export function createSafeFastifyFrameworkErrors(
    logger: Logger
): NonNullable<FastifyServerOptions["frameworkErrors"]> {
    return (error, _request, reply) => {
        const code = errorCode(error);
        const clientStatus = code === "FST_ERR_MAX_PARAM_LENGTH" ? 414 : code === "FST_ERR_BAD_URL" ? 400 : null;

        setSecurityHeaders(reply);
        reply.header("Cache-Control", "no-store");
        // Fastify declares this callback as generic over every possible route reply schema. These
        // responses are deliberately outside routing, so use the schema-free reply view to send.
        if (clientStatus !== null) {
            return (reply as FastifyReply).code(clientStatus).type("text/plain").send("Bad request");
        }

        const envelope = createInternalErrorEnvelope(logger, error, { kind: "http-request" });
        return (reply as FastifyReply).code(500).send(envelope);
    };
}

interface SafeFastifyClientError {
    status: 400 | 413;
    message: ResponseMessage;
    detail: string;
    type: string;
}

const LEGACY_ATTACHMENT_PATH = "/api/v1/message/attachment";
const LEGACY_ATTACHMENT_TOO_LARGE_DETAIL =
    "This legacy JSON attachment request is too large. Upgrade the client and use multipart/form-data at " +
    "POST /api/v1/message/attachment/upload for supported attachment transports.";

function isLegacyAttachmentRequest(request: FastifyRequest): boolean {
    return request.method === "POST" && request.routeOptions.url === LEGACY_ATTACHMENT_PATH;
}

/**
 * Parser errors are code-owned client failures. Preserve their reviewed 400/413 behavior with
 * fixed prose; every other route/hook failure is an unexpected correlated 500.
 */
function safeFastifyClientError(
    error: unknown,
    request: FastifyRequest
): SafeFastifyClientError | undefined {
    switch (errorCode(error)) {
        case "FST_ERR_CTP_BODY_TOO_LARGE":
            return {
                status: 413,
                message: ResponseMessage.PAYLOAD_TOO_LARGE,
                detail: isLegacyAttachmentRequest(request)
                    ? LEGACY_ATTACHMENT_TOO_LARGE_DETAIL
                    : "request body is too large",
                type: "payload_too_large"
            };
        case "FST_ERR_CTP_EMPTY_JSON_BODY":
        case "FST_ERR_CTP_INVALID_CONTENT_LENGTH":
        case "FST_ERR_CTP_INVALID_JSON_BODY":
        case "FST_ERR_CTP_INVALID_MEDIA_TYPE":
            return {
                status: 400,
                message: ResponseMessage.BAD_REQUEST,
                detail: "request body is invalid",
                type: "validation"
            };
        default:
            return undefined;
    }
}

/** Install the application-wide boundary for errors outside `executeOperation`. */
export function installSafeFastifyErrorHandler(app: FastifyInstance, logger: Logger): void {
    app.setErrorHandler((error, request, reply) => {
        setSecurityHeaders(reply);
        reply.header("Cache-Control", "no-store");

        const clientError = safeFastifyClientError(error, request);
        if (clientError) {
            return reply.status(clientError.status).send(
                failure(clientError.status, clientError.message, {
                    type: clientError.type,
                    message: clientError.detail,
                    retryable: false
                })
            );
        }

        const envelope = createInternalErrorEnvelope(logger, error, { kind: "http-request" });
        return reply.status(500).send(envelope);
    });
}
