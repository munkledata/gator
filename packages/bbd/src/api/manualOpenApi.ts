import { MESSAGE_PART_INDEX_MAX, ResponseMessage } from "@bluebubbles/protocol";
import { z, type ZodType } from "zod";
import {
    RCS_ATTEMPT_GUID_MAX_CHARS,
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_TEMP_GUID_MAX_BYTES
} from "../rcs/rcsAttemptCorrelation";
import { ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES, ATTACHMENT_TEXT_MAX_UTF8_BYTES } from "./attachmentUploadRoutes";
import type { OpenApiInfo } from "./openapi";
import { generateOpenApi, schemaForOpenApi } from "./openapi";
import type { OperationRegistry } from "./registry";

type JsonObject = Record<string, unknown>;
type ManualSecurity = "public" | "authenticated" | "local-admin" | "download-grant";
type ManualNetworkScope = "all-api-listeners" | "primary-listener" | "loopback-oauth-callback";

interface ManualParameterContract {
    readonly name: string;
    readonly in: "path" | "query" | "header";
    readonly required: boolean;
    readonly schema: ZodType;
    readonly example?: unknown;
}

interface ManualBodyContract {
    readonly mediaType: "multipart/form-data";
    readonly schema: ZodType;
    readonly binaryProperties: readonly string[];
    readonly example: unknown;
}

interface ManualContentContract {
    readonly mediaType: string;
    readonly zodSchema?: ZodType;
    readonly rawSchema?: JsonObject;
    readonly example?: unknown;
}

interface ManualResponseContract {
    readonly status: number;
    readonly description: string;
    readonly content?: readonly ManualContentContract[];
    readonly headers?: JsonObject;
}

/**
 * A deliberately manual Fastify route that cannot honestly use the JSON operation registry.
 * Binary streams, multipart bodies, liveness JSON, and the OAuth HTML callback live here so the
 * published document can be complete without pretending these routes return v1 JSON envelopes.
 */
export interface ManualRouteContract {
    readonly operationId: string;
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly summary: string;
    readonly description: string;
    readonly security: ManualSecurity;
    readonly networkScope: ManualNetworkScope;
    readonly parameters?: readonly ManualParameterContract[];
    readonly requestBody?: ManualBodyContract;
    readonly responses: readonly ManualResponseContract[];
}

const IdentifierSchema = z.string().min(1);
const AttachmentTextSchema = z
    .string()
    .min(1)
    .max(ATTACHMENT_TEXT_MAX_UTF8_BYTES)
    .refine(
        value =>
            Buffer.byteLength(value, "utf8") <= ATTACHMENT_TEXT_MAX_UTF8_BYTES &&
            Buffer.from(value, "utf8").toString("utf8") === value,
        `text must be well-formed UTF-8 up to ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} bytes`
    );
const AttachmentSubjectSchema = z
    .string()
    .max(ATTACHMENT_TEXT_MAX_UTF8_BYTES)
    .refine(
        value =>
            Buffer.byteLength(value, "utf8") <= ATTACHMENT_TEXT_MAX_UTF8_BYTES &&
            Buffer.from(value, "utf8").toString("utf8") === value,
        `subject must be well-formed UTF-8 up to ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} bytes`
    );
const AttachmentReplyGuidSchema = z
    .string()
    .min(1)
    .max(ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES)
    .refine(
        value =>
            Buffer.byteLength(value, "utf8") <= ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES &&
            Buffer.from(value, "utf8").toString("utf8") === value,
        `selectedMessageGuid must be well-formed UTF-8 up to ${ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES} bytes`
    );
const BinarySchema: JsonObject = { type: "string", format: "binary" };
const HtmlSchema: JsonObject = { type: "string" };
const OpenApiDocumentSchema: JsonObject = {
    type: "object",
    required: ["openapi", "info", "paths"],
    properties: {
        openapi: { type: "string", enum: ["3.0.3"] },
        info: { type: "object" },
        paths: { type: "object" },
        components: { type: "object" }
    },
    additionalProperties: true
};

const FailureErrorSchema = z
    .object({
        type: z.string().optional(),
        message: z.string(),
        retryable: z.boolean().optional(),
        requestId: z.guid().optional()
    })
    .strict();

const failureEnvelope = (status: number, message: ResponseMessage): ZodType =>
    z
        .object({
            status: z.literal(status),
            message: z.literal(message),
            error: FailureErrorSchema.optional()
        })
        .strict();

const successEnvelope = (data: ZodType): ZodType =>
    z
        .object({
            status: z.literal(200),
            message: z.literal(ResponseMessage.SUCCESS),
            data
        })
        .strict();

const standardJsonError = (
    status: 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503,
    description: string
): ManualResponseContract => {
    const messages = {
        400: ResponseMessage.BAD_REQUEST,
        401: ResponseMessage.UNAUTHORIZED,
        403: ResponseMessage.FORBIDDEN,
        404: ResponseMessage.NOT_FOUND,
        409: ResponseMessage.CONFLICT,
        413: ResponseMessage.PAYLOAD_TOO_LARGE,
        500: ResponseMessage.SERVER_ERROR,
        503: ResponseMessage.SERVICE_UNAVAILABLE
    } as const;
    return {
        status,
        description,
        content: [{ mediaType: "application/json", zodSchema: failureEnvelope(status, messages[status]) }]
    };
};

const authenticatedErrors = [
    standardJsonError(401, "The Authorization bearer password or local-admin token is missing or invalid."),
    standardJsonError(403, "Authentication is rate-limited after repeated failures.")
] as const;

const concealedReadErrors = [
    standardJsonError(403, "Authentication is rate-limited after repeated failures."),
    standardJsonError(404, "The resource is absent, unavailable, or the caller is not authenticated.")
] as const;

const AttachmentMetadataSchema = successEnvelope(
    z
        .object({
            mimeType: z.string().nullable(),
            transferName: z.string().nullable(),
            size: z.number().int().nonnegative().nullable(),
            width: z.number().int().nonnegative().nullable(),
            height: z.number().int().nonnegative().nullable()
        })
        .strict()
);

const SendResultEnvelopeSchema = successEnvelope(
    z.union([
        z
            .object({
                guid: z.string().min(1).optional(),
                viaPrivateApi: z.boolean()
            })
            .strict(),
        z
            .object({
                guid: z.string().min(1),
                viaPrivateApi: z.literal(false),
                attemptGuid: z
                    .guid()
                    .max(RCS_ATTEMPT_GUID_MAX_CHARS)
                    .describe("Server-owned UUID for the admitted RCS physical send attempt."),
                clientAttemptGeneration: z
                    .number()
                    .int()
                    .min(1)
                    .max(RCS_CLIENT_ATTEMPT_GENERATION_MAX)
                    .describe("App-owned retry generation round-tripped for the admitted RCS physical send attempt.")
                    .optional()
            })
            .strict()
    ])
);

const GroupIconResultEnvelopeSchema = successEnvelope(
    z.object({ updated: z.literal(true), guid: z.string().min(1), operation: z.literal("set") }).strict()
);

export const HealthResponseSchema = z
    .object({
        ok: z.literal(true)
    })
    .strict();

const attachmentGuidParameter = (): ManualParameterContract => ({
    name: "guid",
    in: "path",
    required: true,
    schema: IdentifierSchema,
    example: "at_0_12345678-1234-1234-1234-123456789abc"
});

const originalParameter = (): ManualParameterContract => ({
    name: "original",
    in: "query",
    required: false,
    schema: z.enum(["true", "1"]),
    example: "true"
});

const downloadGrantParameter = (): ManualParameterContract => ({
    name: "downloadGrant",
    in: "query",
    required: false,
    schema: z.string().min(1).max(64)
});

/** Complete reviewed inventory of Fastify routes mounted outside OperationRegistry. */
export const MANUAL_ROUTE_CONTRACTS: readonly ManualRouteContract[] = [
    {
        operationId: "health",
        method: "GET",
        path: "/api/v1/health",
        summary: "Read daemon liveness",
        description: "Unauthenticated liveness only; it exposes no uptime or local subsystem state.",
        security: "public",
        networkScope: "all-api-listeners",
        responses: [
            {
                status: 200,
                description: "The daemon is running.",
                content: [
                    {
                        mediaType: "application/json",
                        zodSchema: HealthResponseSchema,
                        example: { ok: true }
                    }
                ]
            }
        ]
    },
    {
        operationId: "download-attachment-bytes",
        method: "GET",
        path: "/api/v1/attachment/:guid/download",
        summary: "Stream iMessage attachment bytes",
        description:
            "Streams the original attachment, an optional image transform, or one byte range. This is a binary route, not a v1 JSON operation. An iPhone voice message (Core Audio Format, .caf) is converted and streamed as AAC audio/mp4 named .m4a, matching how the attachment list describes it; if it cannot be converted the route returns a JSON error with error.type voice_message_conversion_failed (503, retryable, when busy or after a passing failure such as a timeout; 500 when afconvert rejects the file) instead of the CAF. original=true streams the stored file unconverted.",
        security: "download-grant",
        networkScope: "all-api-listeners",
        parameters: [
            attachmentGuidParameter(),
            { name: "width", in: "query", required: false, schema: z.string(), example: "1024" },
            { name: "format", in: "query", required: false, schema: z.enum(["jpeg", "png", "gif"]), example: "jpeg" },
            { name: "quality", in: "query", required: false, schema: z.string(), example: "85" },
            originalParameter(),
            { name: "Range", in: "header", required: false, schema: z.string(), example: "bytes=0-1023" }
        ],
        responses: [
            {
                status: 200,
                description: "Complete or transformed attachment bytes.",
                content: [{ mediaType: "application/octet-stream", rawSchema: BinarySchema }]
            },
            {
                status: 206,
                description: "The requested byte range.",
                content: [{ mediaType: "application/octet-stream", rawSchema: BinarySchema }],
                headers: {
                    "Content-Range": { schema: { type: "string" } },
                    "Accept-Ranges": { schema: { type: "string", enum: ["bytes"] } }
                }
            },
            ...concealedReadErrors,
            { status: 416, description: "The requested byte range is outside the file." },
            standardJsonError(
                500,
                "afconvert rejected a voice message, so it cannot be served as .m4a (error.type voice_message_conversion_failed)."
            ),
            standardJsonError(
                503,
                "Voice message conversion is busy or failed in a way that may pass; retry (error.type voice_message_conversion_failed)."
            )
        ]
    },
    {
        operationId: "read-attachment-metadata",
        method: "GET",
        path: "/api/v1/attachment/:guid/metadata",
        summary: "Read attachment metadata",
        description:
            "Returns a v1 JSON envelope with byte size and image dimensions when available. A voice message (.caf) is described as the audio/mp4 .m4a the download serves, with size null until it has been converted; original=true describes the stored file.",
        security: "download-grant",
        networkScope: "all-api-listeners",
        parameters: [attachmentGuidParameter(), originalParameter()],
        responses: [
            {
                status: 200,
                description: "Attachment metadata.",
                content: [
                    {
                        mediaType: "application/json",
                        zodSchema: AttachmentMetadataSchema,
                        example: {
                            status: 200,
                            message: ResponseMessage.SUCCESS,
                            data: {
                                mimeType: "image/jpeg",
                                transferName: "photo.jpg",
                                size: 24576,
                                width: 800,
                                height: 600
                            }
                        }
                    }
                ]
            },
            ...concealedReadErrors
        ]
    },
    {
        operationId: "read-attachment-video-poster",
        method: "GET",
        path: "/api/v1/attachment/:guid/poster",
        summary: "Read a video attachment's preview picture",
        description:
            "Returns a JPEG of one frame about a second into an iMessage video attachment, turned upright, with its longest side at most width pixels (64 to 1024, default 512). It is made by the bundled gator-video-poster program inside a deny-by-default sandbox and is never the video itself. 404 means there is no poster: no such attachment, not a video, video previews off, or a video no poster can be made from. 503 means busy or a passing failure (error.type video_poster_unavailable); retry later. Offered only while server info reports supports_video_poster. HEAD is not offered.",
        security: "authenticated",
        networkScope: "all-api-listeners",
        parameters: [
            attachmentGuidParameter(),
            { name: "width", in: "query", required: false, schema: z.string(), example: "512" }
        ],
        responses: [
            {
                status: 200,
                description: "The preview picture, with Content-Length.",
                content: [{ mediaType: "image/jpeg", rawSchema: BinarySchema }]
            },
            ...concealedReadErrors,
            standardJsonError(
                503,
                "A preview could not be made right now (busy or a passing failure); retry later (error.type video_poster_unavailable)."
            )
        ]
    },
    {
        operationId: "read-attachment-live-photo",
        method: "GET",
        path: "/api/v1/attachment/:guid/live",
        summary: "Stream a Live Photo's motion clip",
        description:
            "Streams the motion clip of a Live Photo, asked for by the still image's GUID, as video/quicktime, or one byte range of it. Messages keeps the clip as a .MOV file beside the still with no attachment row of its own; it passes the same containment and file checks as any attachment. 404 means no clip: no such attachment, not a still image, not a Live Photo, or a clip that is missing or failed a check. The attachment list marks a Live Photo with hasLivePhoto. Offered while server info reports supports_live_photo. HEAD is not offered.",
        security: "authenticated",
        networkScope: "all-api-listeners",
        parameters: [
            attachmentGuidParameter(),
            { name: "Range", in: "header", required: false, schema: z.string(), example: "bytes=0-1023" }
        ],
        responses: [
            {
                status: 200,
                description: "The whole clip, with Content-Length.",
                content: [{ mediaType: "video/quicktime", rawSchema: BinarySchema }]
            },
            {
                status: 206,
                description: "The requested byte range of the clip.",
                content: [{ mediaType: "video/quicktime", rawSchema: BinarySchema }],
                headers: {
                    "Content-Range": { schema: { type: "string" } },
                    "Accept-Ranges": { schema: { type: "string", enum: ["bytes"] } }
                }
            },
            ...concealedReadErrors,
            { status: 416, description: "The requested byte range is outside the clip." }
        ]
    },
    {
        operationId: "upload-message-attachment",
        method: "POST",
        path: "/api/v1/message/attachment/upload",
        summary: "Send a streamed attachment",
        description:
            "Stages one multipart file to disk. RCS supports one nonempty text field alongside media but rejects reply metadata. Separately gated iMessage slices accept one JPEG/PNG image or PDF up to 10 MiB in an existing one-to-one chat, with a required tempGuid. Bounded plain caption text requires its own live helper capability; subject, reply, and audio fields remain unavailable. PDF also requires its separate capability. Routing fields must precede the file.",
        security: "authenticated",
        networkScope: "all-api-listeners",
        requestBody: {
            mediaType: "multipart/form-data",
            schema: z
                .object({
                    chatGuid: IdentifierSchema,
                    tempGuid: z
                        .string()
                        .min(1)
                        .max(RCS_TEMP_GUID_MAX_BYTES)
                        .describe(`Logical send identity, limited to ${RCS_TEMP_GUID_MAX_BYTES} UTF-8 bytes.`)
                        .optional(),
                    clientAttemptGeneration: z
                        .number()
                        .int()
                        .min(1)
                        .max(RCS_CLIENT_ATTEMPT_GENERATION_MAX)
                        .describe("App-owned retry generation; requires a nonempty tempGuid.")
                        .optional(),
                    name: z.string().min(1).optional(),
                    subject: AttachmentSubjectSchema.describe(
                        `Legacy attachment subject; when RCS-routed it is media text and shares the ${ATTACHMENT_TEXT_MAX_UTF8_BYTES}-byte limit.`
                    ).optional(),
                    text: AttachmentTextSchema.describe(
                        `RCS media text or separately gated narrow iMessage JPEG/PNG/PDF caption, limited to ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} UTF-8 bytes.`
                    ).optional(),
                    selectedMessageGuid: AttachmentReplyGuidSchema.describe(
                        "iMessage reply target; unsupported for RCS media."
                    ).optional(),
                    partIndex: z
                        .number()
                        .int()
                        .min(0)
                        .max(MESSAGE_PART_INDEX_MAX)
                        .describe("Reply part; requires selectedMessageGuid and is unsupported for RCS media.")
                        .optional(),
                    file: z.string()
                })
                .strict()
                .refine(value => value.clientAttemptGeneration === undefined || Boolean(value.tempGuid), {
                    path: ["clientAttemptGeneration"],
                    message: "clientAttemptGeneration requires a nonempty tempGuid"
                })
                .refine(value => value.partIndex === undefined || Boolean(value.selectedMessageGuid), {
                    path: ["partIndex"],
                    message: "partIndex requires a nonempty selectedMessageGuid"
                })
                .refine(value => !(value.text !== undefined && Boolean(value.subject)), {
                    path: ["text"],
                    message: "text and the legacy subject field cannot both be non-empty"
                }),
            binaryProperties: ["file"],
            example: {
                chatGuid: "RCS;-;example-conversation",
                tempGuid: "client-generated-id",
                clientAttemptGeneration: 1,
                name: "photo.jpg",
                text: "A caption sent with the photo",
                file: "(binary)"
            }
        },
        responses: [
            {
                status: 200,
                description: "The attachment was handed off for delivery.",
                content: [
                    {
                        mediaType: "application/json",
                        zodSchema: SendResultEnvelopeSchema,
                        example: {
                            status: 200,
                            message: ResponseMessage.SUCCESS,
                            data: {
                                guid: "message-guid",
                                viaPrivateApi: false,
                                attemptGuid: "00000000-0000-4000-8000-000000000004",
                                clientAttemptGeneration: 1
                            }
                        }
                    }
                ]
            },
            standardJsonError(400, "The multipart request, routing fields, filename, or idempotency key is invalid."),
            ...authenticatedErrors,
            standardJsonError(404, "The one-to-one iMessage chat does not exist."),
            standardJsonError(409, "The idempotency key was already used for different content."),
            standardJsonError(413, "The file or configured staging budget is too large."),
            standardJsonError(500, "Attachment dispatch failed or has an unknown outcome."),
            standardJsonError(503, "Upload capacity, staging, or the RCS sidecar is temporarily unavailable.")
        ]
    },
    {
        operationId: "upload-message-attachments",
        method: "POST",
        path: "/api/v1/message/attachments/upload",
        summary: "Send several files as one iMessage (FP-006)",
        description:
            "Answers 503 imessage_restored_send_unavailable before reading any form field (no upload slot, staging or sweep) unless server-info `supports_imessage_attachments_v2` is true; a group (`iMessage;+;` or `any;+;`) also needs `supports_imessage_group_attachment_upload`. Fields chatGuid, tempGuid and an optional caption `text` must precede the files. Accepts 1-10 files of the allowlisted kinds (png, jpg/jpeg, gif, heic/heif, mov, mp4, m4v, m4a, mp3, aac, wav, caf, pdf, zip, docx, xlsx, pptx, pages, numbers, key, doc, xls, ppt, rtf, txt, csv); each file's extension and leading bytes must agree. Limits: 1000 MiB per file, 1000 MiB per message (server-info `imessage_restored_attachment_max_file_bytes` and `imessage_restored_attachment_max_total_bytes` state them in bytes), txt/csv at most 1 MiB of valid UTF-8; the whole request must arrive within 60 minutes. The chat is checked when the first file starts, before any bytes are staged: a target that is not an iMessage chat address (RCS or SMS, for example) or is not an existing iMessage chat in chat.db is a 400 imessage_restored_send_invalid_target; a group without its switch, a disconnected helper or an unreadable chat.db is a 503 imessage_restored_send_unavailable; it is checked again before dispatch. Every send goes through the durable retry ledger: retrying the same tempGuid with the same files replays a recorded acknowledgement without sending again. When the helper's outcome is unknown, the first attempt and every retry with that tempGuid answer 500 idempotency_outcome_unknown; the message may already have been sent, so it must never be retried. A replay is answered from the ledger only while the route is open: a replay that arrives after the switch was turned off (or while the helper is away) gets the 503 instead, and that 503 does not prove an earlier attempt with that tempGuid was not sent.",
        security: "authenticated",
        networkScope: "all-api-listeners",
        requestBody: {
            mediaType: "multipart/form-data",
            schema: z
                .object({
                    chatGuid: IdentifierSchema.describe(
                        "An existing iMessage chat: `iMessage;-;`, `any;-;`, `iMessage;+;` or `any;+;`."
                    ),
                    tempGuid: z
                        .string()
                        .min(1)
                        .max(RCS_TEMP_GUID_MAX_BYTES)
                        .describe(`Required logical send identity, limited to ${RCS_TEMP_GUID_MAX_BYTES} UTF-8 bytes.`),
                    text: z
                        .string()
                        .min(1)
                        .max(65_536)
                        .describe(
                            "Optional nonblank caption up to 64 KiB of UTF-8; tab and newline are the only allowed controls."
                        )
                        .optional(),
                    attachment: z
                        .string()
                        .describe(
                            "One file part per attachment, 1-10 parts, each with a filename; at most 1000 MiB each and 1000 MiB together."
                        )
                })
                .strict(),
            binaryProperties: ["attachment"],
            example: {
                chatGuid: "any;+;chat123",
                tempGuid: "client-generated-id",
                text: "Photos from the trip",
                attachment: "(binary)"
            }
        },
        responses: [
            {
                status: 200,
                description: "The files were handed to Messages as one message; they stay staged for the sweeper.",
                content: [
                    {
                        mediaType: "application/json",
                        zodSchema: SendResultEnvelopeSchema,
                        example: {
                            status: 200,
                            message: ResponseMessage.SUCCESS,
                            data: { guid: "message-guid", viaPrivateApi: true }
                        }
                    }
                ]
            },
            standardJsonError(
                400,
                "The multipart request, field order, filename, file type or content, file count, caption, tempGuid, or chat target is invalid; nothing was sent."
            ),
            ...authenticatedErrors,
            standardJsonError(
                409,
                "imessage_restored_send_rejected: the helper refused the send and nothing was sent; or the tempGuid was already used for different content. (An unknown outcome is answered by the retry ledger as 500 idempotency_outcome_unknown, never as a 409.)"
            ),
            standardJsonError(413, "A file exceeds 1000 MiB or the files together exceed 1000 MiB."),
            standardJsonError(
                500,
                "idempotency_outcome_unknown: the helper's outcome is unknown, on the first attempt and on every retry with the same tempGuid. The message may already have been sent; never retry it."
            ),
            standardJsonError(
                503,
                "imessage_restored_send_unavailable: the attachment switch is off (refused before reading any form field, so even a request without files gets this 503), a group's switch is off, the helper is disconnected, or chat.db cannot be read; or upload capacity or staging is temporarily unavailable; or upload_timeout: the whole request did not arrive within 60 minutes (retryable; the connection is then closed). This request sent nothing, but on a REPLAY of a tempGuid whose earlier outcome was unknown, a 503 does not prove the original was not sent."
            )
        ]
    },
    {
        operationId: "set-chat-group-icon",
        method: "POST",
        path: "/api/v1/chat/:guid/icon",
        summary: "Set the photo for one proven existing iMessage group",
        description:
            "Accepts exactly one JPEG/PNG `icon` and one durable `tempGuid` only while the dedicated live helper capability is available.",
        security: "authenticated",
        networkScope: "all-api-listeners",
        parameters: [
            { name: "guid", in: "path", required: true, schema: IdentifierSchema, example: "iMessage;+;chat123" }
        ],
        requestBody: {
            mediaType: "multipart/form-data",
            schema: z.object({ tempGuid: z.string().min(1), icon: z.string() }).strict(),
            binaryProperties: ["icon"],
            example: { tempGuid: "group-photo-attempt-1", icon: "(binary)" }
        },
        responses: [
            {
                status: 200,
                description: "The exact group-photo update was acknowledged.",
                content: [
                    {
                        mediaType: "application/json",
                        zodSchema: GroupIconResultEnvelopeSchema
                    }
                ]
            },
            {
                status: 400,
                description:
                    "The multipart request, decoded image, retry key, or exact iMessage group proof is invalid, or the target is an unsupported RCS chat.",
                content: [
                    {
                        mediaType: "application/json",
                        zodSchema: failureEnvelope(400, ResponseMessage.BAD_REQUEST),
                        example: {
                            status: 400,
                            message: ResponseMessage.BAD_REQUEST,
                            error: {
                                type: "unsupported_rcs_action",
                                retryable: false,
                                message: "This action is not supported for RCS."
                            }
                        }
                    }
                ]
            },
            ...authenticatedErrors,
            standardJsonError(
                409,
                "The retry key conflicts, the helper rejected the command, or the outcome is unknown."
            ),
            standardJsonError(413, "The image exceeds the configured size limit."),
            standardJsonError(500, "An unexpected upload failure occurred."),
            standardJsonError(503, "Durable retry protection, the helper, upload staging, or capacity is unavailable.")
        ]
    },
    {
        operationId: "download-rcs-attachment-bytes",
        method: "GET",
        path: "/api/v1/rcs/attachment/:mediaID/download",
        summary: "Stream RCS attachment bytes",
        description:
            "Streams decrypted RCS media from the bounded local cache or loopback sidecar. This is a binary route, not a v1 JSON operation.",
        security: "download-grant",
        networkScope: "all-api-listeners",
        parameters: [{ name: "mediaID", in: "path", required: true, schema: IdentifierSchema, example: "media-123" }],
        responses: [
            {
                status: 200,
                description: "Decrypted media bytes.",
                content: [{ mediaType: "application/octet-stream", rawSchema: BinarySchema }]
            },
            ...concealedReadErrors,
            standardJsonError(500, "The sidecar media fetch failed.")
        ]
    },
    {
        operationId: "download-contact-avatar",
        method: "GET",
        path: "/api/v1/contact/:id/avatar",
        summary: "Read a contact avatar",
        description:
            "Returns JPEG or PNG avatar bytes. Missing resources and unauthenticated callers are intentionally indistinguishable.",
        security: "download-grant",
        networkScope: "all-api-listeners",
        parameters: [
            { name: "id", in: "path", required: true, schema: IdentifierSchema, example: "contact-123" },
            { name: "size", in: "query", required: false, schema: z.enum(["thumb", "full"]), example: "thumb" }
        ],
        responses: [
            {
                status: 200,
                description: "JPEG or PNG avatar bytes.",
                content: [
                    { mediaType: "image/jpeg", rawSchema: BinarySchema },
                    { mediaType: "image/png", rawSchema: BinarySchema }
                ]
            },
            ...concealedReadErrors
        ]
    },
    {
        operationId: "download-chat-background",
        method: "GET",
        path: "/api/v1/chat/:guid/background",
        summary: "Read a chat background",
        description: "Returns the resolved macOS transcript background JPEG and supports conditional requests by ETag.",
        security: "download-grant",
        networkScope: "all-api-listeners",
        parameters: [
            { name: "guid", in: "path", required: true, schema: IdentifierSchema, example: "iMessage;+;chat123" },
            {
                name: "If-None-Match",
                in: "header",
                required: false,
                schema: z.string(),
                example: '"background-version"'
            }
        ],
        responses: [
            {
                status: 200,
                description: "The background JPEG.",
                content: [{ mediaType: "image/jpeg", rawSchema: BinarySchema }],
                headers: { ETag: { schema: { type: "string" } } }
            },
            {
                status: 304,
                description: "The caller already has the current background.",
                headers: { ETag: { schema: { type: "string" } } }
            },
            ...concealedReadErrors
        ]
    },
    {
        operationId: "download-chat-group-icon",
        method: "GET",
        path: "/api/v1/chat/:guid/icon",
        summary: "Read a group chat's photo",
        description:
            "Returns an exact group's own photo as a JPEG of at most 512 px and supports conditional requests by ETag (the chat's `groupPhotoGuid`).",
        security: "authenticated",
        networkScope: "all-api-listeners",
        parameters: [
            { name: "guid", in: "path", required: true, schema: IdentifierSchema, example: "any;+;chat123" },
            {
                name: "If-None-Match",
                in: "header",
                required: false,
                schema: z.string(),
                example: '"at_0_group-photo-version"'
            }
        ],
        responses: [
            {
                status: 200,
                description: "The group photo JPEG.",
                content: [{ mediaType: "image/jpeg", rawSchema: BinarySchema }],
                headers: { ETag: { schema: { type: "string" } } }
            },
            {
                status: 304,
                description: "The caller already has the current group photo.",
                headers: { ETag: { schema: { type: "string" } } }
            },
            ...concealedReadErrors
        ]
    },
    {
        operationId: "firebase-oauth-callback",
        method: "GET",
        path: "/oauth/callback",
        summary: "Complete local Firebase OAuth setup",
        description:
            "Google redirects the local browser here. The route is mounted only on the primary listener and rejects non-loopback peers; state validation is completed by the setup service.",
        security: "public",
        networkScope: "loopback-oauth-callback",
        parameters: [
            { name: "code", in: "query", required: false, schema: z.string(), example: "authorization-code" },
            { name: "state", in: "query", required: false, schema: z.string(), example: "opaque-state" },
            { name: "error", in: "query", required: false, schema: z.string(), example: "access_denied" }
        ],
        responses: [
            {
                status: 200,
                description: "A local HTML status page; provisioning continues in the background.",
                content: [{ mediaType: "text/html", rawSchema: HtmlSchema }]
            },
            {
                status: 404,
                description: "The peer is not loopback.",
                content: [{ mediaType: "text/plain", rawSchema: HtmlSchema }]
            }
        ]
    },
    {
        operationId: "download-local-openapi",
        method: "GET",
        path: "/api/v1/openapi.json",
        summary: "Download this complete OpenAPI document",
        description:
            "Available only through Electron main's privileged proxy on the primary listener. It is deliberately absent from public TLS and tunnel listeners.",
        security: "local-admin",
        networkScope: "primary-listener",
        responses: [
            {
                status: 200,
                description: "The current generated OpenAPI document.",
                content: [{ mediaType: "application/json", rawSchema: OpenApiDocumentSchema }]
            },
            standardJsonError(401, "No valid credential was supplied."),
            standardJsonError(403, "The caller did not use Electron main's privileged local proxy.")
        ]
    }
];

/** Registry operations plus every reviewed manual Fastify surface. */
export function generateCompleteOpenApi(registry: OperationRegistry, info: OpenApiInfo): Record<string, unknown> {
    const document = generateOpenApi(registry, info);
    const paths = document["paths"] as Record<string, Record<string, unknown>>;
    const components = document["components"] as JsonObject;
    const schemas = components["schemas"] as JsonObject;
    const responseError = schemas["ResponseError"] as JsonObject;
    const responseErrorProperties = responseError["properties"] as JsonObject;

    // The complete document is the runtime-published contract. `requestId` is additive so older
    // clients remain compatible while new clients can correlate a generic 500 with its local log.
    responseErrorProperties["requestId"] = {
        type: "string",
        format: "uuid",
        description: "Opaque correlation ID for an unexpected server error."
    };

    for (const route of MANUAL_ROUTE_CONTRACTS) {
        const path = route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
        const method = route.method.toLowerCase();
        const entry = (paths[path] ??= {});
        if (entry[method]) {
            throw new Error(`duplicate complete OpenAPI contract: ${route.method} ${route.path}`);
        }
        entry[method] = manualOperationObject(route);
    }

    document["x-gator-document-scope"] = "operation-registry-and-reviewed-manual-routes";
    document["x-gator-docs-hosting"] = "local-admin-only on the primary listener";
    return document;
}

function manualOperationObject(route: ManualRouteContract): JsonObject {
    const parameters = [
        ...(route.parameters ?? []),
        ...(route.security === "download-grant" ? [downloadGrantParameter()] : [])
    ];
    return {
        operationId: route.operationId,
        summary: route.summary,
        description: route.description,
        security:
            route.security === "public"
                ? []
                : route.security === "local-admin"
                  ? [{ localAdmin: [] }]
                  : route.security === "download-grant"
                    ? [{ bearerAuth: [] }, { localAdmin: [] }, { downloadGrant: [] }]
                    : [{ bearerAuth: [] }, { localAdmin: [] }],
        "x-gator-route-kind": "manual-fastify",
        "x-gator-network-scope": route.networkScope,
        ...(parameters.length > 0 ? { parameters: parameters.map(parameterObject) } : {}),
        ...(route.requestBody ? { requestBody: requestBodyObject(route.requestBody) } : {}),
        responses: Object.fromEntries(
            route.responses.map(response => [String(response.status), responseObject(route, response)])
        )
    };
}

function parameterObject(parameter: ManualParameterContract): JsonObject {
    return {
        name: parameter.name,
        in: parameter.in,
        required: parameter.required,
        schema: schemaForOpenApi(parameter.schema),
        ...(parameter.example === undefined
            ? {}
            : { example: parseContractExample(parameter.schema, parameter.example, `parameter ${parameter.name}`) })
    };
}

function requestBodyObject(body: ManualBodyContract): JsonObject {
    const schema = schemaForOpenApi(body.schema);
    const properties = schema["properties"];
    if (!isObject(properties)) throw new Error("manual multipart contract must use an object schema");
    const transformedProperties = { ...properties };
    for (const name of body.binaryProperties) {
        if (!(name in transformedProperties)) throw new Error(`manual multipart binary property "${name}" is absent`);
        transformedProperties[name] = BinarySchema;
    }
    return {
        required: true,
        content: {
            [body.mediaType]: {
                schema: { ...schema, properties: transformedProperties },
                example: parseContractExample(body.schema, body.example, "multipart request")
            }
        }
    };
}

function responseObject(route: ManualRouteContract, response: ManualResponseContract): JsonObject {
    return {
        description: response.description,
        ...(response.headers ? { headers: response.headers } : {}),
        ...(response.content
            ? {
                  content: Object.fromEntries(
                      response.content.map(content => [
                          content.mediaType,
                          {
                              schema: content.zodSchema
                                  ? schemaForOpenApi(content.zodSchema)
                                  : (content.rawSchema ?? {}),
                              ...(content.example === undefined
                                  ? {}
                                  : {
                                        example: content.zodSchema
                                            ? parseContractExample(
                                                  content.zodSchema,
                                                  content.example,
                                                  `${route.operationId} response ${response.status}`
                                              )
                                            : content.example
                                    })
                          }
                      ])
                  )
              }
            : {})
    };
}

function parseContractExample(schema: ZodType, value: unknown, label: string): unknown {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(`invalid manual OpenAPI ${label} example`);
    return parsed.data;
}

function isObject(value: unknown): value is JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
