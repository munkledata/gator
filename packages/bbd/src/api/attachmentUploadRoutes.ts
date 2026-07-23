import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import type { IdempotencyCache } from "../messaging/IdempotencyCache";
import type { MessageSender, SendResult } from "../messaging/MessageSender";
import { isRetryableRcsSendError, rcsSendErrorCode, type RcsSender } from "../rcs/RcsSender";
import { isRcsChatGuid, rcsConversationIdFromGuid } from "../rcs/rcsMapping";
import { checkPasswordAuth, clientIpForRateLimit, isTrustedLocal } from "./auth";
import { extractCredential, extractLocalToken } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

/**
 * Remove staging subdirs older than `maxAgeMs`. Used instead of deleting a just-uploaded file in a
 * `finally`, because for iMessage the helper hands the path to imagent which reads + uploads it to
 * MMCS ASYNCHRONOUSLY, AFTER our HTTP response is sent — so the file must outlive the request.
 * Orphans (from that async window, or a crash) are swept on the next upload.
 */
async function sweepOldStagingDirs(dir: string, maxAgeMs: number): Promise<void> {
    let entries: string[];
    try {
        entries = await fs.readdir(dir);
    } catch {
        return; // dir doesn't exist yet
    }
    const now = Date.now();
    await Promise.all(
        entries
            .filter((n) => n.startsWith("gator-upload-"))
            .map(async (n) => {
                const p = path.join(dir, n);
                try {
                    const st = await fs.stat(p);
                    if (now - st.mtimeMs > maxAgeMs) await fs.rm(p, { recursive: true, force: true });
                } catch {
                    /* ignore */
                }
            })
    );
}

/**
 * Hard per-file cap for RCS media, matching Google's ~100 MB platform limit. Checked BEFORE the
 * whole-file base64 read: without it an oversized upload was buffered into memory (base64 ≈
 * +33%) only to die at the sidecar's JSON body cap with an opaque "invalid JSON body" → 500 —
 * and a multi-GB video (the multipart limit is 2 GiB, sized for iMessage) was an OOM risk.
 * A clean 413 tells the client this is permanent: retrying the same file cannot succeed.
 */
export const RCS_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

export interface AttachmentUploadDeps {
    sender: MessageSender;
    rcsSender: RcsSender | null;
    /** True only when the RCS bridge is enabled AND a sender is wired (mirrors the action ops). */
    rcsActive: () => boolean;
    /**
     * Live "is the sidecar child process up" probe (`RcsSidecarService.isRunning`). Checked
     * before dialing the sidecar so an upload during a supervisor-restart window fails FAST
     * with a 503 (retryable) instead of an ECONNREFUSED 500. Optional (tests / dev wiring).
     */
    rcsReady?: () => boolean;
    /** Override of {@link RCS_MEDIA_MAX_BYTES} for tests; production leaves it unset. */
    rcsMediaMaxBytes?: number;
    /**
     * Report a FAILED async RCS media send back to the app as `message-send-error`, keyed by the
     * given `tempGuid`. Called by the immediate-ack path below when the backgrounded send rejects,
     * so a genuine failure still reaches the bubble even though we already replied 200. Optional so
     * tests / non-RCS setups can omit it (then the tempGuid-present branch stays synchronous).
     */
    onRcsSendError?: (tempGuid: string, chatGuid: string, errorCode: number, retryable?: boolean) => void;
    /**
     * Dedup cache keyed by the client `tempGuid` (share the action ops' instance). The app's
     * outgoing-queue retries an upload under the SAME tempGuid — if the first attempt actually
     * dispatched but its ack was lost (proxy 502 mid-response), the retry must replay the ack,
     * not upload the picture to the recipient a second time.
     */
    idempotency?: IdempotencyCache<SendResult>;
    auth: AuthConfig;
    logger: Logger;
    /**
     * Directory to stage the uploaded file in before handing its path to the helper. MUST live
     * inside the Messages sandbox container (e.g. `<container>/Library/Application Support/
     * bluebubbles-helper/uploads`) — the injected helper runs INSIDE sandboxed Messages and can
     * only read files under its own container, so a file in the daemon's `/var/folders` temp is
     * unreadable to it and the helper's copy into the attachment store fails with a permission
     * error. Falls back to the OS temp dir when unset (non-macOS / no container).
     */
    imessageStagingDir?: string;
}

/**
 * Streamed attachment upload — the multipart counterpart to the base64 JSON `send-attachment`
 * operation. The uploaded file is piped straight to a temp file on disk and then sent BY PATH
 * (iMessage) or base64-relayed to the RCS sidecar, so a large video is NEVER buffered in memory
 * as base64. This restores original BlueBubbles' ability to send large (100s of MB) files, which
 * the base64-in-JSON rewrite had capped at whatever fit in RAM (and tripped Fastify's body limit,
 * surfacing as HTTP 413). Auth routes through the SAME password + lockout helper the operations
 * use, so this route is brute-force-throttled too.
 */
export function mountAttachmentUploadRoute(app: FastifyInstance, deps: AttachmentUploadDeps): void {
    app.post("/api/v1/message/attachment/upload", async (request, reply) => {
        // Same auth as the JSON operations: the trusted local UI (x-bbd-local-auth) skips the password.
        const trusted = isTrustedLocal(extractLocalToken(request), deps.auth.localToken);
        if (!trusted) {
            const result = checkPasswordAuth(
                extractCredential(request),
                deps.auth.password,
                clientIpForRateLimit(request.ip, request.headers["x-forwarded-for"]),
                deps.auth.rateLimiter
            );
            if (result === "locked") {
                return reply
                    .status(403)
                    .send(failure(403, ResponseMessage.FORBIDDEN, { type: "rate_limit", message: "too many failed attempts" }));
            }
            if (result === "unauthorized") {
                return reply.status(401).send(failure(401, ResponseMessage.UNAUTHORIZED));
            }
        }

        if (!request.isMultipart()) {
            return reply
                .status(400)
                .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "expected multipart/form-data" }));
        }

        const fields: Record<string, string> = {};
        let tmpDir: string | undefined;
        let filePath: string | undefined;
        let fileName = "attachment";
        let mimeType = "application/octet-stream";
        let truncated = false;
        // For an iMessage send we must NOT delete the staging file in `finally` — imagent uploads it
        // asynchronously after we respond. Set when we hand the path to the helper; the sweep cleans it.
        let deferCleanup = false;

        // Clean up staging dirs from prior sends (their async upload has long since finished).
        if (deps.imessageStagingDir) {
            await sweepOldStagingDirs(deps.imessageStagingDir, 15 * 60 * 1000).catch(() => {});
        }

        try {
            // Consume every part in order. The client appends text fields BEFORE the file, so by the
            // time we finish the loop all fields are known; the file is streamed to disk when reached.
            for await (const part of request.parts()) {
                if (part.type === "file") {
                    fileName = path.basename(part.filename || fields.name || "attachment");
                    mimeType = part.mimetype || mimeType;
                    // Stage inside the Messages container so the sandboxed helper can read it (see
                    // imessageStagingDir doc); ensure the dir exists first (it may not on a fresh boot).
                    const stagingBase = deps.imessageStagingDir ?? os.tmpdir();
                    await fs.mkdir(stagingBase, { recursive: true }).catch(() => {});
                    tmpDir = await fs.mkdtemp(path.join(stagingBase, "gator-upload-"));
                    filePath = path.join(tmpDir, fileName);
                    await pipeline(part.file, createWriteStream(filePath));
                    // With throwFileSizeLimit:false, busboy flags an over-limit file instead of throwing.
                    if (part.file.truncated) truncated = true;
                } else {
                    fields[part.fieldname] = String(part.value);
                }
            }

            if (truncated) {
                return reply
                    .status(400)
                    .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "attachment exceeds the maximum size" }));
            }
            if (!filePath) {
                return reply
                    .status(400)
                    .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "no file part in upload" }));
            }
            const chatGuid = fields.chatGuid;
            if (!chatGuid) {
                return reply
                    .status(400)
                    .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "missing chatGuid" }));
            }
            const tempGuid = fields.tempGuid || undefined;
            const subject = fields.subject || undefined;
            const name = fields.name ? path.basename(fields.name) : fileName;

            // Pre-flights for an RCS-routed upload (an RCS;-; guid can never fall through to
            // iMessage, so fail fast and specifically rather than deep in the dispatch):
            if (deps.rcsActive() && isRcsChatGuid(chatGuid)) {
                // No wired sender can never dispatch (config drift).
                if (!deps.rcsSender) {
                    return reply
                        .status(500)
                        .send(failure(500, ResponseMessage.SERVER_ERROR, { message: "RCS bridge unavailable" }));
                }
                // Sidecar child down/restarting → typed 503 the client may retry shortly,
                // instead of the ECONNREFUSED "fetch failed" 500 it used to surface as.
                if (deps.rcsReady && !deps.rcsReady()) {
                    return reply.status(503).send(
                        failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
                            type: "bridge_unavailable",
                            retryable: true,
                            message: "the RCS bridge is restarting — retry shortly"
                        })
                    );
                }
                // Over Google's media limit → permanent 413 BEFORE the whole-file base64 read
                // (memory guard + an honest "don't retry this file" signal).
                const mediaCap = deps.rcsMediaMaxBytes ?? RCS_MEDIA_MAX_BYTES;
                const { size } = await fs.stat(filePath);
                if (size > mediaCap) {
                    return reply.status(413).send(
                        failure(413, ResponseMessage.PAYLOAD_TOO_LARGE, {
                            type: "media_too_large",
                            retryable: false,
                            message: `RCS media is limited to ${Math.floor(mediaCap / (1024 * 1024))} MB (this file is ${Math.ceil(size / (1024 * 1024))} MB)`
                        })
                    );
                }
            }

            const uploadedPath = filePath;
            const dispatch = async (): Promise<SendResult> => {
                // RCS branch: the sidecar wants base64. RCS media caps ~100MB (Google's limit), so
                // reading it into memory here is bounded and acceptable; large videos only go to iMessage.
                if (deps.rcsActive() && isRcsChatGuid(chatGuid) && deps.rcsSender) {
                    const dataBase64 = (await fs.readFile(uploadedPath)).toString("base64");
                    const rcsSender = deps.rcsSender;
                    const convId = rcsConversationIdFromGuid(chatGuid);

                    // Immediate-ack: when the app gave us a tempGuid to correlate on AND we have a
                    // failure channel, ack NOW and relay to Google in the BACKGROUND. This stops the
                    // app's upload request from being held open for the whole (slow) media relay — the
                    // race that made a still-succeeding photo surface as "connection refused" while it
                    // actually went through. A send-phase failure is reported back via onRcsSendError →
                    // `message-send-error` (matched to the optimistic bubble by tempGuid). The bytes are
                    // already in `dataBase64` (memory), so the temp file may be swept immediately.
                    if (tempGuid && deps.onRcsSendError) {
                        const onErr = deps.onRcsSendError;
                        void rcsSender
                            .sendMedia(convId, subject ?? "", name, mimeType, dataBase64, tempGuid)
                            .catch((err: unknown) => {
                                deps.logger.warn(
                                    `rcs send-media (background) failed for ${tempGuid}: ${err instanceof Error ? err.message : String(err)}`
                                );
                                // The cached ack is a synthetic success minted BEFORE this failure —
                                // evict it so the app's same-tempGuid retry re-dispatches instead of
                                // replaying the lie for the whole TTL.
                                deps.idempotency?.evict(tempGuid);
                                // Send-phase failure (nothing reached Google): transport/bridge-class
                                // failures are flagged retryable for the app's auto-re-enqueue.
                                onErr(tempGuid, chatGuid, rcsSendErrorCode(err), isRetryableRcsSendError(err));
                            });
                        return { guid: tempGuid, viaPrivateApi: false };
                    }

                    // No tempGuid (or no failure channel): stay synchronous so a failure still 500s.
                    const outcome = await rcsSender.sendMedia(convId, subject ?? "", name, mimeType, dataBase64, tempGuid);
                    return { guid: outcome.tmpID, viaPrivateApi: false };
                }

                // iMessage: send straight from the on-disk temp file — no base64, no in-memory copy.
                // Defer cleanup: imagent reads this file to upload to MMCS AFTER the helper acks.
                deferCleanup = true;
                return deps.sender.sendAttachmentFile({ chatGuid, filePath: uploadedPath, name, subject, tempGuid });
            };

            // Dedup a retried upload by tempGuid: a retry whose FIRST attempt dispatched but lost
            // its ack replays that ack (no duplicate picture); a replay skips dispatch entirely, so
            // this request's freshly-staged temp file is simply swept by `finally` (deferCleanup
            // stays false on the replay path).
            const result =
                tempGuid && deps.idempotency ? await deps.idempotency.run(tempGuid, dispatch) : await dispatch();
            return reply.status(200).send(success(result));
        } catch (e) {
            deps.logger.error("attachment upload failed", e);
            return reply
                .status(500)
                .send(failure(500, ResponseMessage.SERVER_ERROR, { message: e instanceof Error ? e.message : String(e) }));
        } finally {
            // RCS (base64-read) and error paths clean up immediately; the iMessage path defers to the
            // sweep so imagent's async MMCS upload can still read the file after we respond.
            if (tmpDir && !deferCleanup) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    });
}
