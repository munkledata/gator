import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { MESSAGE_PART_INDEX_MAX, success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCache,
    type IdempotencyLease
} from "../messaging/IdempotencyCache";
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
import { createInternalErrorEnvelope, type AuthConfig } from "./execute";
import {
    abortReason,
    declaredUploadLength,
    multipartClientError,
    nextWithAbort,
    safeUploadFilename,
    trackMultipartClosingBoundary,
    UploadFilenameError,
    UploadFileSizeLimitError,
    type UploadHttpResponse
} from "./multipartUpload";
import {
    DEFAULT_UPLOAD_TIMEOUT_MS,
    logSafely,
    stageUploadFile,
    stagingSweepAgeMsForUploadTimeout,
    stagingUploadClientError,
    type UploadConcurrencyGate,
    type UploadStagingReservation
} from "./uploadStaging";
import {
    assertSecureStagingDirectory,
    createSecureStagingDirectory,
    fingerprintOf,
    identifyStagedUploadFile,
    inspectSecureStagingDirectory,
    isErrno,
    openVerifiedRegularFile,
    prepareSecureStagingRoot,
    readStagedUploadFile,
    removeSecureStagingDirectory,
    sameFingerprint,
    sweepOldStagingDirs,
    touchSecureStagingDirectory,
    type SecureStagingDirectory,
    type SecureStagingRoot,
    type StagedUploadFile
} from "./uploadStagingFs";

/** Keep the streamed attachment text contract aligned with the mobile client's byte budget. */
export const ATTACHMENT_TEXT_MAX_UTF8_BYTES = 65_536;
/** Reply identifiers are opaque, but still need a finite multipart-field allocation. */
export const ATTACHMENT_REPLY_GUID_MAX_UTF8_BYTES = 1_024;
/** One extra byte lets the route distinguish an exact-limit value from an oversized one. */
const MULTIPART_FIELD_MAX_BYTES = ATTACHMENT_TEXT_MAX_UTF8_BYTES + 1;

/** Fixed wire values: a thrown subclass may replace its own public-looking fields at runtime. */
const IDEMPOTENCY_OUTCOME_UNKNOWN_TYPE = "idempotency_outcome_unknown";
const IDEMPOTENCY_OUTCOME_UNKNOWN_MESSAGE =
    "the original send outcome is unknown; the same idempotency key was not dispatched again";

class UploadTimeoutError extends Error {
    constructor(timeoutMs: number) {
        super(`attachment upload timed out after ${timeoutMs}ms`);
        this.name = "UploadTimeoutError";
    }
}

class UploadAbortedError extends Error {
    constructor() {
        super("attachment upload was aborted by the client");
        this.name = "UploadAbortedError";
    }
}

class MultipartLimitError extends Error {
    readonly code = "BBD_MULTIPART_LIMIT";

    constructor(kind: "files" | "fields") {
        super(`multipart upload exceeds the ${kind} limit`);
        this.name = "MultipartLimitError";
    }
}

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
    expected: StagedUploadFile,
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
    const opened = await openVerifiedRegularFile(filePath, expected);
    try {
        const signature = Buffer.alloc(8);
        const { bytesRead } = await opened.handle.read(signature, 0, signature.length, 0);
        const valid = jpeg
            ? bytesRead >= 3 && signature[0] === 0xff && signature[1] === 0xd8 && signature[2] === 0xff
            : png
              ? bytesRead >= 8 && signature.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
              : bytesRead >= 8 && /^%PDF-[0-9]\.[0-9]$/.test(signature.toString("ascii"));
        if (!valid) throw invalid();
        if (!sameFingerprint(fingerprintOf(await opened.handle.stat({ bigint: true })), opened.file)) {
            throw new Error("upload staging file changed while checking its signature");
        }
    } finally {
        await opened.handle.close();
    }
}

/** M4A container check, in addition to the route's exact MIME/name and staged-file identity checks. */
async function assertNarrowIMessageVoice(
    filePath: string,
    expected: StagedUploadFile,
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
    const opened = await openVerifiedRegularFile(filePath, expected);
    try {
        const signature = Buffer.alloc(12);
        const { bytesRead } = await opened.handle.read(signature, 0, signature.length, 0);
        if (bytesRead < 12 || signature.readUInt32BE(0) < 12 || signature.toString("ascii", 4, 8) !== "ftyp")
            throw invalid();
        if (!sameFingerprint(fingerprintOf(await opened.handle.stat({ bigint: true })), opened.file)) {
            throw new Error("upload staging file changed while checking its signature");
        }
    } finally {
        await opened.handle.close();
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

function transferRcsPreparationCleanup(
    preparation: Promise<void>,
    root: SecureStagingRoot,
    stagingDirectory: SecureStagingDirectory,
    reservation: UploadStagingReservation,
    uploadGate: UploadConcurrencyGate,
    logger: Logger
): void {
    const cleanup = async (): Promise<void> => {
        try {
            await removeSecureStagingDirectory(root, stagingDirectory);
        } catch (error) {
            try {
                await inspectSecureStagingDirectory(root, stagingDirectory.path, stagingDirectory.identity);
            } catch (checkError) {
                if (isErrno(checkError, "ENOENT")) {
                    await reservation.release();
                    return;
                }
                logSafely(() =>
                    logger.warn(
                        `attachment RCS preparation cleanup identity check failed; ${formatSafeErrorMetadata(checkError)}`
                    )
                );
                throw checkError;
            }
            logSafely(() =>
                logger.warn(
                    `attachment RCS preparation cleanup failed; reservation=retained; ${formatSafeErrorMetadata(error)}`
                )
            );
            // Re-check the original folder before the path-keyed gate can see it, so a replacement at
            // the same path fails here and is never adopted.
            await reservation.markDeferred();
            await uploadGate.deferReservationUntilCleanup(stagingDirectory.path, reservation);
            return;
        }
        await reservation.release();
    };
    const continuation = preparation.then(cleanup, cleanup);
    void continuation.catch(async error => {
        // Nothing else will release these bytes now. A folder that is still this upload's waits for
        // the age-based sweep; a replacement at the same path is never adopted.
        await reservation.release().catch(() => {});
        logSafely(() =>
            logger.warn(
                `attachment RCS preparation handoff failed; reservation=released; ${formatSafeErrorMetadata(error)}`
            )
        );
    });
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
    /** Injectable reader seam; production uses the identity-checked, abort-aware staged-file reader. */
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
    const configuredTimeout = deps.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    const uploadTimeoutMs =
        Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_UPLOAD_TIMEOUT_MS;
    const configuredRcsMediaMaxBytes = deps.rcsMediaMaxBytes ?? RCS_MEDIA_MAX_BYTES;
    const rcsMediaMaxBytes =
        Number.isSafeInteger(configuredRcsMediaMaxBytes) && configuredRcsMediaMaxBytes > 0
            ? configuredRcsMediaMaxBytes
            : RCS_MEDIA_MAX_BYTES;
    // A directory's mtime does not advance while bytes are written inside its file. Never let a
    // concurrent request's orphan sweep remove a still-active upload before its deadline.
    const stagingSweepAgeMs = stagingSweepAgeMsForUploadTimeout(uploadTimeoutMs);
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

        if (!request.isMultipart()) {
            return reply
                .header("Connection", "close")
                .status(400)
                .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "expected multipart/form-data" }));
        }

        let stagingRoot: SecureStagingRoot;
        try {
            stagingRoot = await prepareSecureStagingRoot(deps.imessageStagingDir ?? os.tmpdir());
        } catch (error) {
            logSafely(() =>
                deps.logger.error(`attachment staging initialization failed; ${formatSafeErrorMetadata(error)}`)
            );
            return reply
                .header("Connection", "close")
                .status(503)
                .send(
                    failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                        type: "staging_check_failed",
                        retryable: true,
                        message: "upload staging directory is unavailable"
                    })
                );
        }
        const stagingBase = stagingRoot.path;
        let releaseUploadSlot: (() => Promise<void>) | null;
        try {
            releaseUploadSlot = await uploadGate.tryAcquire(stagingBase);
        } catch (error) {
            const clientError = stagingUploadClientError(error);
            if (!clientError) throw error;
            return reply.header("Connection", "close").status(clientError.statusCode).send(clientError.body);
        }
        if (!releaseUploadSlot) {
            return reply
                .header("Connection", "close")
                .status(503)
                .send(
                    failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                        type: "upload_busy",
                        retryable: true,
                        message: "too many attachment uploads are already in progress"
                    })
                );
        }
        // Returned once: early by a staged RCS upload before it waits for its media turn (a queued
        // RCS file must never hold up iMessage uploads), otherwise in `finally`.
        let pendingUploadSlotRelease: (() => Promise<void>) | null = releaseUploadSlot;
        const returnUploadSlot = async (): Promise<void> => {
            const release = pendingUploadSlotRelease;
            pendingUploadSlotRelease = null;
            if (!release) return;
            await release().catch(error =>
                logSafely(() =>
                    deps.logger.warn(`attachment upload slot release failed; ${formatSafeErrorMetadata(error)}`)
                )
            );
        };
        // Media capacity this request waited for; handed to the sender, or given back in `finally`.
        let rcsDispatchReservation: RcsMediaDispatchReservation | undefined;
        const waitForRcsDispatchTurn = async (encodedBytes: number): Promise<RcsMediaDispatchReservation> => {
            // Body listeners are gone by now, so watch for the client hanging up while it waits
            // ("Cancel Sending" closes the connection): a file nobody waits for is not sent later.
            const hangUp = new AbortController();
            const onHangUp = (): void => {
                if (!reply.raw.writableEnded) hangUp.abort(new UploadAbortedError());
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

        const fields: Record<string, string> = {};
        let tmpDir: string | undefined;
        let stagedDirectory: SecureStagingDirectory | undefined;
        let filePath: string | undefined;
        let stagedFile: StagedUploadFile | undefined;
        let fileName = "attachment";
        let mimeType = "application/octet-stream";
        let truncated = false;
        let fileParts = 0;
        let fieldParts = 0;
        let stagingReservation: UploadStagingReservation | undefined;
        let routedChatGuid: string | undefined;
        let routedAdmission: Extract<MessagingStagedAttachmentAdmission, { kind: "ready" }> | undefined;
        let sendViaRcs = false;
        let voiceUpload = false;
        // Only an iMessage handoff that succeeded, or whose outcome is unknown, may outlive `finally`:
        // Messages reads the file after it answers, so the age-based sweep removes that folder later.
        // Every other path removes it here, or after the RCS read barrier.
        let deferCleanup = false;
        let rcsPreparationBarrier: Promise<void> | undefined;
        let rcsPreparationDisposition: MessagingStagedRcsDispatchAttempt["preparationDisposition"] | undefined;
        let rcsPreparationCleanupHandoff:
            | {
                  preparation: Promise<void>;
                  stagingDirectory: SecureStagingDirectory;
                  reservation: UploadStagingReservation;
              }
            | undefined;
        const uploadAbort = new AbortController();
        const onClientAbort = (): void => uploadAbort.abort(new UploadAbortedError());
        // Node normally emits `aborted` for an incomplete request, but `close` is the definitive
        // transport signal. The completeness check prevents a normal post-body close from
        // cancelling downstream dispatch.
        const onClientClose = (): void => {
            if (!request.raw.complete) onClientAbort();
        };
        request.raw.once("aborted", onClientAbort);
        request.raw.once("close", onClientClose);
        const uploadTimer = setTimeout(
            () => uploadAbort.abort(new UploadTimeoutError(uploadTimeoutMs)),
            uploadTimeoutMs
        );
        uploadTimer.unref();

        let response: UploadHttpResponse | undefined;
        try {
            upload: {
                // The byte budget is shared with group icons, so either route must be able to
                // reclaim any old staging directory that would otherwise keep the shared quota full.
                for (const prefix of ["gator-upload-", "gator-icon-"] as const) {
                    await sweepOldStagingDirs(
                        stagingBase,
                        prefix,
                        stagingSweepAgeMs,
                        async cleanedPath => await uploadGate.noteStagingPathCleaned(cleanedPath)
                    ).catch(() => {});
                }
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                // Content-Length covers multipart framing as well as the file, so it is a safe
                // conservative pre-reservation. `finish()` shrinks it to actual staged bytes.
                stagingReservation = await uploadGate.reserveStaging(
                    stagingBase,
                    declaredUploadLength(request.headers["content-length"])
                );
                const activeReservation = stagingReservation;
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                // Consume every part in order. The client appends text fields BEFORE the file, so by the
                // time we finish the loop all fields are known; the file is streamed to disk when reached.
                // Ask the parser to yield one item beyond each public count limit so this route can
                // classify the excess itself. The plugin's exact-limit event can otherwise leave its
                // async iterator pending after it unpipes an unread request body.
                request.raw.pause();
                const closingBoundary = trackMultipartClosingBoundary(request.raw, request.headers["content-type"]);
                const parts = request.parts({
                    limits: { files: 2, fields: 21, fieldSize: MULTIPART_FIELD_MAX_BYTES }
                });
                const stopParts = (): void => {
                    request.raw.pause();
                    try {
                        const stopped = parts.return?.();
                        if (stopped) void Promise.resolve(stopped).catch(() => {});
                    } catch {
                        // The request may already have torn down the multipart iterator.
                    }
                };
                uploadAbort.signal.addEventListener("abort", stopParts, { once: true });
                let partsCompleted = false;
                let pendingNext: ReturnType<typeof parts.next> | undefined;
                try {
                    while (true) {
                        const next = await (pendingNext ?? nextWithAbort(parts, uploadAbort.signal));
                        pendingNext = undefined;
                        if (next.done) break;
                        const part = next.value;
                        if (part.type === "file") {
                            fileParts += 1;
                            if (fileParts > 1) {
                                part.file.resume();
                                throw new MultipartLimitError("files");
                            }
                            routedChatGuid = fields.chatGuid;
                            if (!routedChatGuid) {
                                part.file.resume();
                                throw new AttachmentRoutingFieldError(
                                    "chat_guid_required_before_file",
                                    "chatGuid must be provided before the attachment file"
                                );
                            }
                            if (fields.uploadKind !== undefined && fields.uploadKind !== "imessage_voice") {
                                part.file.resume();
                                throw new AttachmentRoutingFieldError(
                                    "imessage_voice_mode_invalid",
                                    "uploadKind must be imessage_voice when provided"
                                );
                            }
                            voiceUpload = fields.uploadKind === "imessage_voice";
                            // Bind the transport before staging. An RCS guid may never inherit the
                            // legacy iMessage size limit or container path when its bridge is unavailable.
                            const preflight = admitStagedUpload(routedChatGuid, voiceUpload);
                            if ("response" in preflight) {
                                part.file.resume();
                                response = { ...preflight.response, closeConnection: true };
                                break upload;
                            }
                            routedAdmission = preflight.admission;
                            sendViaRcs = routedAdmission.transport === "rcs";
                            fileName = safeUploadFilename(part.filename || fields.name, "attachment");
                            mimeType = part.mimetype || mimeType;
                            // Retain the reviewed Messages-container staging boundary for the gated
                            // iMessage attachment path; generic helper mutations cannot consume it.
                            if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);
                            stagedDirectory = await createSecureStagingDirectory(stagingRoot, "gator-upload-");
                            tmpDir = stagedDirectory.path;
                            await activeReservation.setStagingPath(tmpDir);
                            filePath = path.join(tmpDir, fileName);
                            // The async-iterator wrapper is important: on malformed EOF, Busboy closes
                            // its file stream early. A direct pipeline can wait forever, while the
                            // iterator reports `Premature close` and lets us return a clean 400.
                            const abortFile = (): void => {
                                part.file.destroy(abortReason(uploadAbort.signal));
                            };
                            uploadAbort.signal.addEventListener("abort", abortFile, { once: true });
                            try {
                                // Keep exactly one ordered parser step in flight. Its rejection is
                                // the only reliable malformed-EOF signal while Busboy leaves this
                                // file stream open; a normal next part remains stashed for the loop.
                                pendingNext = nextWithAbort(parts, uploadAbort.signal);
                                const parserFailure = pendingNext.then<never>(
                                    nextPart => {
                                        // Fastify destroys the current file before converting its
                                        // internal unexpected-EOF error into iterator completion.
                                        // A valid boundary can also complete the iterator before a
                                        // backpressured writer observes `end`, but does not destroy
                                        // that still-readable file.
                                        if (nextPart.done && part.file.destroyed && !part.file.readableEnded) {
                                            throw new Error("Premature close while parsing multipart file");
                                        }
                                        return new Promise<never>(() => {});
                                    },
                                    error => {
                                        throw error;
                                    }
                                );
                                // Custom test/development writers may intentionally ignore the
                                // optional parser-failure seam. Keep that independent promise
                                // observed so a local writer failure cannot also surface as an
                                // unhandled multipart rejection after the response settles.
                                void parserFailure.catch(() => {});
                                const staged = await (deps.stageFile ?? stageUploadFile)(
                                    part.file,
                                    filePath,
                                    activeReservation,
                                    uploadAbort.signal,
                                    sendViaRcs ? rcsMediaMaxBytes : IMESSAGE_ATTACHMENT_UPLOAD_MAX_BYTES,
                                    parserFailure
                                );
                                stagedFile = staged ?? (await identifyStagedUploadFile(filePath));
                                await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                            } finally {
                                uploadAbort.signal.removeEventListener("abort", abortFile);
                            }
                            // With throwFileSizeLimit:false, busboy flags an over-limit file instead of throwing.
                            if (part.file.truncated) truncated = true;
                        } else {
                            fieldParts += 1;
                            if (fieldParts > 20) throw new MultipartLimitError("fields");
                            if (part.valueTruncated) {
                                const textField = part.fieldname === "text";
                                throw new AttachmentRoutingFieldError(
                                    textField ? "attachment_text_too_large" : "multipart_field_too_large",
                                    textField
                                        ? `text must be no larger than ${ATTACHMENT_TEXT_MAX_UTF8_BYTES} UTF-8 bytes`
                                        : "multipart field exceeds the maximum size"
                                );
                            }
                            if (part.fieldname === "chatGuid" && fields.chatGuid !== undefined) {
                                throw new AttachmentRoutingFieldError(
                                    "duplicate_chat_guid",
                                    "chatGuid may only be provided once"
                                );
                            }
                            if (UNIQUE_ATTACHMENT_FIELDS.has(part.fieldname) && fields[part.fieldname] !== undefined) {
                                throw new AttachmentRoutingFieldError(
                                    "duplicate_attachment_field",
                                    `${part.fieldname} may only be provided once`
                                );
                            }
                            fields[part.fieldname] = String(part.value);
                        }
                    }
                    closingBoundary.assertComplete();
                    partsCompleted = true;
                } finally {
                    if (!partsCompleted) stopParts();
                    uploadAbort.signal.removeEventListener("abort", stopParts);
                    closingBoundary.stop();
                }

                // Drop conservative multipart overhead / unused chunk windows. The remaining
                // reservation equals bytes that stay on disk until this request's cleanup.
                await activeReservation.finish();
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                // The deadline bounds body receipt + disk staging, not downstream dispatch (whose
                // transports have their own timeouts). Once every part is safely staged, stop it.
                clearTimeout(uploadTimer);
                request.raw.off("aborted", onClientAbort);
                request.raw.off("close", onClientClose);

                if (truncated) {
                    response = {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, {
                            message: "attachment exceeds the maximum size"
                        })
                    };
                    break upload;
                }
                if (!filePath) {
                    response = {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, { message: "no file part in upload" })
                    };
                    break upload;
                }
                const chatGuid = routedChatGuid;
                if (!chatGuid) {
                    response = {
                        statusCode: 400,
                        body: failure(400, ResponseMessage.BAD_REQUEST, { message: "missing chatGuid" })
                    };
                    break upload;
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
                const name = safeUploadFilename(fields.name, fileName);

                // A helper may disconnect or the chat may disappear during a slow body upload.
                // Recheck the narrow admission immediately before any irreversible dispatch.
                if (!sendViaRcs) {
                    const preflight = admitStagedUpload(chatGuid, voiceUpload);
                    if ("response" in preflight) {
                        response = preflight.response;
                        break upload;
                    }
                    if (preflight.admission.transport !== "imessage") {
                        throw new Error("iMessage upload routing invariant failed");
                    }
                    routedAdmission = preflight.admission;
                }

                // Dedup a retried upload by tempGuid: a retry whose FIRST attempt dispatched but lost
                // its ack replays that ack (no duplicate picture); a replay skips dispatch entirely, so
                // this request's freshly-staged temp file is simply swept by `finally` (deferCleanup
                // stays false on the replay path).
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
                    size: stagedFile?.size,
                    sha256: stagedFile?.sha256
                });

                let rcsMediaBytes = 0;
                // Pre-flights for an RCS-routed upload (an RCS;-; guid can never fall through to
                // iMessage). Repeat after staging so a live disable/restart during body receipt also
                // fails specifically rather than dialing a stale bridge or changing transports.
                if (sendViaRcs) {
                    const preflight = admitStagedUpload(chatGuid);
                    if ("response" in preflight) {
                        response = preflight.response;
                        break upload;
                    }
                    if (preflight.admission.transport !== "rcs") {
                        throw new Error("RCS upload routing invariant failed");
                    }
                    routedAdmission = preflight.admission;
                    // Over Google's media limit → permanent 413 BEFORE the whole-file base64 read
                    // (memory guard + an honest "don't retry this file" signal).
                    if (!stagedFile || !stagedDirectory) throw new Error("staged RCS file identity is unavailable");
                    rcsMediaBytes = stagedFile.size;
                    if (rcsMediaBytes > rcsMediaMaxBytes) {
                        response = {
                            statusCode: 413,
                            body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                                type: "media_too_large",
                                retryable: false,
                                message: `RCS media exceeds the configured ${rcsMediaMaxBytes}-byte limit`
                            })
                        };
                        break upload;
                    }
                    // The one media slot may still be relaying an earlier file to Google. A new
                    // upload waits for it in arrival order, as long as the gate allows, instead of
                    // being refused at once. Waiting before the idempotency reservation means a
                    // refusal, a hang-up or a crash while waiting leaves no record behind. A key that
                    // already has a recorded attempt never waits: its replay, join or retained
                    // unknown outcome is answered from that record exactly as before.
                    const recordedAttempt =
                        tempGuid !== undefined && deps.idempotency?.hasRecordedAttempt(tempGuid, fingerprint) === true;
                    if (!recordedAttempt) {
                        await returnUploadSlot();
                        rcsDispatchReservation = await waitForRcsDispatchTurn(base64EncodedByteLength(rcsMediaBytes));
                        // The wait can outlast a disable, an unpair or a sidecar restart: admit again.
                        const readmitted = admitStagedUpload(chatGuid);
                        if ("response" in readmitted) {
                            response = readmitted.response;
                            break upload;
                        }
                        if (readmitted.admission.transport !== "rcs") {
                            throw new Error("RCS upload routing invariant failed");
                        }
                        routedAdmission = readmitted.admission;
                    }
                }

                const uploadedPath = filePath;
                const dispatch = async (idempotencyLease?: IdempotencyLease): Promise<SendResult> => {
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
                                loadDataBase64: async signal => {
                                    if (!stagedDirectory || !stagedFile) {
                                        throw new Error("staged RCS file identity is unavailable");
                                    }
                                    return (
                                        await readRcsStagedUploadFile(
                                            stagingRoot,
                                            stagedDirectory,
                                            uploadedPath,
                                            stagedFile,
                                            rcsMediaMaxBytes,
                                            signal
                                        )
                                    ).toString("base64");
                                },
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
                        // Capture this synchronously before awaiting the forceable logical outcome.
                        // Cleanup below must not race a cancellation-insensitive staged-file read.
                        rcsPreparationBarrier = attempt.preparation;
                        rcsPreparationDisposition = attempt.preparationDisposition;
                        return attempt.outcome;
                    }

                    // The narrow iMessage branch passes the verified on-disk path without a base64 copy.
                    if (!stagedDirectory || !stagedFile) {
                        throw new Error("staged iMessage file identity is unavailable");
                    }
                    await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                    await identifyStagedUploadFile(uploadedPath, stagedFile);
                    if (voiceUpload) {
                        await assertNarrowIMessageVoice(uploadedPath, stagedFile, name, fileName, mimeType);
                    } else {
                        await assertNarrowIMessageAttachment(
                            uploadedPath,
                            stagedFile,
                            name,
                            fileName,
                            mimeType,
                            deps.allowNarrowIMessagePdf?.() === true
                        );
                    }
                    // Capability loss during a slow upload must fail before the one-way helper call.
                    if (!voiceUpload) assertNarrowIMessageCaption(text);
                    // Preserve the uncertain-outcome retention boundary. This touch must succeed
                    // before the handoff is marked; a proven pre-dispatch failure is reclaimed below.
                    await touchSecureStagingDirectory(stagingRoot, stagedDirectory, new Date());
                    // Mark the handoff immediately before helper dispatch. markDeferred also re-checks
                    // that the folder still holds only this file, so a planted extra entry is never sent.
                    await activeReservation.markDeferred();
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
                            deferCleanup = true;
                        }
                    );
                    deferCleanup = true;
                    // Directory mtime is otherwise anchored to file creation. A helper success gets
                    // its full historical retention window rather than borrowing upload time.
                    if (tmpDir) {
                        const handoffAt = new Date();
                        await touchSecureStagingDirectory(stagingRoot, stagedDirectory, handoffAt).catch(() =>
                            logSafely(() => deps.logger.warn("could not refresh attachment staging handoff time"))
                        );
                    }
                    return result;
                };

                const result =
                    tempGuid && deps.idempotency
                        ? await deps.idempotency.run(tempGuid, fingerprint, dispatch)
                        : await dispatch();
                response = { statusCode: 200, body: success(result) };
            }
        } catch (e) {
            const reason = uploadAbort.signal.aborted ? abortReason(uploadAbort.signal) : e;
            const preparationDisposition = rcsPreparationDisposition ? await rcsPreparationDisposition : "ordinary";
            if (preparationDisposition !== "ordinary") {
                if (!rcsPreparationBarrier || !stagedDirectory || !stagingReservation) {
                    throw new Error("RCS media preparation cleanup handoff invariant failed", { cause: e });
                }
                rcsPreparationCleanupHandoff = {
                    preparation: rcsPreparationBarrier,
                    stagingDirectory: stagedDirectory,
                    reservation: stagingReservation
                };
            }
            if (preparationDisposition === "media_preparation_timeout" && isRcsMediaPreparationTimeout(reason)) {
                response = rcsMediaPreparationTimeoutUploadResponse();
            } else if (reason instanceof UploadTimeoutError) {
                logSafely(() => deps.logger.warn("attachment upload timed out"));
                // We deliberately stop consuming the body; close this connection after the 503 so
                // unread attacker-controlled bytes cannot become the next keep-alive request.
                response = {
                    statusCode: 503,
                    closeConnection: true,
                    body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                        type: "upload_timeout",
                        retryable: true,
                        message: reason.message
                    })
                };
            } else if (reason instanceof UploadAbortedError || request.raw.aborted) {
                logSafely(() => deps.logger.warn("attachment upload aborted by the client"));
                // The peer is gone, so there is no response to preserve; `finally` still closes
                // the partial write, removes its staging directory, and returns the gate slot.
                response = undefined;
            } else if (reason instanceof AttachmentRoutingFieldError) {
                response = {
                    statusCode: 400,
                    closeConnection: true,
                    body: failure(400, ResponseMessage.BAD_REQUEST, {
                        type: reason.type,
                        retryable: false,
                        message: reason.message
                    })
                };
            } else if (reason instanceof UploadFilenameError) {
                response = {
                    statusCode: 400,
                    closeConnection: true,
                    body: failure(400, ResponseMessage.BAD_REQUEST, {
                        type: "invalid_filename",
                        retryable: false,
                        message: reason.message
                    })
                };
            } else if (reason instanceof IdempotencyCacheError) {
                const retryable = reason.status === 503;
                const message = retryable
                    ? ResponseMessage.SERVICE_UNAVAILABLE
                    : reason.status === 409
                      ? ResponseMessage.CONFLICT
                      : ResponseMessage.BAD_REQUEST;
                response = {
                    statusCode: reason.status,
                    body: failure(reason.status, message, { type: reason.type, retryable, message: reason.message })
                };
            } else if (reason instanceof IdempotencyOutcomeUnknownError) {
                response = {
                    statusCode: 500,
                    body: failure(500, ResponseMessage.SERVER_ERROR, {
                        type: IDEMPOTENCY_OUTCOME_UNKNOWN_TYPE,
                        retryable: false,
                        message: IDEMPOTENCY_OUTCOME_UNKNOWN_MESSAGE
                    })
                };
            } else if (reason instanceof UploadFileSizeLimitError) {
                response = {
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
            } else {
                response =
                    rcsMediaDispatchClientError(reason) ??
                    stagingUploadClientError(reason) ??
                    multipartClientError(reason);
                if (!response) {
                    const envelope = createInternalErrorEnvelope(deps.logger, reason, {
                        kind: "http-request"
                    });
                    response = {
                        statusCode: 500,
                        closeConnection: true,
                        body: envelope
                    };
                }
            }
        } finally {
            // A no-op once the sender took it over; otherwise the next waiting upload gets its turn.
            rcsDispatchReservation?.release();
            clearTimeout(uploadTimer);
            request.raw.off("aborted", onClientAbort);
            request.raw.off("close", onClientClose);
            if (rcsPreparationCleanupHandoff) {
                transferRcsPreparationCleanup(
                    rcsPreparationCleanupHandoff.preparation,
                    stagingRoot,
                    rcsPreparationCleanupHandoff.stagingDirectory,
                    rcsPreparationCleanupHandoff.reservation,
                    uploadGate,
                    deps.logger
                );
                // The observed continuation now exclusively owns these resources. Clearing the
                // request-local references prevents the ordinary finally path from double-cleaning.
                rcsPreparationBarrier = undefined;
                tmpDir = undefined;
                stagedDirectory = undefined;
                stagingReservation = undefined;
            }
            // Sender shutdown may force-settle the public outcome while the old generation's
            // loader is still physically pinned to this path. Keep route-owned staging until that
            // loader has either detached all bytes or failed closed.
            if (rcsPreparationBarrier) await rcsPreparationBarrier;
            // RCS cleans up after its base64-read barrier; other error paths clean up immediately.
            // Only an iMessage handoff that succeeded or whose outcome is unknown defers to the sweeper.
            let stagingCleaned = !tmpDir;
            if (tmpDir && stagedDirectory && !deferCleanup) {
                try {
                    await removeSecureStagingDirectory(stagingRoot, stagedDirectory);
                    stagingCleaned = true;
                } catch (error) {
                    // The removal can fail because another teardown path already removed the folder,
                    // or because an entry appeared after its check (ENOTEMPTY). A folder that is already
                    // gone counts as cleaned; one that is still there is left for the age-based sweep,
                    // and its bytes are released below.
                    try {
                        await inspectSecureStagingDirectory(stagingRoot, tmpDir, stagedDirectory.identity);
                        stagingCleaned = false;
                    } catch (checkError) {
                        if (isErrno(checkError, "ENOENT")) {
                            stagingCleaned = true;
                        } else {
                            stagingCleaned = false;
                            logSafely(() =>
                                deps.logger.warn(
                                    `attachment staging cleanup identity check failed; ${formatSafeErrorMetadata(checkError)}`
                                )
                            );
                        }
                    }
                    if (!stagingCleaned) {
                        logSafely(() =>
                            deps.logger.warn(
                                `attachment staging cleanup failed; folder=retained; ${formatSafeErrorMetadata(error)}`
                            )
                        );
                    }
                }
            }
            if (stagingReservation) {
                if (stagingCleaned || !deferCleanup) {
                    await stagingReservation
                        .release()
                        .catch(error =>
                            logSafely(() =>
                                deps.logger.warn(
                                    `attachment staging reservation release failed; ${formatSafeErrorMetadata(error)}`
                                )
                            )
                        );
                } else if (tmpDir) {
                    // iMessage consumes the path asynchronously after its ack. The next age-based
                    // sweep releases these bytes only after the directory is actually removed.
                    await uploadGate
                        .deferReservationUntilCleanup(tmpDir, stagingReservation)
                        .catch(error =>
                            logSafely(() =>
                                deps.logger.warn(
                                    `attachment staging deferral failed; folder=retained; ${formatSafeErrorMetadata(error)}`
                                )
                            )
                        );
                }
            }
            await returnUploadSlot();
        }

        // Request-owned staging is gone before the response unless logical RCS authority settled
        // before raw preparation. That observed continuation retains staging and media capacity,
        // while this request returns only the ordinary upload slot.
        if (!response) return reply;
        if (response.closeConnection || !request.raw.complete) reply.header("Connection", "close");
        return reply.status(response.statusCode).send(response.body);
    });
}
