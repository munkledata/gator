import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { failure, ResponseMessage, success } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { isExactIMessageChat } from "../data/imessage/exactIMessageChat";
import {
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyCache
} from "../messaging/IdempotencyCache";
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
import { createInternalErrorEnvelope, type AuthConfig } from "./execute";
import {
    abortReason,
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
    identifyStagedUploadFile,
    prepareSecureStagingRoot,
    removeSecureStagingDirectory,
    sweepOldStagingDirs,
    touchSecureStagingDirectory,
    type SecureStagingDirectory,
    type SecureStagingRoot,
    type StagedUploadFile
} from "./uploadStagingFs";

/**
 * FP-006 multi-file iMessage upload: `POST /api/v1/message/attachments/upload`.
 *
 * Separate from the reviewed one-file route (`/api/v1/message/attachment/upload`, 10 MiB, one-to-one
 * JPEG/PNG/PDF), which is unchanged. This route answers 503 unless `supports_imessage_attachments_v2`
 * is on (and `supports_imessage_group_attachment_upload` for a group). It takes `chatGuid`,
 * `tempGuid` and an optional `text` caption BEFORE 1-10 files; each file is at most 100 MiB, all of
 * them together at most 200 MiB, and each must be an allowlisted type whose leading bytes match its
 * extension. Each file is staged in its own owner-only `gator-upload-*` folder. After a send that was
 * acknowledged, or whose outcome is unknown, the folders stay for the staging sweeper (at least
 * 35 minutes after the hand-off) so imagent can finish reading large videos.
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

class RestoredUploadAbortedError extends Error {
    constructor() {
        super("attachment upload was aborted by the client");
        this.name = "RestoredUploadAbortedError";
    }
}

class RestoredUploadTimeoutError extends Error {
    constructor(timeoutMs: number) {
        super(`attachment upload did not finish within ${timeoutMs} ms`);
        this.name = "RestoredUploadTimeoutError";
    }
}

interface StagedPart {
    directory: SecureStagingDirectory;
    reservation: UploadStagingReservation;
    filePath: string;
    file?: StagedUploadFile;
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
    const configuredTimeout = deps.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    const uploadTimeoutMs =
        Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_UPLOAD_TIMEOUT_MS;
    const stagingSweepAgeMs = stagingSweepAgeMsForUploadTimeout(uploadTimeoutMs);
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
        if (!request.isMultipart()) {
            return reply
                .header("Connection", "close")
                .status(400)
                .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "expected multipart/form-data" }));
        }
        // The whole route is off unless the v2 switch is on; nothing is read or staged.
        // Off means off: refuse before the staging folder, an upload slot or the staging sweep.
        const sender = attachments();
        if (
            !sender ||
            !deps.idempotency ||
            deps.sender.restored?.gate.isEnabled("supports_imessage_attachments_v2") !== true
        ) {
            const off = unavailableResponse();
            return reply.header("Connection", "close").status(off.statusCode).send(off.body);
        }

        let stagingRoot: SecureStagingRoot;
        try {
            stagingRoot = await prepareSecureStagingRoot(deps.imessageStagingDir ?? os.tmpdir());
        } catch (error) {
            logSafely(() =>
                deps.logger.error(
                    `restored attachment staging initialization failed; ${formatSafeErrorMetadata(error)}`
                )
            );
            const off = unavailableResponse();
            return reply.header("Connection", "close").status(off.statusCode).send(off.body);
        }
        let releaseUploadSlot: (() => Promise<void>) | null;
        try {
            releaseUploadSlot = await deps.uploadGate.tryAcquire(stagingRoot.path);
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

        const fields: Record<string, string> = {};
        const staged: StagedPart[] = [];
        let totalBytes = 0;
        let deferCleanup = false;
        const uploadAbort = new AbortController();
        const onClientAbort = (): void => uploadAbort.abort(new RestoredUploadAbortedError());
        const onClientClose = (): void => {
            if (!request.raw.complete) onClientAbort();
        };
        request.raw.once("aborted", onClientAbort);
        request.raw.once("close", onClientClose);
        const uploadTimer = setTimeout(
            () => uploadAbort.abort(new RestoredUploadTimeoutError(uploadTimeoutMs)),
            uploadTimeoutMs
        );
        uploadTimer.unref();

        let response: UploadHttpResponse | undefined;
        try {
            upload: {
                await sweepOldStagingDirs(
                    stagingRoot.path,
                    "gator-upload-",
                    stagingSweepAgeMs,
                    async cleanedPath => await deps.uploadGate.noteStagingPathCleaned(cleanedPath)
                ).catch(() => {});
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                request.raw.pause();
                const closingBoundary = trackMultipartClosingBoundary(request.raw, request.headers["content-type"]);
                const parts = request.parts({
                    limits: {
                        files: IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES + 1,
                        fields: ALLOWED_FIELDS.size + 1,
                        fieldSize: FIELD_MAX_BYTES
                    }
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
                const names = new Set<string>();
                try {
                    while (true) {
                        const next = await (pendingNext ?? nextWithAbort(parts, uploadAbort.signal));
                        pendingNext = undefined;
                        if (next.done) break;
                        const part = next.value;
                        if (part.type !== "file") {
                            if (!ALLOWED_FIELDS.has(part.fieldname)) {
                                throw new RestoredUploadFieldError(
                                    "imessage_attachment_fields_unsupported",
                                    "this upload accepts only chatGuid, tempGuid and text"
                                );
                            }
                            if (fields[part.fieldname] !== undefined) {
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
                            if (staged.length > 0) {
                                throw new RestoredUploadFieldError(
                                    "chat_guid_required_before_file",
                                    "every field must come before the first file"
                                );
                            }
                            fields[part.fieldname] = String(part.value);
                            continue;
                        }
                        if (staged.length >= IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES) {
                            part.file.resume();
                            throw new RestoredUploadFieldError(
                                "imessage_attachment_too_many_files",
                                `at most ${IMESSAGE_RESTORED_ATTACHMENT_MAX_FILES} files can be sent in one message`
                            );
                        }
                        const chatGuid = fields.chatGuid;
                        if (!chatGuid) {
                            part.file.resume();
                            throw new RestoredUploadFieldError(
                                "chat_guid_required_before_file",
                                "chatGuid must be provided before the first file"
                            );
                        }
                        // Admit the transport and prove the chat before staging any bytes.
                        if (staged.length === 0) {
                            const refusal = admitChat(chatGuid);
                            if (refusal) {
                                part.file.resume();
                                response = { ...refusal, closeConnection: true };
                                break;
                            }
                        }
                        const fileName = safeUploadFilename(part.filename, "");
                        if (restoredAttachmentKindForName(fileName) === undefined) {
                            part.file.resume();
                            throw new RestoredUploadFieldError(
                                "imessage_attachment_type_unsupported",
                                "this file type cannot be sent over iMessage from Gator"
                            );
                        }
                        if (names.has(fileName.toLowerCase())) {
                            part.file.resume();
                            throw new RestoredUploadFieldError(
                                "duplicate_attachment_name",
                                "each file needs a different name"
                            );
                        }
                        names.add(fileName.toLowerCase());
                        const remaining = IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES - totalBytes;
                        const fileLimit = Math.min(IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES, remaining);
                        if (fileLimit <= 0) {
                            part.file.resume();
                            throw new UploadFileSizeLimitError(IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES);
                        }
                        const directory = await createSecureStagingDirectory(stagingRoot, "gator-upload-");
                        let reservation: UploadStagingReservation;
                        try {
                            reservation = await deps.uploadGate.reserveStaging(stagingRoot.path);
                        } catch (error) {
                            await removeSecureStagingDirectory(stagingRoot, directory).catch(() => {});
                            throw error;
                        }
                        const entry: StagedPart = {
                            directory,
                            reservation,
                            filePath: path.join(directory.path, fileName)
                        };
                        staged.push(entry);
                        await reservation.setStagingPath(directory.path);
                        const abortFile = (): void => {
                            part.file.destroy(abortReason(uploadAbort.signal));
                        };
                        uploadAbort.signal.addEventListener("abort", abortFile, { once: true });
                        try {
                            pendingNext = nextWithAbort(parts, uploadAbort.signal);
                            const parserFailure = pendingNext.then<never>(
                                nextPart => {
                                    if (nextPart.done && part.file.destroyed && !part.file.readableEnded) {
                                        throw new Error("Premature close while parsing multipart file");
                                    }
                                    return new Promise<never>(() => {});
                                },
                                error => {
                                    throw error;
                                }
                            );
                            void parserFailure.catch(() => {});
                            entry.file = await stageUploadFile(
                                part.file,
                                entry.filePath,
                                reservation,
                                uploadAbort.signal,
                                fileLimit,
                                parserFailure
                            );
                            await assertSecureStagingDirectory(stagingRoot, directory);
                        } finally {
                            uploadAbort.signal.removeEventListener("abort", abortFile);
                        }
                        if (part.file.truncated) {
                            throw new UploadFileSizeLimitError(
                                fileLimit === remaining ? IMESSAGE_RESTORED_ATTACHMENT_MAX_TOTAL_BYTES : fileLimit
                            );
                        }
                        totalBytes += entry.file.size;
                        await reservation.finish();
                    }
                    if (!response) closingBoundary.assertComplete();
                    partsCompleted = true;
                } finally {
                    if (!partsCompleted || response) stopParts();
                    uploadAbort.signal.removeEventListener("abort", stopParts);
                    closingBoundary.stop();
                }
                if (response) break upload;
                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);
                clearTimeout(uploadTimer);
                request.raw.off("aborted", onClientAbort);
                request.raw.off("close", onClientClose);

                const chatGuid = fields.chatGuid;
                const tempGuid = fields.tempGuid;
                const text = fields.text;
                if (!chatGuid || staged.length === 0) {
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
                    files: staged.map(entry => ({
                        name: path.basename(entry.filePath),
                        size: entry.file?.size,
                        sha256: entry.file?.sha256
                    }))
                });
                const dispatch = async (): Promise<SendResult> => {
                    for (const entry of staged) {
                        if (!entry.file) throw new Error("staged file identity is unavailable");
                        await assertSecureStagingDirectory(stagingRoot, entry.directory);
                        await identifyStagedUploadFile(entry.filePath, entry.file);
                        try {
                            await assertRestoredAttachmentFile(entry.filePath, entry.file.size);
                        } catch {
                            throw new RestoredUploadFieldError(
                                "imessage_attachment_type_unsupported",
                                "a file's content does not match its type"
                            );
                        }
                    }
                    for (const entry of staged) {
                        await touchSecureStagingDirectory(stagingRoot, entry.directory, new Date());
                        await entry.reservation.markDeferred();
                    }
                    try {
                        const sent = await sender.sendAttachments({
                            chatGuid,
                            filePaths: staged.map(entry => entry.filePath),
                            ...(text === undefined ? {} : { message: text })
                        });
                        deferCleanup = true;
                        const handoffAt = new Date();
                        for (const entry of staged) {
                            await touchSecureStagingDirectory(stagingRoot, entry.directory, handoffAt).catch(() => {});
                        }
                        return { guid: sent.guid, viaPrivateApi: true };
                    } catch (error) {
                        // The helper may already have read the files: keep them for the sweeper.
                        if (messageDispatchMayHaveOccurred(error)) deferCleanup = true;
                        throw error;
                    }
                };
                const result = await deps.idempotency.run(tempGuid, fingerprint, async lease => {
                    lease?.retainSuccessFor(REPLAY_TTL_MS);
                    try {
                        return await dispatch();
                    } catch (error) {
                        if (messageDispatchMayHaveOccurred(error)) lease?.retainRejection();
                        throw error;
                    }
                });
                response = { statusCode: 200, body: success(result) };
            }
        } catch (e) {
            const reason = uploadAbort.signal.aborted ? abortReason(uploadAbort.signal) : e;
            if (reason instanceof RestoredUploadAbortedError || request.raw.aborted) {
                response = undefined;
            } else if (reason instanceof RestoredUploadTimeoutError) {
                response = {
                    statusCode: 503,
                    closeConnection: true,
                    body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                        type: "upload_timeout",
                        retryable: true,
                        message: reason.message
                    })
                };
            } else if (reason instanceof RestoredUploadFieldError) {
                response = {
                    statusCode: reason.statusCode,
                    closeConnection: true,
                    body: failure(reason.statusCode, ResponseMessage.BAD_REQUEST, {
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
            } else if (reason instanceof UploadFileSizeLimitError) {
                response = {
                    statusCode: 413,
                    closeConnection: true,
                    body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                        type: "imessage_attachment_too_large",
                        retryable: false,
                        message: `iMessage attachments exceed the ${reason.maxBytes}-byte limit`
                    })
                };
            } else if (reason instanceof IdempotencyCacheError) {
                const retryable = reason.status === 503;
                response = {
                    statusCode: reason.status,
                    body: failure(
                        reason.status,
                        retryable
                            ? ResponseMessage.SERVICE_UNAVAILABLE
                            : reason.status === 409
                              ? ResponseMessage.CONFLICT
                              : ResponseMessage.BAD_REQUEST,
                        { type: reason.type, retryable, message: reason.message }
                    )
                };
            } else if (reason instanceof IdempotencyOutcomeUnknownError) {
                response = {
                    statusCode: 500,
                    body: failure(500, ResponseMessage.SERVER_ERROR, {
                        type: "idempotency_outcome_unknown",
                        retryable: false,
                        message:
                            "the original send outcome is unknown; the same idempotency key was not dispatched again"
                    })
                };
            } else {
                response =
                    typedErrorResponse(reason) ?? stagingUploadClientError(reason) ?? multipartClientError(reason);
                if (!response) {
                    response = {
                        statusCode: 500,
                        closeConnection: true,
                        body: createInternalErrorEnvelope(deps.logger, reason, { kind: "http-request" })
                    };
                }
            }
        } finally {
            clearTimeout(uploadTimer);
            request.raw.off("aborted", onClientAbort);
            request.raw.off("close", onClientClose);
            for (const entry of staged) {
                if (deferCleanup) {
                    // Messages reads the files after it answers; the sweeper removes them later and
                    // releases these bytes only once the folder is gone.
                    await deps.uploadGate
                        .deferReservationUntilCleanup(entry.directory.path, entry.reservation)
                        .catch(error =>
                            logSafely(() =>
                                deps.logger.warn(
                                    `restored attachment staging deferral failed; folder=retained; ${formatSafeErrorMetadata(error)}`
                                )
                            )
                        );
                    continue;
                }
                await removeSecureStagingDirectory(stagingRoot, entry.directory).catch(error =>
                    logSafely(() =>
                        deps.logger.warn(
                            `restored attachment staging cleanup failed; folder=retained; ${formatSafeErrorMetadata(error)}`
                        )
                    )
                );
                await entry.reservation.release().catch(() => {});
            }
            await releaseUploadSlot().catch(() => {});
        }
        if (!response) return reply;
        if (response.closeConnection || !request.raw.complete) reply.header("Connection", "close");
        return reply.status(response.statusCode).send(response.body);
    });
}
