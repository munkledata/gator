import type { FastifyInstance } from "fastify";
import { failure, ResponseMessage, success } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { isExactIMessageChat } from "../data/imessage/exactIMessageChat";
import type { IdempotencyCache } from "../messaging/IdempotencyCache";
import { idempotencyFingerprint } from "../messaging/idempotencyFingerprint";
import { messageDispatchMayHaveOccurred, type MessageSender, type SendResult } from "../messaging/MessageSender";
import { RCS_TEMP_GUID_MAX_BYTES } from "../rcs/rcsAttemptCorrelation";
import {
    IMessageRestoredSendInvalidTargetError,
    IMessageRestoredSendOutcomeUnknownError,
    IMessageRestoredSendRejectedError,
    IMessageRestoredSendUnavailableError,
    isValidRestoredText,
    restoredChatKind
} from "../private-api/IMessageRestoredFeatures";
import {
    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES,
    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES,
    IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES,
    restoredAttachmentKindForName,
    assertRestoredAttachmentFile
} from "../private-api/restoredAttachmentTypes";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";
import { safeUploadFilename, UploadFileSizeLimitError, type UploadHttpResponse } from "./multipartUpload";
import { receiveMultipartUpload } from "./receiveMultipartUpload";
import type { UploadConcurrencyGate } from "./uploadStaging";

/**
 * FP-006 multi-file iMessage upload: `POST /api/v1/message/attachments/upload`.
 *
 * Separate from the reviewed one-file route (`/api/v1/message/attachment/upload`, 10 MiB, one-to-one
 * JPEG/PNG/PDF), which is unchanged. This route answers 503 unless `supports_imessage_attachments_v2`
 * is on (and `supports_imessage_group_attachment_upload` for a group). It takes `chatGuid`,
 * `tempGuid` and an optional `text` caption BEFORE 1-10 files; each file is at most 1000 MiB, all of
 * them together at most 1000 MiB, and each must be an allowlisted type whose leading bytes match its
 * extension. The files are staged in one owner-only `gator-upload-*` folder. After a send that was
 * acknowledged, or whose outcome is unknown, the folder stays for the staging sweeper (at least
 * 65 minutes after the hand-off) so imagent can finish uploading large videos to Apple.
 */
export const RESTORED_ATTACHMENTS_UPLOAD_PATH = "/api/v1/message/attachments/upload";

const FIELD_MAX_BYTES = 65_537;
const ALLOWED_FIELDS = new Set(["chatGuid", "tempGuid", "text"]);
const REPLAY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export interface RestoredAttachmentsRouteDeps {
    sender: MessageSender;
    chatReader: { getChatByGuid(guid: string): Record<string, unknown> | undefined };
    idempotency?: IdempotencyCache<unknown>;
    auth: AuthConfig;
    logger: Logger;
    uploadGate: UploadConcurrencyGate;
    uploadTimeoutMs?: number;
    imessageStagingDir?: string;
}

class RestoredUploadFieldError extends Error {
    constructor(
        readonly type: string,
        message: string,
        readonly statusCode: 400 | 413 = 400
    ) {
        super(message);
        this.name = "RestoredUploadFieldError";
    }
}

function unavailableResponse(): UploadHttpResponse {
    return {
        statusCode: 503,
        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: "imessage_restored_send_unavailable",
            retryable: true,
            message: "This iMessage feature is unavailable"
        })
    };
}

function typedErrorResponse(error: unknown): UploadHttpResponse | undefined {
    if (
        error instanceof IMessageRestoredSendInvalidTargetError ||
        error instanceof IMessageRestoredSendRejectedError ||
        error instanceof IMessageRestoredSendOutcomeUnknownError ||
        error instanceof IMessageRestoredSendUnavailableError
    ) {
        const message =
            error.status === 400
                ? ResponseMessage.BAD_REQUEST
                : error.status === 409
                  ? ResponseMessage.CONFLICT
                  : ResponseMessage.SERVICE_UNAVAILABLE;
        return {
            statusCode: error.status,
            body: failure(error.status, message, {
                type: error.type,
                retryable: error.retryable,
                message: error.message
            })
        };
    }
    return undefined;
}

export function mountRestoredAttachmentsRoute(app: FastifyInstance, deps: RestoredAttachmentsRouteDeps): void {
    const attachments = (): NonNullable<MessageSender["restored"]>["attachments"] => deps.sender.restored?.attachments;

    // A literal path, so the OpenAPI route inventory (test/openapi.test.ts) can see this mount.
    /** The exact chat, switch and chat.db proof; undefined when the chat may receive these files. */
    const admitChat = (chatGuid: string): UploadHttpResponse | undefined => {
        const kind = restoredChatKind(chatGuid);
        if (kind === undefined) return typedErrorResponse(new IMessageRestoredSendInvalidTargetError());
        if (deps.sender.restored?.attachments?.canSend(chatGuid) !== true) return unavailableResponse();
        let row: Record<string, unknown> | undefined;
        try {
            row = deps.chatReader.getChatByGuid(chatGuid);
        } catch {
            return unavailableResponse();
        }
        return isExactIMessageChat(row, chatGuid, kind)
            ? undefined
            : typedErrorResponse(new IMessageRestoredSendInvalidTargetError());
    };

    app.post("/api/v1/message/attachments/upload", async (request, reply) => {
        const requestAuth = await authenticateFastifyRequest(request, deps.auth);
        if (rejectFastifyAuth(reply, requestAuth)) return reply;
        // The whole route is off unless the v2 switch is on; nothing is read or staged.
        // Off means off: refuse before the staging folder, an upload slot or the staging sweep.
        const sender = attachments();
        const idempotency = deps.idempotency;
        if (
            !sender ||
            !idempotency ||
            deps.sender.restored?.gate.isEnabled("supports_imessage_attachments_v2") !== true
        ) {
            const off = unavailableResponse();
            return reply.header("Connection", "close").status(off.statusCode).send(off.body);
        }

        const names = new Set<string>();
        return await receiveMultipartUpload({
            request,
            reply,
            subject: "restored attachment",
            prefix: "gator-upload-",
            stagingDirectory: deps.imessageStagingDir,
            uploadGate: deps.uploadGate,
            uploadTimeoutMs: deps.uploadTimeoutMs,
            logger: deps.logger,
            stagingUnavailable: unavailableResponse(),
            limits: {
                files: IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES,
                fields: ALLOWED_FIELDS.size,
                fieldSize: FIELD_MAX_BYTES
            },
            onField(part, upload) {
                if (!ALLOWED_FIELDS.has(part.fieldname)) {
                    throw new RestoredUploadFieldError(
                        "imessage_attachment_fields_unsupported",
                        "this upload accepts only chatGuid, tempGuid and text"
                    );
                }
                if (upload.fields[part.fieldname] !== undefined) {
                    throw new RestoredUploadFieldError(
                        "duplicate_attachment_field",
                        `${part.fieldname} may only be provided once`
                    );
                }
                if (part.valueTruncated) {
                    throw new RestoredUploadFieldError(
                        "multipart_field_too_large",
                        "multipart field exceeds the maximum size"
                    );
                }
                if (upload.files.length > 0) {
                    throw new RestoredUploadFieldError(
                        "chat_guid_required_before_file",
                        "every field must come before the first file"
                    );
                }
            },
            admit(part, upload) {
                if (upload.files.length >= IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES) {
                    throw new RestoredUploadFieldError(
                        "imessage_attachment_too_many_files",
                        `at most ${IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES} files can be sent in one message`
                    );
                }
                const chatGuid = upload.fields.chatGuid;
                if (!chatGuid) {
                    throw new RestoredUploadFieldError(
                        "chat_guid_required_before_file",
                        "chatGuid must be provided before the first file"
                    );
                }
                // Admit the transport and prove the chat before staging any bytes.
                if (upload.files.length === 0) {
                    const refusal = admitChat(chatGuid);
                    if (refusal) return { response: refusal };
                }
                const fileName = safeUploadFilename(part.filename, "");
                if (restoredAttachmentKindForName(fileName) === undefined) {
                    throw new RestoredUploadFieldError(
                        "imessage_attachment_type_unsupported",
                        "this file type cannot be sent over iMessage from Gator"
                    );
                }
                if (names.has(fileName.toLowerCase())) {
                    throw new RestoredUploadFieldError("duplicate_attachment_name", "each file needs a different name");
                }
                names.add(fileName.toLowerCase());
                const totalBytes = upload.files.reduce((sum, file) => sum + file.file.size, 0);
                const remaining = IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES - totalBytes;
                const fileLimit = Math.min(IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES, remaining);
                if (fileLimit <= 0) throw new UploadFileSizeLimitError(IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES);
                return { fileName, maxBytes: fileLimit };
            },
            dispatch: async upload => {
                const cut = upload.files.find(file => file.truncated);
                if (cut) {
                    throw new UploadFileSizeLimitError(
                        cut.maxBytes < IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES
                            ? IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES
                            : cut.maxBytes
                    );
                }
                const { chatGuid, tempGuid, text } = upload.fields;
                if (!chatGuid || upload.files.length === 0) {
                    throw new RestoredUploadFieldError("no_file_part", "chatGuid and at least one file are required");
                }
                if (
                    !tempGuid ||
                    tempGuid.trim().length === 0 ||
                    Buffer.byteLength(tempGuid, "utf8") > RCS_TEMP_GUID_MAX_BYTES ||
                    Buffer.from(tempGuid, "utf8").toString("utf8") !== tempGuid
                ) {
                    throw new RestoredUploadFieldError(
                        "imessage_retry_key_required",
                        "this upload requires a stable tempGuid"
                    );
                }
                if (text !== undefined && !isValidRestoredText(text)) {
                    throw new RestoredUploadFieldError(
                        "invalid_attachment_text",
                        "the caption must be nonblank UTF-8 text without control characters"
                    );
                }
                const chatKind = restoredChatKind(chatGuid);
                if (chatKind === undefined) throw new IMessageRestoredSendInvalidTargetError();
                // Recheck the switches and prove the exact chat in chat.db right before dispatch.
                if (!sender.canSend(chatGuid)) throw new IMessageRestoredSendUnavailableError();
                let row: Record<string, unknown> | undefined;
                try {
                    row = deps.chatReader.getChatByGuid(chatGuid);
                } catch {
                    throw new IMessageRestoredSendUnavailableError();
                }
                if (!isExactIMessageChat(row, chatGuid, chatKind)) throw new IMessageRestoredSendInvalidTargetError();

                const fingerprint = idempotencyFingerprint("send-restored-attachments", {
                    chatGuid,
                    text,
                    files: upload.files.map(file => ({
                        name: file.fileName,
                        size: file.file.size,
                        sha256: file.file.sha256
                    }))
                });
                const dispatchOnce = async (): Promise<SendResult> => {
                    for (const file of upload.files) {
                        try {
                            await assertRestoredAttachmentFile(file.filePath, file.file.size);
                        } catch {
                            throw new RestoredUploadFieldError(
                                "imessage_attachment_type_unsupported",
                                "a file's content does not match its type"
                            );
                        }
                    }
                    // The retention clock starts at the handoff, not at the write.
                    await upload.touch();
                    try {
                        const sent = await sender.sendAttachments({
                            chatGuid,
                            filePaths: upload.files.map(file => file.filePath),
                            ...(text === undefined ? {} : { message: text })
                        });
                        upload.keep();
                        await upload.touch().catch(() => {});
                        return { guid: sent.guid, viaPrivateApi: true };
                    } catch (error) {
                        // The helper may already have read the files: keep them for the sweeper.
                        if (messageDispatchMayHaveOccurred(error)) upload.keep();
                        throw error;
                    }
                };
                const result = await idempotency.run(tempGuid, fingerprint, async lease => {
                    lease?.retainSuccessFor(REPLAY_TTL_MS);
                    try {
                        return await dispatchOnce();
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                        throw error;
                    }
                });
                return { statusCode: 200, body: success(result) };
            },
            clientError: reason => {
                if (reason instanceof RestoredUploadFieldError) {
                    return {
                        statusCode: reason.statusCode,
                        closeConnection: true,
                        body: failure(reason.statusCode, ResponseMessage.BAD_REQUEST, {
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
                            type: "imessage_attachment_too_large",
                            retryable: false,
                            message: `iMessage attachments exceed the ${reason.maxBytes}-byte limit`
                        })
                    };
                }
                return typedErrorResponse(reason);
            }
        });
    });
}
