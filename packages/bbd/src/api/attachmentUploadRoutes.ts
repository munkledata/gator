import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import type { MessageSender } from "../messaging/MessageSender";
import type { RcsSender } from "../rcs/RcsSender";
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

export interface AttachmentUploadDeps {
    sender: MessageSender;
    rcsSender: RcsSender | null;
    /** True only when the RCS bridge is enabled AND a sender is wired (mirrors the action ops). */
    rcsActive: () => boolean;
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

            // RCS branch: the sidecar wants base64. RCS media caps ~100MB (Google's limit), so
            // reading it into memory here is bounded and acceptable; large videos only go to iMessage.
            if (deps.rcsActive() && isRcsChatGuid(chatGuid)) {
                if (!deps.rcsSender) {
                    return reply
                        .status(500)
                        .send(failure(500, ResponseMessage.SERVER_ERROR, { message: "RCS bridge unavailable" }));
                }
                const dataBase64 = (await fs.readFile(filePath)).toString("base64");
                const outcome = await deps.rcsSender.sendMedia(
                    rcsConversationIdFromGuid(chatGuid),
                    subject ?? "",
                    name,
                    mimeType,
                    dataBase64,
                    tempGuid
                );
                return reply.status(200).send(success({ guid: outcome.tmpID, viaPrivateApi: false }));
            }

            // iMessage: send straight from the on-disk temp file — no base64, no in-memory copy.
            // Defer cleanup: imagent reads this file to upload to MMCS AFTER the helper acks.
            deferCleanup = true;
            const result = await deps.sender.sendAttachmentFile({ chatGuid, filePath, name, subject, tempGuid });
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
