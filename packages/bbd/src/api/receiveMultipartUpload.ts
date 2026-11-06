/**
 * The one multipart receiver behind the three upload routes: the streamed attachment, the multi-file
 * iMessage send and the group icon. It owns what those routes used to repeat: the staging root and
 * the upload slot, the request-time sweep, the Content-Length reservation, the part loop with its
 * malformed-EOF and abort handling, the body deadline, the shared error envelopes and the cleanup of
 * the staged folder. A route configures the parser limits, its field rules, how a file part is
 * admitted and what to do once every part is on disk.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import { IdempotencyCacheError, IdempotencyOutcomeUnknownError } from "../messaging/IdempotencyCache";
import { createInternalErrorEnvelope } from "./execute";
import {
    abortReason,
    declaredUploadLength,
    multipartClientError,
    nextWithAbort,
    trackMultipartClosingBoundary,
    UploadFilenameError,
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
    createSecureStagingDirectory,
    prepareSecureStagingRoot,
    removeSecureStagingDirectory,
    sweepOldStagingDirs,
    touchStagingDirectory,
    type SecureStagingDirectory,
    type SecureStagingRoot,
    type StagedUploadFile,
    type StagingPrefix
} from "./uploadStagingFs";

export class UploadTimeoutError extends Error {
    constructor(subject: string, timeoutMs: number) {
        super(`${subject} upload timed out after ${timeoutMs}ms`);
        this.name = "UploadTimeoutError";
    }
}

export class UploadAbortedError extends Error {
    constructor(subject: string) {
        super(`${subject} upload was aborted by the client`);
        this.name = "UploadAbortedError";
    }
}

/** One part beyond a route's public count limit; multipartClientError turns it into a closed 413. */
export class MultipartLimitError extends Error {
    readonly code = "BBD_MULTIPART_LIMIT";

    constructor(kind: "files" | "fields") {
        super(`multipart upload exceeds the ${kind} limit`);
        this.name = "MultipartLimitError";
    }
}

export interface MultipartFieldPart {
    readonly fieldname: string;
    readonly value: string;
    /** The value reached the per-field size limit and was cut. */
    readonly valueTruncated: boolean;
}

export interface MultipartFilePart {
    readonly fieldname: string;
    readonly filename: string;
    readonly mimetype: string;
}

export interface StagedUploadPart {
    readonly fileName: string;
    readonly filePath: string;
    readonly mimeType: string;
    readonly file: StagedUploadFile;
    /** The byte cap the route admitted this file with. */
    readonly maxBytes: number;
    /** The multipart plugin cut the file at its global size limit (throwFileSizeLimit: false). */
    readonly truncated: boolean;
}

/** What a route sees while parts arrive. */
export interface MultipartUploadState {
    readonly fields: Record<string, string>;
    /** Files already on disk, in order. */
    readonly files: StagedUploadPart[];
    /** Field and file parts seen so far, the current one included. */
    fieldParts: number;
    fileParts: number;
}

export interface FileAdmission {
    fileName: string;
    maxBytes: number;
}

/** The staged upload a route dispatches, with the handles that settle the folder's fate. */
export interface ReceivedUpload extends MultipartUploadState {
    readonly stagingRoot: SecureStagingRoot;
    /** The upload's one folder; absent when no file part arrived. */
    readonly directory: SecureStagingDirectory | undefined;
    /** Return the upload slot before a long wait so other uploads are not held up; idempotent. */
    releaseSlot(): Promise<void>;
    /** Restart the folder's retention clock: right before a handoff, and again once it succeeded. */
    touch(): Promise<void>;
    /** Messages reads the folder after the response: keep it, bytes reserved, for the age-based sweep. */
    keep(): void;
    /** Clean up only after this settles, because a reader still holds the staged file. */
    cleanupAfter(barrier: Promise<unknown>): void;
    /** Answer now and clean up in the background once this settles: the reader outlives the request. */
    detachCleanup(barrier: Promise<unknown>): void;
}

export interface ReceiveMultipartUploadOptions {
    request: FastifyRequest;
    reply: FastifyReply;
    /** Wording for logs and the timeout message: "attachment", "restored attachment" or "group icon". */
    subject: string;
    /** Folder name prefix. The request-time sweep reclaims both prefixes, since they share one quota. */
    prefix: StagingPrefix;
    /** Exact Messages-container staging directory; the OS temp dir when unset (non-macOS / no container). */
    stagingDirectory: string | undefined;
    uploadGate: UploadConcurrencyGate;
    /** Wall-clock budget for receiving and staging the body, not for dispatch. */
    uploadTimeoutMs: number | undefined;
    logger: Logger;
    /** The answer for an unusable staging root; 503 staging_check_failed when unset. */
    stagingUnavailable?: UploadHttpResponse;
    /** The route's public counts; the parser is asked for one more so the route can classify the excess. */
    limits: { files: number; fields: number; fieldSize?: number };
    /** Injectable writer seam for deterministic tests. */
    stageFile?: (...args: Parameters<typeof stageUploadFile>) => Promise<StagedUploadFile | void>;
    /** Every field part, in order; throw to refuse. The value is recorded after this returns. */
    onField(part: MultipartFieldPart, upload: MultipartUploadState): void;
    /** A file part is starting. Return its name and byte cap, or a refusal that ends the request. */
    admit(part: MultipartFilePart, upload: MultipartUploadState): FileAdmission | { response: UploadHttpResponse };
    /** Every part is on disk and the body deadline is off: validate the whole upload and dispatch it. */
    dispatch(upload: ReceivedUpload): Promise<UploadHttpResponse>;
    /** Route-specific error envelopes, tried before the shared ones. */
    clientError?(
        reason: unknown,
        upload: ReceivedUpload
    ): Promise<UploadHttpResponse | undefined> | UploadHttpResponse | undefined;
}

/** Envelopes for the failures every upload route shares. */
function sharedClientError(reason: unknown): UploadHttpResponse | undefined {
    if (reason instanceof UploadFilenameError) {
        return {
            statusCode: 400,
            closeConnection: true,
            body: failure(400, ResponseMessage.BAD_REQUEST, {
                type: "invalid_filename",
                retryable: false,
                message: reason.message
            })
        };
    }
    if (reason instanceof IdempotencyCacheError) {
        const retryable = reason.status === 503;
        const message = retryable
            ? ResponseMessage.SERVICE_UNAVAILABLE
            : reason.status === 409
              ? ResponseMessage.CONFLICT
              : ResponseMessage.BAD_REQUEST;
        return {
            statusCode: reason.status,
            body: failure(reason.status, message, { type: reason.type, retryable, message: reason.message })
        };
    }
    if (reason instanceof IdempotencyOutcomeUnknownError) {
        // Fixed wire values: a thrown subclass may replace its own public-looking fields at runtime.
        return {
            statusCode: 500,
            body: failure(500, ResponseMessage.SERVER_ERROR, {
                type: "idempotency_outcome_unknown",
                retryable: false,
                message: "the original send outcome is unknown; the same idempotency key was not dispatched again"
            })
        };
    }
    return stagingUploadClientError(reason) ?? multipartClientError(reason);
}

export async function receiveMultipartUpload(options: ReceiveMultipartUploadOptions): Promise<FastifyReply> {
    const { request, reply, subject, uploadGate, logger } = options;
    if (!request.isMultipart()) {
        return reply
            .header("Connection", "close")
            .status(400)
            .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "expected multipart/form-data" }));
    }

    let stagingRoot: SecureStagingRoot;
    try {
        stagingRoot = await prepareSecureStagingRoot(options.stagingDirectory ?? os.tmpdir());
    } catch (error) {
        logSafely(() => logger.error(`${subject} staging initialization failed; ${formatSafeErrorMetadata(error)}`));
        const unavailable = options.stagingUnavailable ?? {
            statusCode: 503,
            body: failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                type: "staging_check_failed",
                retryable: true,
                message: "upload staging directory is unavailable"
            })
        };
        return reply.header("Connection", "close").status(unavailable.statusCode).send(unavailable.body);
    }
    let releaseUploadSlot: (() => Promise<void>) | null;
    try {
        releaseUploadSlot = await uploadGate.tryAcquire(stagingRoot.path);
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
                    message: `too many ${subject} uploads are already in progress`
                })
            );
    }

    const configuredTimeout = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    const uploadTimeoutMs =
        Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_UPLOAD_TIMEOUT_MS;
    // A folder's mtime does not advance while bytes are written inside its file. Never let a
    // concurrent request's sweep remove a still-active upload before its deadline.
    const stagingSweepAgeMs = stagingSweepAgeMsForUploadTimeout(uploadTimeoutMs);

    // Returned once: early by a route before a long wait, otherwise in `finally`.
    let pendingSlotRelease: (() => Promise<void>) | null = releaseUploadSlot;
    const releaseSlot = async (): Promise<void> => {
        const release = pendingSlotRelease;
        pendingSlotRelease = null;
        if (!release) return;
        await release().catch(error =>
            logSafely(() => logger.warn(`${subject} upload slot release failed; ${formatSafeErrorMetadata(error)}`))
        );
    };

    const fields: Record<string, string> = {};
    const files: StagedUploadPart[] = [];
    let directory: SecureStagingDirectory | undefined;
    let reservation: UploadStagingReservation | undefined;
    // Only a handoff that succeeded, or whose outcome is unknown, may outlive `finally`: Messages
    // reads the folder after the response, so the age-based sweep removes it later.
    let keep = false;
    let cleanupBarrier: Promise<unknown> | undefined;
    let cleanupDetached = false;
    const upload: ReceivedUpload = {
        fields,
        files,
        fieldParts: 0,
        fileParts: 0,
        stagingRoot,
        get directory(): SecureStagingDirectory | undefined {
            return directory;
        },
        releaseSlot,
        async touch(): Promise<void> {
            if (!directory) throw new Error("no staged folder to touch");
            await touchStagingDirectory(directory, new Date());
        },
        keep(): void {
            keep = true;
        },
        cleanupAfter(barrier): void {
            cleanupBarrier = barrier;
        },
        detachCleanup(barrier): void {
            cleanupBarrier = barrier;
            cleanupDetached = true;
        }
    };

    const uploadAbort = new AbortController();
    const onClientAbort = (): void => uploadAbort.abort(new UploadAbortedError(subject));
    // Node normally emits `aborted` for an incomplete request, but `close` is the definitive
    // transport signal. The completeness check prevents a normal post-body close from
    // cancelling downstream dispatch.
    const onClientClose = (): void => {
        if (!request.raw.complete) onClientAbort();
    };
    request.raw.once("aborted", onClientAbort);
    request.raw.once("close", onClientClose);
    const uploadTimer = setTimeout(
        () => uploadAbort.abort(new UploadTimeoutError(subject, uploadTimeoutMs)),
        uploadTimeoutMs
    );
    uploadTimer.unref();
    const stopWatchingTheBody = (): void => {
        clearTimeout(uploadTimer);
        request.raw.off("aborted", onClientAbort);
        request.raw.off("close", onClientClose);
    };

    /** Consume every part in order, staging each admitted file. Returns a refusal that ends the request. */
    const receiveParts = async (): Promise<UploadHttpResponse | undefined> => {
        const signal = uploadAbort.signal;
        // Ask the parser to yield one item beyond each public count limit so the route can classify
        // the excess itself. The plugin's exact-limit event can otherwise leave its async iterator
        // pending after it unpipes an unread request body.
        request.raw.pause();
        const closingBoundary = trackMultipartClosingBoundary(request.raw, request.headers["content-type"]);
        const parts = request.parts({
            limits: {
                files: options.limits.files + 1,
                fields: options.limits.fields + 1,
                ...(options.limits.fieldSize === undefined ? {} : { fieldSize: options.limits.fieldSize })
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
        signal.addEventListener("abort", stopParts, { once: true });
        let partsCompleted = false;
        let pendingNext: ReturnType<typeof parts.next> | undefined;
        try {
            while (true) {
                const next = await (pendingNext ?? nextWithAbort(parts, signal));
                pendingNext = undefined;
                if (next.done) break;
                const part = next.value;
                if (part.type !== "file") {
                    upload.fieldParts += 1;
                    const value = String(part.value);
                    options.onField({ fieldname: part.fieldname, value, valueTruncated: part.valueTruncated }, upload);
                    fields[part.fieldname] = value;
                    continue;
                }
                upload.fileParts += 1;
                let admission: FileAdmission | { response: UploadHttpResponse };
                try {
                    admission = options.admit(
                        { fieldname: part.fieldname, filename: part.filename, mimetype: part.mimetype },
                        upload
                    );
                } catch (error) {
                    part.file.resume();
                    throw error;
                }
                if ("response" in admission) {
                    part.file.resume();
                    return { ...admission.response, closeConnection: true };
                }
                if (signal.aborted) throw abortReason(signal);
                // Content-Length covers multipart framing as well as the files, so it is a safe
                // conservative reservation; `finish()` shrinks it to the bytes actually staged.
                reservation ??= await uploadGate.reserveStaging(
                    stagingRoot.path,
                    declaredUploadLength(request.headers["content-length"])
                );
                directory ??= await createSecureStagingDirectory(stagingRoot, options.prefix);
                const filePath = path.join(directory.path, admission.fileName);
                const abortFile = (): void => {
                    part.file.destroy(abortReason(signal));
                };
                signal.addEventListener("abort", abortFile, { once: true });
                try {
                    // Keep exactly one ordered parser step in flight. Its rejection is the only reliable
                    // malformed-EOF signal while Busboy leaves this file stream open; a normal next part
                    // stays stashed for the loop. A direct pipeline could wait forever on malformed EOF.
                    pendingNext = nextWithAbort(parts, signal);
                    const parserFailure = pendingNext.then<never>(
                        nextPart => {
                            // Fastify destroys the current file before converting its internal
                            // unexpected-EOF error into iterator completion. A valid boundary can also
                            // complete the iterator before a backpressured writer observes `end`, but
                            // does not destroy that still-readable file.
                            if (nextPart.done && part.file.destroyed && !part.file.readableEnded) {
                                throw new Error("Premature close while parsing multipart file");
                            }
                            return new Promise<never>(() => {});
                        },
                        error => {
                            throw error;
                        }
                    );
                    // A test writer may ignore the optional parser-failure seam. Keep that step observed
                    // so a local writer failure cannot also surface as an unhandled rejection later.
                    void parserFailure.catch(() => {});
                    const staged = await (options.stageFile ?? stageUploadFile)(
                        part.file,
                        filePath,
                        reservation,
                        signal,
                        admission.maxBytes,
                        parserFailure
                    );
                    files.push({
                        fileName: admission.fileName,
                        filePath,
                        mimeType: part.mimetype || "application/octet-stream",
                        file: staged ?? { size: (await fs.stat(filePath)).size },
                        maxBytes: admission.maxBytes,
                        // With throwFileSizeLimit:false, busboy flags an over-limit file instead of throwing.
                        truncated: part.file.truncated
                    });
                } finally {
                    signal.removeEventListener("abort", abortFile);
                }
            }
            closingBoundary.assertComplete();
            partsCompleted = true;
            return undefined;
        } finally {
            if (!partsCompleted) stopParts();
            signal.removeEventListener("abort", stopParts);
            closingBoundary.stop();
        }
    };

    let response: UploadHttpResponse | undefined;
    try {
        // The byte budget is shared by both prefixes, so any route reclaims old folders of either kind.
        for (const prefix of ["gator-upload-", "gator-icon-"] as const) {
            await sweepOldStagingDirs(
                stagingRoot.path,
                prefix,
                stagingSweepAgeMs,
                async cleanedPath => await uploadGate.noteStagingPathCleaned(cleanedPath)
            ).catch(() => {});
        }
        if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);

        response = await receiveParts();
        if (!response) {
            await reservation?.finish();
            if (uploadAbort.signal.aborted) throw abortReason(uploadAbort.signal);
            // The deadline bounds body receipt and disk staging, not dispatch, whose transports have
            // their own timeouts.
            stopWatchingTheBody();
            response = await options.dispatch(upload);
        }
    } catch (e) {
        const reason = uploadAbort.signal.aborted ? abortReason(uploadAbort.signal) : e;
        response = await options.clientError?.(reason, upload);
        if (response) {
            // The route answered.
        } else if (reason instanceof UploadTimeoutError) {
            logSafely(() => logger.warn(`${subject} upload timed out`));
            // The body is deliberately no longer consumed; close this connection after the 503 so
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
            logSafely(() => logger.warn(`${subject} upload aborted by the client`));
            // The peer is gone, so there is no response to preserve; `finally` still removes the
            // partial folder and returns the slot.
            response = undefined;
        } else {
            response = sharedClientError(reason) ?? {
                statusCode: 500,
                closeConnection: true,
                body: createInternalErrorEnvelope(logger, reason, { kind: "http-request" })
            };
        }
    } finally {
        stopWatchingTheBody();
        const cleanup = async (): Promise<void> => {
            if (directory && !keep) {
                try {
                    await removeSecureStagingDirectory(stagingRoot, directory);
                } catch (error) {
                    // The folder waits for the age-based sweep; its bytes are released below.
                    logSafely(() =>
                        logger.warn(
                            `${subject} staging cleanup failed; folder=retained; ${formatSafeErrorMetadata(error)}`
                        )
                    );
                }
            }
            if (!reservation) return;
            if (keep && directory) {
                // Messages consumes the folder after its ack; the sweep gives these bytes back once it
                // is done with the folder.
                await uploadGate
                    .deferReservationUntilCleanup(directory.path, reservation)
                    .catch(error =>
                        logSafely(() =>
                            logger.warn(
                                `${subject} staging deferral failed; folder=retained; ${formatSafeErrorMetadata(error)}`
                            )
                        )
                    );
            } else {
                await reservation
                    .release()
                    .catch(error =>
                        logSafely(() =>
                            logger.warn(
                                `${subject} staging reservation release failed; ${formatSafeErrorMetadata(error)}`
                            )
                        )
                    );
            }
        };
        if (cleanupDetached && cleanupBarrier) {
            // The reader outlives this request: answer now and clean up once it is done with the file.
            void cleanupBarrier.then(cleanup, cleanup);
        } else {
            if (cleanupBarrier) await cleanupBarrier.catch(() => {});
            await cleanup();
        }
        await releaseSlot();
    }

    if (!response) return reply;
    if (response.closeConnection || !request.raw.complete) reply.header("Connection", "close");
    return reply.status(response.statusCode).send(response.body);
}
