import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCache,
    type IdempotencyLease
} from "../messaging/IdempotencyCache";
import { idempotencyFingerprint } from "../messaging/idempotencyFingerprint";
import { RCS_TEMP_GUID_MAX_BYTES } from "../rcs/rcsAttemptCorrelation";
import {
    assertExistingIMessageGroupPhotoTarget,
    IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS,
    IMessageGroupPhotoInvalidTargetError,
    IMessageGroupPhotoOutcomeUnknownError,
    IMessageGroupPhotoRejectedError,
    IMessageGroupPhotoUnavailableError,
    type IMessageGroupPhotoSender,
    type IMessageGroupPhotoTargetReader
} from "../private-api/IMessageGroupPhotoSender";
import { stageUploadFile, type UploadConcurrencyGate } from "./uploadStaging";
import { readStagedUploadFile } from "./uploadStagingFs";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";
import {
    DecodingGroupIconImageValidator,
    GroupIconImageError,
    type GroupIconImageValidator
} from "./groupIconImageValidator";
import { safeUploadFilename, UploadFileSizeLimitError, type UploadHttpResponse } from "./multipartUpload";
import { MultipartLimitError, receiveMultipartUpload } from "./receiveMultipartUpload";

/** A group icon is one display image, not arbitrary media; 20 MiB leaves ample room for originals. */
export const GROUP_ICON_MAX_BYTES = 20 * 1024 * 1024;

class GroupIconRoutingFieldError extends Error {
    constructor(
        readonly type: string,
        message: string
    ) {
        super(message);
        this.name = "GroupIconRoutingFieldError";
    }
}

/** Map image-policy failures to stable, permanent client errors without leaking decoder details. */
function imageValidationClientError(error: unknown): UploadHttpResponse | undefined {
    if (!(error instanceof GroupIconImageError)) return undefined;
    const payloadTooLarge = error.type === "group_icon_dimensions_too_large" || error.type === "group_icon_too_large";
    const statusCode = payloadTooLarge ? 413 : 400;
    return {
        statusCode,
        body: failure(statusCode, payloadTooLarge ? ResponseMessage.PAYLOAD_TOO_LARGE : ResponseMessage.BAD_REQUEST, {
            type: error.type,
            retryable: false,
            message: error.message
        })
    };
}

function groupPhotoClientError(error: unknown): UploadHttpResponse | undefined {
    if (!(
        error instanceof IMessageGroupPhotoInvalidTargetError ||
        error instanceof IMessageGroupPhotoUnavailableError ||
        error instanceof IMessageGroupPhotoRejectedError ||
        error instanceof IMessageGroupPhotoOutcomeUnknownError
    )) {
        return undefined;
    }
    const statusCode = error.status;
    const message =
        statusCode === 503
            ? ResponseMessage.SERVICE_UNAVAILABLE
            : statusCode === 409
              ? ResponseMessage.CONFLICT
              : ResponseMessage.BAD_REQUEST;
    return {
        statusCode,
        body: failure(statusCode, message, {
            type: error.type,
            retryable: error.retryable,
            message: error.message
        })
    };
}

export interface GroupIconRoutesDeps {
    groupPhoto: IMessageGroupPhotoSender;
    chatReader: IMessageGroupPhotoTargetReader;
    /** `any;+;` group targets only while the running helper accepts them (an FP-006 build). */
    acceptsAnyGroupPrefix?: () => boolean;
    idempotency?: IdempotencyCache<unknown>;
    auth: AuthConfig;
    logger: Logger;
    /**
     * The one gate composeAttachmentWrites shares with the stager, the sweeper and the other upload route.
     * Required: a separate instance would count separately.
     */
    uploadGate: UploadConcurrencyGate;
    /** Wall-clock budget for receiving and staging the multipart body. */
    uploadTimeoutMs?: number;
    /** Override of {@link GROUP_ICON_MAX_BYTES}; intended for deterministic tests. */
    groupIconMaxBytes?: number;
    /** Full image decoder/validator; production uses the strict JPEG/PNG implementation. */
    imageValidator?: GroupIconImageValidator;
    /** Injectable writer seam for deterministic filesystem-swap tests. */
    stageFile?: typeof stageUploadFile;
    /**
     * Staging directory for the independently gated group-photo helper command. When the live
     * capability is available, its file path must remain inside this trusted root.
     * Falls back to the OS temp dir when unset (non-macOS / no container).
     */
    imessageStagingDir?: string;
}

/**
 * Narrow group-photo upload. The route accepts exactly one decoded JPEG/PNG plus a durable retry
 * key, reproves the exact iMessage group immediately before dispatch, and never calls the retired
 * generic group-mutation gateway. Runtime still fails closed unless the exact helper is verified.
 */
export function mountGroupIconRoute(app: FastifyInstance, deps: GroupIconRoutesDeps): void {
    const uploadGate = deps.uploadGate;
    const configuredMaxBytes = deps.groupIconMaxBytes ?? GROUP_ICON_MAX_BYTES;
    const groupIconMaxBytes =
        Number.isSafeInteger(configuredMaxBytes) && configuredMaxBytes > 0 ? configuredMaxBytes : GROUP_ICON_MAX_BYTES;
    const imageValidator =
        deps.imageValidator ?? new DecodingGroupIconImageValidator({ maxInputBytes: groupIconMaxBytes });
    app.post(
        "/api/v1/chat/:guid/icon",
        {
            onRequest: async (request, reply) => {
                // Reuse production's cached default-deny decision; standalone route tests evaluate it here.
                const requestAuth = await authenticateFastifyRequest(request, deps.auth);
                if (rejectFastifyAuth(reply, requestAuth)) return reply;

                const guid = (request.params as { guid: string }).guid;
                if (/^rcs;/iu.test(guid)) {
                    return reply
                        .header("Connection", "close")
                        .status(400)
                        .send(
                            failure(400, ResponseMessage.BAD_REQUEST, {
                                type: "unsupported_rcs_action",
                                retryable: false,
                                message: "This action is not supported for RCS."
                            })
                        );
                }
                if (request.query && Object.keys(request.query as object).length > 0) {
                    return reply
                        .header("Connection", "close")
                        .status(400)
                        .send(
                            failure(400, ResponseMessage.BAD_REQUEST, {
                                type: "unexpected_query",
                                retryable: false,
                                message: "group photo uploads do not accept query parameters"
                            })
                        );
                }
                if (!deps.idempotency?.hasDurablePersistence() || !deps.groupPhoto.isConnected()) {
                    return reply
                        .header("Connection", "close")
                        .status(503)
                        .send(
                            failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                                type: "imessage_group_photo_unavailable",
                                retryable: true,
                                message: "iMessage group photos are temporarily unavailable"
                            })
                        );
                }
                try {
                    assertExistingIMessageGroupPhotoTarget(
                        deps.chatReader,
                        guid,
                        deps.acceptsAnyGroupPrefix?.() === true
                    );
                } catch (error) {
                    const response = groupPhotoClientError(error);
                    if (!response) throw error;
                    return reply.header("Connection", "close").status(response.statusCode).send(response.body);
                }
            }
        },
        async (request, reply) => {
            const chatGuid = (request.params as { guid: string }).guid;
            return await receiveMultipartUpload({
                request,
                reply,
                subject: "group icon",
                prefix: "gator-icon-",
                stagingDirectory: deps.imessageStagingDir,
                uploadGate,
                uploadTimeoutMs: deps.uploadTimeoutMs,
                logger: deps.logger,
                limits: { files: 1, fields: 1 },
                stageFile: deps.stageFile,
                onField(part, upload) {
                    if (upload.fieldParts > 1) throw new MultipartLimitError("fields");
                    if (part.valueTruncated) {
                        throw new GroupIconRoutingFieldError(
                            "multipart_field_too_large",
                            "multipart field exceeds the maximum size"
                        );
                    }
                    if (part.fieldname !== "tempGuid") {
                        throw new GroupIconRoutingFieldError(
                            "invalid_group_photo_field",
                            "group photo uploads accept only icon and tempGuid"
                        );
                    }
                    if (upload.fields.tempGuid !== undefined) {
                        throw new GroupIconRoutingFieldError(
                            "duplicate_group_photo_field",
                            "tempGuid may only be provided once"
                        );
                    }
                },
                admit(part, upload) {
                    if (upload.fileParts > 1) throw new MultipartLimitError("files");
                    if (part.fieldname !== "icon") {
                        throw new GroupIconRoutingFieldError(
                            "invalid_group_photo_field",
                            "the uploaded file field must be named icon"
                        );
                    }
                    // basename() flattens a path-traversal filename before it hits the staging dir.
                    return { fileName: safeUploadFilename(part.filename, "icon"), maxBytes: groupIconMaxBytes };
                },
                dispatch: async upload => {
                    const [icon] = upload.files;
                    if (icon?.truncated) {
                        return {
                            statusCode: 400,
                            body: failure(400, ResponseMessage.BAD_REQUEST, {
                                message: "image exceeds the maximum size"
                            })
                        };
                    }
                    if (!icon || !upload.directory) {
                        return {
                            statusCode: 400,
                            body: failure(400, ResponseMessage.BAD_REQUEST, { message: "no file part in upload" })
                        };
                    }
                    if (Object.keys(upload.fields).join(",") !== "tempGuid") {
                        throw new GroupIconRoutingFieldError(
                            "imessage_retry_key_required",
                            "iMessage group photo upload requires a stable tempGuid"
                        );
                    }
                    const tempGuid = upload.fields.tempGuid;
                    if (
                        tempGuid === undefined ||
                        tempGuid.length === 0 ||
                        tempGuid.trim() !== tempGuid ||
                        /\p{Cc}/u.test(tempGuid) ||
                        Buffer.byteLength(tempGuid, "utf8") > RCS_TEMP_GUID_MAX_BYTES ||
                        Buffer.from(tempGuid, "utf8").toString("utf8") !== tempGuid
                    ) {
                        throw new IdempotencyCacheError(
                            "idempotency_key_invalid",
                            `tempGuid must be well-formed UTF-8 up to ${RCS_TEMP_GUID_MAX_BYTES} bytes`
                        );
                    }

                    const imageBytes = await readStagedUploadFile(icon.filePath, groupIconMaxBytes);
                    const validated = await imageValidator.validate(imageBytes);
                    // Keep the compatibility path canonical: its extension agrees with the decoded
                    // bytes, not the untrusted multipart filename (e.g. JPEG bytes named `icon.svg`).
                    let filePath = icon.filePath;
                    const canonicalPath = path.join(upload.directory.path, `group-icon.${validated.extension}`);
                    if (canonicalPath !== filePath) {
                        await fs.rename(filePath, canonicalPath);
                        filePath = canonicalPath;
                    }

                    const fingerprint = idempotencyFingerprint("set-imessage-group-photo", {
                        operation: "set",
                        chatGuid,
                        type: validated.type,
                        size: icon.file.size,
                        sha256: icon.file.sha256 ?? createHash("sha256").update(imageBytes).digest("hex")
                    });
                    const dispatchOnce = async (lease: IdempotencyLease): Promise<{ viaPrivateApi: true }> => {
                        assertExistingIMessageGroupPhotoTarget(
                            deps.chatReader,
                            chatGuid,
                            deps.acceptsAnyGroupPrefix?.() === true
                        );
                        if (!deps.groupPhoto.isConnected()) throw new IMessageGroupPhotoUnavailableError();
                        // The retention clock starts at the handoff, not at the write.
                        await upload.touch();
                        lease.retainSuccessFor(IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS);
                        try {
                            const result = await deps.groupPhoto.setGroupPhoto({ chatGuid, filePath });
                            if (result.guid !== chatGuid || result.operation !== "set") {
                                throw new IMessageGroupPhotoOutcomeUnknownError();
                            }
                            upload.keep();
                            await upload.touch().catch(() => {});
                            return { viaPrivateApi: true as const };
                        } catch (error) {
                            if (error instanceof IMessageGroupPhotoOutcomeUnknownError) {
                                upload.keep();
                                lease.retainRejection();
                            }
                            throw error;
                        }
                    };
                    await deps.idempotency!.run(tempGuid, fingerprint, dispatchOnce);
                    return {
                        statusCode: 200,
                        body: success({ updated: true, guid: chatGuid, operation: "set" as const })
                    };
                },
                clientError: reason => {
                    if (reason instanceof UploadFileSizeLimitError) {
                        return {
                            statusCode: 413,
                            closeConnection: true,
                            body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                                type: "group_icon_too_large",
                                retryable: false,
                                message: `group icon exceeds the configured ${reason.maxBytes}-byte size limit`
                            })
                        };
                    }
                    if (reason instanceof GroupIconRoutingFieldError) {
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
                    if (reason instanceof IdempotencyOutcomeUnknownError) {
                        return groupPhotoClientError(new IMessageGroupPhotoOutcomeUnknownError());
                    }
                    return groupPhotoClientError(reason) ?? imageValidationClientError(reason);
                }
            });
        }
    );
}
