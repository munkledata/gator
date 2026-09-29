import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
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
import {
    assertSecureStagingDirectory,
    createSecureStagingDirectory,
    declaredUploadLength,
    identifyStagedUploadFile,
    prepareSecureStagingRoot,
    readStagedUploadFile,
    removeSecureStagingDirectory,
    renameStagedUploadFile,
    safeUploadFilename,
    stagingSweepAgeMsForUploadTimeout,
    stageUploadFile,
    stagingUploadClientError,
    sweepOldStagingDirs,
    touchSecureStagingDirectory,
    trackMultipartClosingBoundary,
    UploadConcurrencyGate,
    UploadFilenameError,
    UploadFileSizeLimitError,
    type SecureStagingDirectory,
    type SecureStagingRoot,
    type StagedUploadFile,
    type UploadStagingReservation
} from "./attachmentUploadRoutes";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import { createInternalErrorEnvelope, type AuthConfig } from "./execute";
import {
    DecodingGroupIconImageValidator,
    GroupIconImageError,
    type GroupIconImageValidator
} from "./groupIconImageValidator";

const DEFAULT_GROUP_ICON_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_GROUP_ICON_SWEEP_AGE_MS = 15 * 60 * 1000;
const GROUP_ICON_SWEEP_SAFETY_MS = 5 * 60 * 1000;
/** A group icon is one display image, not arbitrary media; 20 MiB leaves ample room for originals. */
export const GROUP_ICON_MAX_BYTES = 20 * 1024 * 1024;

class GroupIconUploadTimeoutError extends Error {
    constructor(timeoutMs: number) {
        super(`group icon upload timed out after ${timeoutMs}ms`);
        this.name = "GroupIconUploadTimeoutError";
    }
}

class GroupIconUploadAbortedError extends Error {
    constructor() {
        super("group icon upload was aborted by the client");
        this.name = "GroupIconUploadAbortedError";
    }
}

class GroupIconMultipartLimitError extends Error {
    readonly code = "BBD_MULTIPART_LIMIT";

    constructor(kind: "files" | "fields") {
        super(`multipart upload exceeds the ${kind} limit`);
        this.name = "GroupIconMultipartLimitError";
    }
}

class GroupIconRoutingFieldError extends Error {
    constructor(
        readonly type: string,
        message: string
    ) {
        super(message);
        this.name = "GroupIconRoutingFieldError";
    }
}

interface GroupIconHttpResponse {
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

function abortReason(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error("group icon upload aborted");
}

function nextWithAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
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

function multipartClientError(error: unknown): GroupIconHttpResponse | undefined {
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

/** Map image-policy failures to stable, permanent client errors without leaking decoder details. */
function imageValidationClientError(error: unknown): GroupIconHttpResponse | undefined {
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

function groupPhotoClientError(error: unknown): GroupIconHttpResponse | undefined {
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
    idempotency?: IdempotencyCache<unknown>;
    auth: AuthConfig;
    logger: Logger;
    /** Shared with attachment uploads across every public listener. */
    uploadGate?: UploadConcurrencyGate;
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
    const uploadGate = deps.uploadGate ?? new UploadConcurrencyGate();
    const configuredTimeout = deps.uploadTimeoutMs ?? DEFAULT_GROUP_ICON_UPLOAD_TIMEOUT_MS;
    const uploadTimeoutMs =
        Number.isFinite(configuredTimeout) && configuredTimeout > 0
            ? configuredTimeout
            : DEFAULT_GROUP_ICON_UPLOAD_TIMEOUT_MS;
    const configuredMaxBytes = deps.groupIconMaxBytes ?? GROUP_ICON_MAX_BYTES;
    const groupIconMaxBytes =
        Number.isSafeInteger(configuredMaxBytes) && configuredMaxBytes > 0 ? configuredMaxBytes : GROUP_ICON_MAX_BYTES;
    const imageValidator =
        deps.imageValidator ?? new DecodingGroupIconImageValidator({ maxInputBytes: groupIconMaxBytes });
    const stagingSweepAgeMs = Math.max(
        MIN_GROUP_ICON_SWEEP_AGE_MS,
        stagingSweepAgeMsForUploadTimeout(uploadTimeoutMs),
        uploadTimeoutMs + GROUP_ICON_SWEEP_SAFETY_MS
    );
    const logSafely = (level: "warn" | "error", buildMessage: () => string): void => {
        try {
            deps.logger[level](buildMessage());
        } catch {
            // Diagnostics must never own the response or resource-release path.
        }
    };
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
                    assertExistingIMessageGroupPhotoTarget(deps.chatReader, guid);
                } catch (error) {
                    const response = groupPhotoClientError(error);
                    if (!response) throw error;
                    return reply.header("Connection", "close").status(response.statusCode).send(response.body);
                }
            }
        },
        async (request, reply) => {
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
                logSafely(
                    "error",
                    () =>
                        `group-icon: staging failed; operation=prepare-root; outcome=unavailable; ${formatSafeErrorMetadata(error)}`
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
                            message: "too many uploads are already in progress"
                        })
                    );
            }

            const fields: Record<string, string> = {};
            let tmpDir: string | undefined;
            let stagedDirectory: SecureStagingDirectory | undefined;
            let filePath: string | undefined;
            let stagedFile: StagedUploadFile | undefined;
            let fileName: string;
            let truncated = false;
            let fileParts = 0;
            let fieldParts = 0;
            let deferCleanup = false;
            let stagingReservation: UploadStagingReservation | undefined;
            const uploadAbort = new AbortController();
            const onClientAbort = (): void => uploadAbort.abort(new GroupIconUploadAbortedError());
            const onClientClose = (): void => {
                if (!request.raw.complete) onClientAbort();
            };
            request.raw.once("aborted", onClientAbort);
            request.raw.once("close", onClientClose);
            const uploadTimer = setTimeout(
                () => uploadAbort.abort(new GroupIconUploadTimeoutError(uploadTimeoutMs)),
                uploadTimeoutMs
            );
            uploadTimer.unref();

            let response: GroupIconHttpResponse | undefined;
            try {
                upload: {
                    for (const prefix of ["gator-upload-", "gator-icon-"] as const) {
                        await sweepOldStagingDirs(
                            stagingBase,
                            prefix,
                            stagingSweepAgeMs,
                            async cleanedPath => await uploadGate.noteStagingPathCleaned(cleanedPath)
                        ).catch(() => {});
                    }
                    if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);
                    stagingReservation = await uploadGate.reserveStaging(
                        stagingBase,
                        declaredUploadLength(request.headers["content-length"])
                    );
                    const activeReservation = stagingReservation;
                    if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

                    // Yield one part beyond each public count limit so the route can classify it and
                    // close the connection instead of relying on the parser's unpipe behavior.
                    request.raw.pause();
                    const closingBoundary = trackMultipartClosingBoundary(request.raw, request.headers["content-type"]);
                    const parts = request.parts({ limits: { files: 2, fields: 2 } });
                    const stopParts = (): void => {
                        request.raw.pause();
                        try {
                            const stopped = parts.return?.();
                            if (stopped) void Promise.resolve(stopped).catch(() => {});
                        } catch {
                            // The client or multipart parser may already have torn the iterator down.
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
                                    throw new GroupIconMultipartLimitError("files");
                                }
                                if (part.fieldname !== "icon") {
                                    part.file.resume();
                                    throw new GroupIconRoutingFieldError(
                                        "invalid_group_photo_field",
                                        "the uploaded file field must be named icon"
                                    );
                                }
                                // basename() flattens a path-traversal filename before it hits the staging dir.
                                fileName = safeUploadFilename(part.filename, "icon");
                                if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);
                                stagedDirectory = await createSecureStagingDirectory(stagingRoot, "gator-icon-");
                                tmpDir = stagedDirectory.path;
                                await activeReservation.setStagingPath(tmpDir);
                                filePath = path.join(tmpDir, fileName);
                                const abortFile = (): void => {
                                    part.file.destroy(abortReason(uploadAbort.signal));
                                };
                                uploadAbort.signal.addEventListener("abort", abortFile, { once: true });
                                try {
                                    // Keep the parser advancing while the file is staged. Busboy can
                                    // report malformed EOF through the iterator while leaving the
                                    // individual file stream open, so forward only that rejection to
                                    // the writer. A normal next part remains ordered for this loop.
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
                                    // Keep the independent parser step observed even when an injected
                                    // writer does not consume this optional failure seam.
                                    void parserFailure.catch(() => {});
                                    stagedFile = await (deps.stageFile ?? stageUploadFile)(
                                        part.file,
                                        filePath,
                                        activeReservation,
                                        uploadAbort.signal,
                                        groupIconMaxBytes,
                                        parserFailure
                                    );
                                    stagedFile ??= await identifyStagedUploadFile(filePath);
                                    await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                                } finally {
                                    uploadAbort.signal.removeEventListener("abort", abortFile);
                                }
                                // With throwFileSizeLimit:false, busboy flags an over-limit file instead of throwing.
                                if (part.file.truncated) truncated = true;
                            } else {
                                fieldParts += 1;
                                if (fieldParts > 1) throw new GroupIconMultipartLimitError("fields");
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
                                if (fields.tempGuid !== undefined) {
                                    throw new GroupIconRoutingFieldError(
                                        "duplicate_group_photo_field",
                                        "tempGuid may only be provided once"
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
                    await activeReservation.finish();

                    // The deadline covers receipt + staging, not the retained compatibility dispatch.
                    clearTimeout(uploadTimer);
                    request.raw.off("aborted", onClientAbort);
                    request.raw.off("close", onClientClose);

                    if (truncated) {
                        response = {
                            statusCode: 400,
                            body: failure(400, ResponseMessage.BAD_REQUEST, {
                                message: "image exceeds the maximum size"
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
                    if (Object.keys(fields).join(",") !== "tempGuid") {
                        throw new GroupIconRoutingFieldError(
                            "imessage_retry_key_required",
                            "iMessage group photo upload requires a stable tempGuid"
                        );
                    }
                    const tempGuid = fields.tempGuid;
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

                    if (!stagedDirectory || !stagedFile) throw new Error("staged group icon identity is unavailable");
                    const imageBytes = await readStagedUploadFile(
                        stagingRoot,
                        stagedDirectory,
                        filePath,
                        stagedFile,
                        groupIconMaxBytes
                    );
                    const validated = await imageValidator.validate(imageBytes);
                    // Keep the compatibility path canonical: its extension agrees with the decoded
                    // bytes, not the untrusted multipart filename (e.g. JPEG bytes named `icon.svg`).
                    const canonicalPath = path.join(tmpDir!, `group-icon.${validated.extension}`);
                    if (canonicalPath !== filePath) {
                        stagedFile = await renameStagedUploadFile(
                            stagingRoot,
                            stagedDirectory,
                            filePath,
                            canonicalPath,
                            stagedFile
                        );
                        filePath = canonicalPath;
                    }
                    await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                    await identifyStagedUploadFile(filePath, stagedFile);

                    const chatGuid = (request.params as { guid: string }).guid;
                    const fingerprint = idempotencyFingerprint("set-imessage-group-photo", {
                        operation: "set",
                        chatGuid,
                        type: validated.type,
                        size: stagedFile.size,
                        sha256: stagedFile.sha256 ?? createHash("sha256").update(imageBytes).digest("hex")
                    });
                    const dispatch = async (lease: IdempotencyLease): Promise<{ viaPrivateApi: true }> => {
                        assertExistingIMessageGroupPhotoTarget(deps.chatReader, chatGuid);
                        if (!deps.groupPhoto.isConnected()) throw new IMessageGroupPhotoUnavailableError();
                        if (!stagedDirectory || !stagedFile || !filePath) {
                            throw new Error("staged group icon identity is unavailable");
                        }
                        await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                        await identifyStagedUploadFile(filePath, stagedFile);
                        await touchSecureStagingDirectory(stagingRoot, stagedDirectory, new Date());
                        await activeReservation.markDeferred();
                        lease.retainSuccessFor(IMESSAGE_GROUP_PHOTO_REPLAY_TTL_MS);
                        try {
                            const result = await deps.groupPhoto.setGroupPhoto({ chatGuid, filePath });
                            if (result.guid !== chatGuid || result.operation !== "set") {
                                throw new IMessageGroupPhotoOutcomeUnknownError();
                            }
                            deferCleanup = true;
                            await touchSecureStagingDirectory(stagingRoot, stagedDirectory, new Date()).catch(() => {});
                            return { viaPrivateApi: true as const };
                        } catch (error) {
                            if (error instanceof IMessageGroupPhotoOutcomeUnknownError) {
                                deferCleanup = true;
                                lease.retainRejection();
                            }
                            throw error;
                        }
                    };
                    await deps.idempotency!.run(tempGuid, fingerprint, dispatch);
                    response = {
                        statusCode: 200,
                        body: success({ updated: true, guid: chatGuid, operation: "set" as const })
                    };
                }
            } catch (e) {
                const reason = uploadAbort.signal.aborted ? abortReason(uploadAbort.signal) : e;
                if (reason instanceof GroupIconUploadTimeoutError) {
                    logSafely("warn", () => "group-icon: upload ended; operation=receive; outcome=timed-out");
                    response = {
                        statusCode: 503,
                        closeConnection: true,
                        body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                            type: "upload_timeout",
                            retryable: true,
                            message: reason.message
                        })
                    };
                } else if (reason instanceof GroupIconUploadAbortedError || request.raw.aborted) {
                    logSafely("warn", () => "group-icon: upload ended; operation=receive; outcome=client-aborted");
                    response = undefined;
                } else if (reason instanceof UploadFileSizeLimitError) {
                    response = {
                        statusCode: 413,
                        closeConnection: true,
                        body: failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                            type: "group_icon_too_large",
                            retryable: false,
                            message: `group icon exceeds the configured ${reason.maxBytes}-byte size limit`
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
                } else if (reason instanceof GroupIconRoutingFieldError) {
                    response = {
                        statusCode: 400,
                        closeConnection: true,
                        body: failure(400, ResponseMessage.BAD_REQUEST, {
                            type: reason.type,
                            retryable: false,
                            message: reason.message
                        })
                    };
                } else if (reason instanceof IdempotencyCacheError) {
                    response = {
                        statusCode: reason.status,
                        body: failure(
                            reason.status,
                            reason.status === 503
                                ? ResponseMessage.SERVICE_UNAVAILABLE
                                : reason.status === 409
                                  ? ResponseMessage.CONFLICT
                                  : ResponseMessage.BAD_REQUEST,
                            { type: reason.type, retryable: reason.status === 503, message: reason.message }
                        )
                    };
                } else if (reason instanceof IdempotencyOutcomeUnknownError) {
                    response = groupPhotoClientError(new IMessageGroupPhotoOutcomeUnknownError());
                } else {
                    response =
                        groupPhotoClientError(reason) ??
                        imageValidationClientError(reason) ??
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
                clearTimeout(uploadTimer);
                request.raw.off("aborted", onClientAbort);
                request.raw.off("close", onClientClose);
                let stagingCleaned = !tmpDir;
                if (tmpDir && stagedDirectory && !deferCleanup) {
                    try {
                        await removeSecureStagingDirectory(stagingRoot, stagedDirectory);
                        stagingCleaned = true;
                    } catch (error) {
                        try {
                            await assertSecureStagingDirectory(stagingRoot, stagedDirectory);
                            logSafely(
                                "warn",
                                () =>
                                    `group-icon: cleanup failed; operation=remove-staging; outcome=retained; ${formatSafeErrorMetadata(error)}`
                            );
                        } catch (checkError) {
                            if (
                                typeof checkError === "object" &&
                                checkError !== null &&
                                "code" in checkError &&
                                checkError.code === "ENOENT"
                            ) {
                                // Another cleanup path already removed the staging directory.
                                stagingCleaned = true;
                            } else {
                                logSafely(
                                    "warn",
                                    () =>
                                        `group-icon: cleanup failed; operation=verify-staging; outcome=unknown; ${formatSafeErrorMetadata(checkError)}`
                                );
                            }
                        }
                    }
                }
                if (stagingReservation) {
                    if (stagingCleaned || !deferCleanup) {
                        await stagingReservation
                            .release()
                            .catch(error =>
                                logSafely(
                                    "warn",
                                    () =>
                                        `group-icon: cleanup failed; operation=release-manifest; outcome=reconcile-later; ${formatSafeErrorMetadata(error)}`
                                )
                            );
                    } else if (tmpDir) {
                        await uploadGate
                            .deferReservationUntilCleanup(tmpDir, stagingReservation)
                            .catch(error =>
                                logSafely(
                                    "warn",
                                    () =>
                                        `group-icon: cleanup failed; operation=defer-manifest; outcome=reconcile-later; ${formatSafeErrorMetadata(error)}`
                                )
                            );
                    }
                }
                await releaseUploadSlot().catch(error =>
                    logSafely(
                        "warn",
                        () =>
                            `group-icon: cleanup failed; operation=release-slot; outcome=reconcile-later; ${formatSafeErrorMetadata(error)}`
                    )
                );
            }

            // Cleanup and slot release must be observable before the caller can retry.
            if (!response) return reply;
            if (response.closeConnection || !request.raw.complete) reply.header("Connection", "close");
            return reply.status(response.statusCode).send(response.body);
        }
    );
}
