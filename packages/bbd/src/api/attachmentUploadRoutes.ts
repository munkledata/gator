import path from "node:path";
import type { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { MESSAGE_PART_INDEX_MAX, success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { IdempotencyCacheError, type IdempotencyCache, type IdempotencyLease } from "../messaging/IdempotencyCache";
import { messageDispatchMayHaveOccurred, type MessageSender, type SendResult } from "../messaging/MessageSender";
import { idempotencyFingerprint } from "../messaging/idempotencyFingerprint";
import {
    createMessagingGateway,
    type MessagingGatewayDependencies,
    type MessagingStagedAttachmentAdmission,
    type MessagingStagedRcsDispatchAttempt
} from "../messaging/MessagingGateway";
import { isRcsMediaPreparationTimeout, type RcsSender } from "../rcs/RcsSender";
import {
    RCS_CLIENT_ATTEMPT_GENERATION_MAX,
    RCS_SEND_ATTEMPT_REPLAY_TTL_MS,
    RCS_TEMP_GUID_MAX_BYTES
} from "../rcs/rcsAttemptCorrelation";
import { isRcsChatGuid } from "../rcs/rcsMapping";
import {
    base64EncodedByteLength,
    RCS_MEDIA_MAX_BYTES,
    RcsMediaDispatchError,
    RcsMediaDispatchGate,
    type RcsMediaDispatchReservation
} from "../rcs/rcsMediaDispatchGate";
import { IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES } from "../private-api/IMessageAttachmentUploader";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";
import { safeUploadFilename, UploadFileSizeLimitError, type UploadHttpResponse } from "./multipartUpload";
import { MultipartLimitError, receiveMultipartUpload, UploadAbortedError } from "./receiveMultipartUpload";
import { logSafely, type UploadConcurrencyGate, type UploadStagingReservation } from "./uploadStaging";
import { openStagedUploadFile, readStagedUploadFile, type StagedUploadFile } from "./uploadStagingFs";

/** Keep the streamed attachment text contract aligned with the mobile client's byte budget. */
export const ATTACHMENT_TEXT_MAX_UTF8_BYTES = 65_536;
/** Reply identifiers are opaque, but still need a finite multipart-field allocation. */
export const ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES = 1_024;
/** One extra byte lets the route distinguish an exact-limit value from an oversized one. */
const MULTIPART_FIELD_MAX_BYTES = ATTACHMENT_TEXT_MAX_UTF8_BYTES + 1;

class AttachmentRoutingFieldError extends Error {
    constructor(
        readonly type:
            | "chat_guid_required_before_file"
            | "duplicate_chat_guid"
            | "duplicate_attachment_field"
            | "invalid_client_attempt_generation"
            | "invalid_attachment_text"
            | "attachment_text_too_large"
            | "invalid_selected_message_guid"
            | "invalid_part_index"
            | "part_index_requires_selected_message_guid"
            | "rcs_reply_unsupported"
            | "imessage_attachment_caption_unavailable"
            | "attachment_text_subject_conflict"
            | "imessage_attachment_fields_unsupported"
            | "imessage_attachment_type_unsupported"
            | "imessage_voice_mode_invalid"
            | "imessage_voice_type_unsupported"
            | "imessage_retry_key_required"
            | "multipart_field_too_large",
        message: string
    ) {
        super(message);
        this.name = "AttachmentRoutingFieldError";
    }
}

const UNIQUE_ATTACHMENT_FIELDS = new Set([
    "name",
    "subject",
    "text",
    "selectedMessageGuid",
    "partIndex",
    "tempGuid",
    "clientAttemptGeneration",
    "uploadKind"
]);

function isWellFormedBoundedUtf8(value: string, maxBytes: number): boolean {
    return Buffer.byteLength(value, "utf8") <= maxBytes && Buffer.from(value, "utf8").toString("utf8") === value;
}

function parseAttachmentText(value: string | undefined, fieldName = "text"): string | undefined {
    if (value === undefined) return undefined;
    if (value.length === 0) {
        throw new AttachmentRoutingFieldError(
            "invalid_attachment_text",
            `${fieldName} must be non-empty when provided`
        );
    }
    if (isWellFormedBoundedUtf8(value, ATTACHMENT_TEXT_MAX_UTF8_BYTES)) return value;
    throw new AttachmentRoutingFieldError(
        "attachment_text_too_large",
        `${fieldName} must be well-formed UTF-8 up to ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} bytes`
    );
}

function parseSelectedMessageGuid(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    if (value.length === 0) {
        throw new AttachmentRoutingFieldError(
            "invalid_selected_message_guid",
            "selectedMessageGuid must be non-empty when provided"
        );
    }
    if (isWellFormedBoundedUtf8(value, ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES)) return value;
    throw new AttachmentRoutingFieldError(
        "invalid_selected_message_guid",
        `selectedMessageGuid must be well-formed UTF-8 up to ${ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES} bytes`
    );
}

function parseAttachmentPartIndex(
    value: string | undefined,
    selectedMessageGuid: string | undefined
): number | undefined {
    if (!selectedMessageGuid) {
        if (value !== undefined) {
            throw new AttachmentRoutingFieldError(
                "part_index_requires_selected_message_guid",
                "partIndex requires a non-empty selectedMessageGuid"
            );
        }
        return undefined;
    }
    if (value === undefined) return 0;
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "invalid_part_index",
            `partIndex must be a canonical integer from 0 to ${MESSAGE_PART_INDEX_MAX}`
        );
    if (!/^(0|[1-9][0-9]*)$/.test(value)) throw invalid();
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed > MESSAGE_PART_INDEX_MAX) throw invalid();
    return parsed;
}

function parseClientAttemptGeneration(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "invalid_client_attempt_generation",
            `clientAttemptGeneration must be an integer from 1 to ${RCS_CLIENT_ATTEMPT_GENERATION_MAX}`
        );
    if (!/^[1-9][0-9]{0,9}$/.test(value)) throw invalid();
    const parsed = Number(value);
    if (parsed > RCS_CLIENT_ATTEMPT_GENERATION_MAX) throw invalid();
    return parsed;
}

function parseTempGuid(value: string | undefined): string | undefined {
    if (!value) return undefined;
    if (
        Buffer.byteLength(value, "utf8") <= RCS_TEMP_GUID_MAX_BYTES &&
        Buffer.from(value, "utf8").toString("utf8") === value
    ) {
        return value;
    }
    throw new IdempotencyCacheError(
        "idempotency_key_invalid",
        `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
    );
}

/** Only the explicitly enabled, narrowly validated formats reach the attachment helper. */
async function assertNarrowIMessageAttachment(
    filePath: string,
    name: string,
    fileName: string,
    mimeType: string,
    allowPdf: boolean
): Promise<void> {
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "imessage_attachment_type_unsupported",
            allowPdf
                ? "iMessage attachment upload accepts one JPEG, PNG, or PDF file only"
                : "iMessage attachment upload accepts one JPEG or PNG image only"
        );
    // The helper receives only the staged path; a different display name would be ignored.
    if (name !== fileName) throw invalid();
    const extension = path.extname(name).toLowerCase();
    if (path.extname(fileName).toLowerCase() !== extension) throw invalid();
    const jpeg = (extension === ".jpg" || extension === ".jpeg") && mimeType === "image/jpeg";
    const png = extension === ".png" && mimeType === "image/png";
    const pdf = allowPdf && extension === ".pdf" && mimeType === "application/pdf";
    if (!jpeg && !png && !pdf) throw invalid();
    const handle = await openStagedUploadFile(filePath);
    try {
        const signature = Buffer.alloc(8);
        const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
        const valid = jpeg
            ? bytesRead >= 3 && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
            : png
              ? bytesRead >= 8 && signature.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
              : bytesRead >= 8 && /^%PDF-[0-9]\.[0-9]$/.test(signature.toString("ascii"));
        if (!valid) throw invalid();
    } finally {
        await handle.close();
    }
}

/** M4A container check, in addition to the route's exact MIME/name checks. */
async function assertNarrowIMessageVoice(
    filePath: string,
    name: string,
    fileName: string,
    mimeType: string
): Promise<void> {
    const invalid = () =>
        new AttachmentRoutingFieldError(
            "imessage_voice_type_unsupported",
            "iMessage voice upload accepts one .m4a audio/mp4 file only"
        );
    if (name !== fileName || path.extname(name).toLowerCase() !== ".m4a" || mimeType !== "audio/mp4") {
        throw invalid();
    }
    const handle = await openStagedUploadFile(filePath);
    try {
        const signature = Buffer.alloc(12);
        const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
        if (bytesRead < 12 || signature.readUInt32BE(0) < 12 || signature.toString("ascii", 4, 8) !== "ftyp")
            throw invalid();
    } finally {
        await handle.close();
    }
}

const RCS_UNAVAILABLE_UPLOAD_MESSAGE = "The RCS bridge is temporarily unavailable. Try again in a moment.";

function rcsUnavailableUploadResponse(): UploadHttpResponse {
    return {
        statusCode: 503,
        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "rcs_unavailable",
            retryable: true,
            message: RCS_UNAVAILABLE_UPLOAD_MESSAGE
        })
    };
}

function rcsBridgeUnavailableUploadResponse(): UploadHttpResponse {
    return {
        statusCode: 503,
        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "bridge_unavailable",
            retryable: true,
            message: "the RCS bridge is restarting — retry shortly"
        })
    };
}

function rcsMediaPreparationTimeoutUploadResponse(): UploadHttpResponse {
    return {
        statusCode: 503,
        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "media_preparation_timeout",
            retryable: true,
            message: "RCS media preparation timed out before dispatch; delivery was not attempted"
        })
    };
}

function rcsMediaDispatchClientError(error: unknown): UploadHttpResponse | undefined {
    if (!(error instanceof RcsMediaDispatchError)) return undefined;
    const permanent = error.type === "rcs_dispatch_too_large";
    const statusCode = permanent ? 413 : 503;
    return {
        statusCode,
        body: failure(statusCode, permanent ? ResponseMessage.PAYLOAD_TOO_LARGE : ResponseMessage.SERVICE_UNAVAILABLE, {
            type: error.type,
            retryable: !permanent,
            message: error.message
        })
    };
}

export interface AttachmentUploadDeps {
    sender: MessageSender;
    /** Authoritative chat.db admission; only a one-to-one row with service_name=iMessage qualifies. */
    isExistingOneToOneIMessageChat?: (chatGuid: string) => boolean;
    /** Explicitly opt in only after the installed, pinned helper is verified to support PDF. */
    allowNarrowIMessagePdf?: () => boolean;
    /** Separate live gate for a plain caption in the same narrow iMessage attachment send. */
    allowNarrowIMessageCaption?: () => boolean;
    rcsSender: RcsSender | null;
    /** Availability probe only; RCS target identity is always classified from the chat guid first. */
    rcsActive: () => boolean;
    /**
     * Live "is the sidecar child process up" probe (`RcsSidecarService.isRunning`). Checked
     * before dialing the sidecar so an upload during a supervisor-restart window fails FAST
     * with a 503 (retryable) instead of an ECONNREFUSED 500. Optional (tests / dev wiring).
     */
    rcsReady?: () => boolean;
    /** Exact provider epoch accepted by the process-local RCS identity gate. */
    rcsProviderEpoch?: () => string | undefined;
    /** Override of {@link RCS_MEDIA_MAX_BYTES} for tests; production leaves it unset. */
    rcsMediaMaxBytes?: number;
    /**
     * Report a FAILED async RCS media send back to the app as `message-send-error`, keyed by the
     * given `tempGuid`. Called by the immediate-ack path below when the backgrounded send rejects,
     * so a genuine failure still reaches the bubble even though we already replied 200. Optional so
     * tests / non-RCS setups can omit it (then the tempGuid-present branch stays synchronous).
     */
    onRcsSendError?: (
        tempGuid: string,
        chatGuid: string,
        errorCode: number,
        retryable?: boolean,
        attemptGuid?: string,
        clientAttemptGeneration?: number
    ) => void;
    /**
     * Short Google-shaped tmpIDs for RCS uploads, with a record of what each carries
     * (RcsCacheStore.mintOutboundTmpId).
     */
    mintRcsShortTmpId?: MessagingGatewayDependencies["mintRcsShortTmpId"];
    /** Opens an upload's record when the file is handed to gator-rcs (RcsCacheStore.openOutboundSendRecord). */
    openRcsSendRecord?: MessagingGatewayDependencies["openRcsSendRecord"];
    /** Closes an upload's record when its send fails (RcsCacheStore.closeOutboundSendRecord). */
    closeRcsSendRecord?: MessagingGatewayDependencies["closeRcsSendRecord"];
    /**
     * Dedup cache keyed by the client `tempGuid` (share the action ops' instance). The app's
     * outgoing-queue retries an upload under the SAME tempGuid — if the first attempt actually
     * dispatched but its ack was lost (proxy 502 mid-response), the retry must replay the ack,
     * not upload the picture to the recipient a second time.
     */
    idempotency?: IdempotencyCache<unknown>;
    auth: AuthConfig;
    logger: Logger;
    /**
     * The one gate composeAttachmentWrites shares with the stager, the sweeper and the other upload route.
     * Required: a separate instance would count separately.
     */
    uploadGate: UploadConcurrencyGate;
    /** Shared across every listener; owns background RCS payload capacity until each relay settles. */
    rcsMediaDispatchGate?: RcsMediaDispatchGate;
    /** Wall-clock budget for receiving + staging the multipart body. Defaults to 30 minutes. */
    uploadTimeoutMs?: number;
    /** Injectable writer seam for deterministic ENOSPC cleanup tests. */
    stageFile?: (
        source: Readable,
        filePath: string,
        reservation: UploadStagingReservation,
        signal: AbortSignal,
        maxFileBytes?: number,
        parserFailure?: Promise<never>
    ) => Promise<StagedUploadFile | void>;
    /** Injectable reader seam; production uses the no-follow, abort-aware staged-file reader. */
    readStagedUploadFile?: typeof readStagedUploadFile;
    /**
     * Exact Messages-container staging directory for the narrowly admitted attachment helper.
     * Falls back to the OS temp dir when unset (non-macOS / no container).
     */
    imessageStagingDir?: string;
}

/**
 * Streamed attachment upload — the multipart counterpart to the base64 JSON `send-attachment`
 * operation. RCS media is base64-relayed to the sidecar under a separate aggregate dispatch budget.
 * The independently gated iMessage branch admits one small JPEG/PNG or PDF to an existing one-to-one
 * chat, with PDF requiring its own live helper capability. Generic helper mutations
 * remain disabled. Auth uses the JSON operations' password and lockout policy.
 */
export function mountAttachmentUploadRoute(app: FastifyInstance, deps: AttachmentUploadDeps): void {
    const uploadGate = deps.uploadGate;
    const rcsMediaDispatchGate = deps.rcsMediaDispatchGate ?? new RcsMediaDispatchGate();
    const readRcsStagedUploadFile = deps.readStagedUploadFile ?? readStagedUploadFile;
    const messagingGateway = createMessagingGateway({
        imessageTransport: () => deps.sender,
        rcsTransport: () => deps.rcsSender ?? undefined,
        rcsEnabled: () => deps.rcsActive(),
        rcsReady: () => (deps.rcsReady ? deps.rcsReady() : true),
        rcsProviderEpoch: () => deps.rcsProviderEpoch?.(),
        mediaDispatchGate: rcsMediaDispatchGate,
        mintRcsShortTmpId: deps.mintRcsShortTmpId,
        openRcsSendRecord: deps.openRcsSendRecord,
        closeRcsSendRecord: deps.closeRcsSendRecord,
        onRcsSendError: deps.onRcsSendError
    });
    const configuredRcsMediaMaxBytes = deps.rcsMediaMaxBytes ?? RCS_MEDIA_MAX_BYTES;
    const rcsMediaMaxBytes =
        Number.isSafeInteger(configuredRcsMediaMaxBytes) && configuredRcsMediaMaxBytes > 0
            ? configuredRcsMediaMaxBytes
            : RCS_MEDIA_MAX_BYTES;
    const assertNarrowIMessageCaption = (text: string | undefined): void => {
        if (text === undefined) return;
        if (text.trim().length === 0) {
            throw new AttachmentRoutingFieldError(
                "invalid_attachment_text",
                "iMessage attachment caption must not be blank"
            );
        }
        if (deps.allowNarrowIMessageCaption?.() !== true) {
            throw new AttachmentRoutingFieldError(
                "imessage_attachment_caption_unavailable",
                "iMessage attachment captions are unavailable"
            );
        }
    };
    const admitStagedUpload = (
        chatGuid: string,
        voiceUpload = false
    ):
        | { admission: Extract<MessagingStagedAttachmentAdmission, { kind: "ready" }> }
        | { response: UploadHttpResponse } => {
        if (!isRcsChatGuid(chatGuid)) {
            const unavailable = (): UploadHttpResponse => ({
                statusCode: 503,
                body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                    type: voiceUpload ? "imessage_voice_unavailable" : "imessage_attachment_unavailable",
                    retryable: true,
                    message: voiceUpload
                        ? "iMessage voice upload is unavailable"
                        : "iMessage attachment upload is unavailable"
                })
            });
            if (
                !(voiceUpload ? deps.sender.canSendNarrowVoice() : deps.sender.canSendNarrowAttachment()) ||
                !deps.idempotency ||
                !deps.isExistingOneToOneIMessageChat
            ) {
                return { response: unavailable() };
            }
            if (
                !/^(?:iMessage|any);-;.+$/s.test(chatGuid) ||
                chatGuid.includes("\0") ||
                chatGuid.includes("\r") ||
                chatGuid.includes("\n") ||
                Buffer.byteLength(chatGuid, "utf8") > 1024 ||
                Buffer.from(chatGuid, "utf8").toString("utf8") !== chatGuid
            ) {
                return {
                    response: {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, {
                            type: "invalid_imessage_chat_guid",
                            retryable: false,
                            message: "attachment target must be an existing one-to-one iMessage chat"
                        })
                    }
                };
            }
            try {
                if (!deps.isExistingOneToOneIMessageChat(chatGuid)) {
                    return {
                        response: {
                            statusCode: 404,
                            body: failure(404, ResponseMessage.NOT_FOUND, {
                                type: "imessage_chat_not_found",
                                retryable: false,
                                message: "one-to-one iMessage chat is unavailable"
                            })
                        }
                    };
                }
            } catch {
                return { response: unavailable() };
            }
            return {
                admission: {
                    kind: "ready",
                    transport: "imessage",
                    async dispatch(input, owner, onOutcomeUnknown) {
                        try {
                            owner?.retainSuccessFor(RCS_SEND_ATTEMPT_REPLAY_TTL_MS);
                            return voiceUpload
                                ? await deps.sender.sendNarrowVoiceFile({ chatGuid, filePath: input.filePath })
                                : await deps.sender.sendNarrowAttachmentFile({
                                      chatGuid,
                                      filePath: input.filePath,
                                      message: input.message
                                  });
                        } catch (error) {
                            if (messageDispatchMayHaveOccurred(error)) {
                                onOutcomeUnknown?.();
                                owner?.retainRejection();
                            }
                            throw error;
                        }
                    }
                }
            };
        }
        if (voiceUpload) {
            return {
                response: {
                    statusCode: 400,
                    body: failure(400, ResponseMessage.BAD_REQUEST, {
                        type: "imessage_voice_mode_invalid",
                        retryable: false,
                        message: "voice upload requires an existing one-to-one iMessage chat"
                    })
                }
            };
        }
        const admission = messagingGateway.admitStagedAttachmentSend(chatGuid);
        if (admission.kind === "ready") return { admission };
        return {
            response:
                admission.reason === "rcs-bridge-unavailable"
                    ? rcsBridgeUnavailableUploadResponse()
                    : rcsUnavailableUploadResponse()
        };
    };

    app.post("/api/v1/message/attachment/upload", async (request, reply) => {
        // Reuses the pre-body onRequest decision in production; standalone tests evaluate once here.
        const requestAuth = await authenticateFastifyRequest(request, deps.auth);
        if (rejectFastifyAuth(reply, requestAuth)) return reply;

        let routedAdmission: Extract<MessagingStagedAttachmentAdmission, { kind: "ready" }> | undefined;
        let sendViaRcs = false;
        let voiceUpload = false;
        // The RCS attempt this request started; its preparation promise is the staged file's read barrier.
        let rcsAttempt: MessagingStagedRcsDispatchAttempt | undefined;

        // Media capacity this request waited for; handed to the sender, or given back after dispatch.
        const waitForRcsDispatchTurn = async (encodedBytes: number): Promise<RcsMediaDispatchReservation> => {
            // Body listeners are gone by now, so watch for the client hanging up while it waits
            // ("Cancel Sending" closes the connection): a file nobody waits for is not sent later.
            const hangUp = new AbortController();
            const onHangUp = (): void => {
                if (!reply.raw.writableEnded) hangUp.abort(new UploadAbortedError("attachment"));
            };
            reply.raw.once("close", onHangUp);
            if (request.raw.socket?.destroyed === true) onHangUp();
            try {
                return await rcsMediaDispatchGate.reserve(encodedBytes, hangUp.signal);
            } catch (error) {
                // The client gets the same busy 503 for each limit; say which one turned it away.
                if (error instanceof RcsMediaDispatchError && error.refusal !== undefined) {
                    const refusal = error.refusal;
                    logSafely(() => deps.logger.warn(`attachment rcs upload refused; cause=${refusal}`));
                }
                throw error;
            } finally {
                reply.raw.off("close", onHangUp);
            }
        };

        return await receiveMultipartUpload({
            request,
            reply,
            subject: "attachment",
            prefix: "gator-upload-",
            stagingDirectory: deps.imessageStagingDir,
            uploadGate,
            uploadTimeoutMs: deps.uploadTimeoutMs,
            logger: deps.logger,
            // The client appends its text fields BEFORE the file, so every field is known by the time
            // the file arrives and is streamed to disk.
            limits: { files: 1, fields: 20, fieldSize: MULTIPART_FIELD_MAX_BYTES },
            stageFile: deps.stageFile,
            onField(part, upload) {
                if (upload.fieldParts > 20) throw new MultipartLimitError("fields");
                if (part.valueTruncated) {
                    const textField = part.fieldname === "text";
                    throw new AttachmentRoutingFieldError(
                        textField ? "attachment_text_too_large" : "multipart_field_too_large",
                        textField
                            ? `text must be no larger than ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} UTF-8 bytes`
                            : "multipart field exceeds the maximum size"
                    );
                }
                if (part.fieldname === "chatGuid" && upload.fields.chatGuid !== undefined) {
                    throw new AttachmentRoutingFieldError("duplicate_chat_guid", "chatGuid may only be provided once");
                }
                if (UNIQUE_ATTACHMENT_FIELDS.has(part.fieldname) && upload.fields[part.fieldname] !== undefined) {
                    throw new AttachmentRoutingFieldError(
                        "duplicate_attachment_field",
                        `${part.fieldname} may only be provided once`
                    );
                }
            },
            admit(part, upload) {
                if (upload.fileParts > 1) throw new MultipartLimitError("files");
                const chatGuid = upload.fields.chatGuid;
                if (!chatGuid) {
                    throw new AttachmentRoutingFieldError(
                        "chat_guid_required_before_file",
                        "chatGuid must be provided before the attachment file"
                    );
                }
                if (upload.fields.uploadKind !== undefined && upload.fields.uploadKind !== "imessage_voice") {
                    throw new AttachmentRoutingFieldError(
                        "imessage_voice_mode_invalid",
                        "uploadKind must be imessage_voice when provided"
                    );
                }
                voiceUpload = upload.fields.uploadKind === "imessage_voice";
                // Bind the transport before staging. An RCS guid may never inherit the legacy iMessage
                // size limit or container path when its bridge is unavailable.
                const preflight = admitStagedUpload(chatGuid, voiceUpload);
                if ("response" in preflight) return preflight;
                routedAdmission = preflight.admission;
                sendViaRcs = routedAdmission.transport === "rcs";
                return {
                    fileName: safeUploadFilename(part.filename || upload.fields.name, "attachment"),
                    maxBytes: sendViaRcs ? rcsMediaMaxBytes : IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES
                };
            },
            dispatch: async upload => {
                const { fields } = upload;
                const [staged] = upload.files;
                if (staged?.truncated) {
                    return {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, {
                            message: "attachment exceeds the maximum size"
                        })
                    };
                }
                if (!staged) {
                    return {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, { message: "no file part in upload" })
                    };
                }
                const chatGuid = fields.chatGuid;
                if (!chatGuid) {
                    return {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, { message: "missing chatGuid" })
                    };
                }
                if (sendViaRcs && fields.uploadKind !== undefined) {
                    throw new AttachmentRoutingFieldError(
                        "imessage_voice_mode_invalid",
                        "uploadKind is only supported for iMessage voice uploads"
                    );
                }
                if (!sendViaRcs) {
                    const allowed = new Set(
                        voiceUpload
                            ? ["chatGuid", "tempGuid", "name", "uploadKind"]
                            : ["chatGuid", "tempGuid", "name", "text"]
                    );
                    if (Object.keys(fields).some(field => !allowed.has(field))) {
                        throw new AttachmentRoutingFieldError(
                            "imessage_attachment_fields_unsupported",
                            voiceUpload
                                ? "iMessage voice upload accepts only chatGuid, tempGuid, uploadKind, and name"
                                : "iMessage attachment upload accepts only chatGuid, tempGuid, name, and text"
                        );
                    }
                    if (voiceUpload && fields.uploadKind !== "imessage_voice") {
                        throw new AttachmentRoutingFieldError(
                            "imessage_voice_mode_invalid",
                            "uploadKind must precede the voice file"
                        );
                    }
                    if (!fields.tempGuid?.trim()) {
                        throw new AttachmentRoutingFieldError(
                            "imessage_retry_key_required",
                            "iMessage attachment upload requires a stable tempGuid"
                        );
                    }
                }
                const tempGuid = parseTempGuid(fields.tempGuid);
                const clientAttemptGeneration = parseClientAttemptGeneration(fields.clientAttemptGeneration);
                if (clientAttemptGeneration !== undefined && !tempGuid) {
                    throw new AttachmentRoutingFieldError(
                        "invalid_client_attempt_generation",
                        "clientAttemptGeneration requires a non-empty tempGuid"
                    );
                }
                // `subject` is the legacy spelling the RCS branch has historically forwarded as
                // media text. Give it the exact same semantic byte bound as the additive `text`
                // field so an alias cannot bypass the transport contract.
                const subject = fields.subject ? parseAttachmentText(fields.subject, "subject") : undefined;
                const text = parseAttachmentText(fields.text);
                const selectedMessageGuid = parseSelectedMessageGuid(fields.selectedMessageGuid);
                const partIndex = parseAttachmentPartIndex(fields.partIndex, selectedMessageGuid);
                if (text !== undefined && subject !== undefined) {
                    throw new AttachmentRoutingFieldError(
                        "attachment_text_subject_conflict",
                        "text and the legacy subject field cannot both be non-empty"
                    );
                }
                if (sendViaRcs && selectedMessageGuid !== undefined) {
                    throw new AttachmentRoutingFieldError(
                        "rcs_reply_unsupported",
                        "the RCS attachment transport does not support reply metadata"
                    );
                }
                if (!sendViaRcs && !voiceUpload) assertNarrowIMessageCaption(text);
                const { fileName, mimeType, filePath: uploadedPath, file: stagedFile } = staged;
                const name = safeUploadFilename(fields.name, fileName);

                // A helper may disconnect or the chat may disappear during a slow body upload.
                // Recheck the narrow admission immediately before any irreversible dispatch.
                if (!sendViaRcs) {
                    const preflight = admitStagedUpload(chatGuid, voiceUpload);
                    if ("response" in preflight) return preflight.response;
                    if (preflight.admission.transport !== "imessage") {
                        throw new Error("iMessage upload routing invariant failed");
                    }
                    routedAdmission = preflight.admission;
                }

                // Dedup a retried upload by tempGuid: a retry whose FIRST attempt dispatched but lost
                // its ack replays that ack (no duplicate picture); a replay skips dispatch entirely, so
                // this request's freshly-staged temp file is simply removed by the receiver's cleanup.
                const fingerprint = idempotencyFingerprint("send-attachment-upload", {
                    chatGuid,
                    ...(voiceUpload ? { voiceUpload: true } : {}),
                    name,
                    subject,
                    text,
                    selectedMessageGuid,
                    partIndex,
                    sendViaRcs,
                    mimeType,
                    size: stagedFile.size,
                    sha256: stagedFile.sha256
                });

                let rcsMediaBytes = 0;
                let rcsDispatchReservation: RcsMediaDispatchReservation | undefined;
                try {
                    // Pre-flights for an RCS-routed upload (an RCS;-; guid can never fall through to
                    // iMessage). Repeat after staging so a live disable/restart during body receipt also
                    // fails specifically rather than dialing a stale bridge or changing transports.
                    if (sendViaRcs) {
                        const preflight = admitStagedUpload(chatGuid);
                        if ("response" in preflight) return preflight.response;
                        if (preflight.admission.transport !== "rcs") {
                            throw new Error("RCS upload routing invariant failed");
                        }
                        routedAdmission = preflight.admission;
                        // Over Google's media limit → permanent 413 BEFORE the whole-file base64 read
                        // (memory guard + an honest "don't retry this file" signal).
                        rcsMediaBytes = stagedFile.size;
                        if (rcsMediaBytes > rcsMediaMaxBytes) {
                            return {
                                statusCode: 413,
                                body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                                    type: "media_too_large",
                                    retryable: false,
                                    message: `RCS media exceeds the configured ${rcsMediaMaxBytes}-byte limit`
                                })
                            };
                        }
                        // The one media slot may still be relaying an earlier file to Google. A new
                        // upload waits for it in arrival order, as long as the gate allows, instead of
                        // being refused at once. Waiting before the idempotency reservation means a
                        // refusal, a hang-up or a crash while waiting leaves no record behind. A key that
                        // already has a recorded attempt never waits: its replay, join or retained
                        // unknown outcome is answered from that record exactly as before.
                        const recordedAttempt =
                            tempGuid !== undefined &&
                            deps.idempotency?.hasRecordedAttempt(tempGuid, fingerprint) === true;
                        if (!recordedAttempt) {
                            // A queued RCS file must never hold up iMessage uploads.
                            await upload.releaseSlot();
                            rcsDispatchReservation = await waitForRcsDispatchTurn(
                                base64EncodedByteLength(rcsMediaBytes)
                            );
                            // The wait can outlast a disable, an unpair or a sidecar restart: admit again.
                            const readmitted = admitStagedUpload(chatGuid);
                            if ("response" in readmitted) return readmitted.response;
                            if (readmitted.admission.transport !== "rcs") {
                                throw new Error("RCS upload routing invariant failed");
                            }
                            routedAdmission = readmitted.admission;
                        }
                    }

                    const dispatchOnce = async (idempotencyLease?: IdempotencyLease): Promise<SendResult> => {
                        const admission = routedAdmission;
                        if (!admission) throw new Error("attachment upload routing invariant failed");

                        // The route owns the staged file, while the admitted RCS capability owns the
                        // encoded-memory reservation and physical transport. Before invoking this
                        // loader, the gateway takes over the media reservation this request waited
                        // for, or acquires its own capacity when there is none.
                        if (admission.transport === "rcs") {
                            const attempt = admission.dispatch(
                                {
                                    name,
                                    mimeType,
                                    text: text ?? subject,
                                    tempGuid,
                                    clientAttemptGeneration,
                                    encodedBytes: base64EncodedByteLength(rcsMediaBytes),
                                    dispatchReservation: rcsDispatchReservation,
                                    loadDataBase64: async signal =>
                                        (
                                            await readRcsStagedUploadFile(uploadedPath, rcsMediaMaxBytes, signal)
                                        ).toString("base64"),
                                    onBackgroundSendError: (error, retryable) =>
                                        logSafely(() =>
                                            deps.logger.warn(
                                                `attachment rcs background send failed; retryable=${retryable}; ${formatSafeErrorMetadata(error)}`
                                            )
                                        ),
                                    onBackgroundCompletionError: error =>
                                        logSafely(() =>
                                            deps.logger.error(
                                                `attachment rcs background completion failed; ${formatSafeErrorMetadata(error)}`
                                            )
                                        )
                                },
                                idempotencyLease
                            );
                            // Capture this synchronously before awaiting the forceable logical outcome:
                            // the folder must outlive a cancellation-insensitive staged-file read.
                            rcsAttempt = attempt;
                            upload.cleanupAfter(attempt.preparation);
                            return attempt.outcome;
                        }

                        // The narrow iMessage branch passes the staged on-disk path without a base64 copy.
                        if (voiceUpload) {
                            await assertNarrowIMessageVoice(uploadedPath, name, fileName, mimeType);
                        } else {
                            await assertNarrowIMessageAttachment(
                                uploadedPath,
                                name,
                                fileName,
                                mimeType,
                                deps.allowNarrowIMessagePdf?.() === true
                            );
                        }
                        // Capability loss during a slow upload must fail before the one-way helper call.
                        if (!voiceUpload) assertNarrowIMessageCaption(text);
                        // The retention clock starts at the handoff, so a helper call interrupted by a
                        // crash keeps its full sweep window. A proven pre-dispatch failure is reclaimed.
                        await upload.touch();
                        const result = await admission.dispatch(
                            {
                                filePath: uploadedPath,
                                name,
                                message: text,
                                subject,
                                selectedMessageGuid,
                                partIndex,
                                tempGuid
                            },
                            idempotencyLease,
                            () => {
                                // An outcome-unknown dispatch may have consumed the path. Preserve
                                // both its staging lifetime and same-key failure tombstone.
                                upload.keep();
                            }
                        );
                        upload.keep();
                        // Directory mtime is otherwise anchored to file creation. A helper success gets
                        // its full historical retention window rather than borrowing upload time.
                        await upload
                            .touch()
                            .catch(() =>
                                logSafely(() => deps.logger.warn("could not refresh attachment staging handoff time"))
                            );
                        return result;
                    };

                    const result =
                        tempGuid && deps.idempotency
                            ? await deps.idempotency.run(tempGuid, fingerprint, dispatchOnce)
                            : await dispatchOnce();
                    return { statusCode: 200, body: success(result) };
                } finally {
                    // A no-op once the sender took it over; otherwise the next waiting upload gets its turn.
                    rcsDispatchReservation?.release();
                }
            },
            clientError: async (reason, upload) => {
                const disposition = rcsAttempt ? await rcsAttempt.preparationDisposition : "ordinary";
                if (rcsAttempt && disposition !== "ordinary") {
                    // Logical RCS authority settled before the raw read finished: answer now, and let
                    // the reader's completion remove the folder.
                    upload.detachCleanup(rcsAttempt.preparation);
                }
                if (disposition === "media_preparation_timeout" && isRcsMediaPreparationTimeout(reason)) {
                    return rcsMediaPreparationTimeoutUploadResponse();
                }
                if (reason instanceof AttachmentRoutingFieldError) {
                    return {
                        statusCode: 400,
                        closeConnection: true,
                        body: failure(400, ResponseMessage.BAD_REQUEST, {
                            type: reason.type,
                            retryable: false,
                            message: reason.message
                        })
                    };
                }
                if (reason instanceof UploadFileSizeLimitError) {
                    return {
                        statusCode: 413,
                        closeConnection: true,
                        body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                            type: sendViaRcs ? "media_too_large" : "imessage_attachment_too_large",
                            retryable: false,
                            message: sendViaRcs
                                ? `RCS media exceeds the configured ${reason.maxBytes}-byte limit`
                                : `iMessage attachment exceeds the configured ${reason.maxBytes}-byte limit`
                        })
                    };
                }
                return rcsMediaDispatchClientError(reason);
            }
        });
    });
}
