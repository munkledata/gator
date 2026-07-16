import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import { success, failure, ResponseMessage } from "@bluebubbles/protocol";
import type { Logger } from "../core/logger";
import type { MessageSender } from "../messaging/MessageSender";
import { checkPasswordAuth, clientIpForRateLimit, isTrustedLocal } from "./auth";
import { extractCredential, extractLocalToken } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

export interface GroupIconRoutesDeps {
    sender: MessageSender;
    auth: AuthConfig;
    logger: Logger;
    /**
     * Directory to stage the uploaded image in before handing its path to the helper. MUST live
     * inside the Messages sandbox container (see {@link file://./attachmentUploadRoutes.ts}
     * `imessageStagingDir`) — the injected helper runs INSIDE sandboxed Messages and can only read
     * files under its own container, so a `/var/folders` temp is unreadable to it. Falls back to the
     * OS temp dir when unset (non-macOS / no container).
     */
    imessageStagingDir?: string;
}

/**
 * Set a group chat's photo — the multipart counterpart to the `remove-group-icon` DELETE operation.
 * The uploaded image is streamed to a temp file on disk and sent BY PATH (the sandboxed Private-API
 * helper reads it from disk via `update-group-photo`), mirroring the attachment upload route's auth
 * + multipart handling. The temp file is deleted after the ack (unlike an iMessage attachment, which
 * imagent uploads asynchronously, the helper reads the image during the call, so cleanup is safe).
 *
 * Contract (matched by the RN client's `uploadGroupIcon`):
 *   POST /api/v1/chat/:guid/icon, multipart/form-data, single file field `icon`
 *   (optional text field `name` for the on-disk filename). → `{ updated: true }` envelope.
 */
export function mountGroupIconRoute(app: FastifyInstance, deps: GroupIconRoutesDeps): void {
    app.post("/api/v1/chat/:guid/icon", async (request, reply) => {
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

        const guid = (request.params as { guid: string }).guid;
        const fields: Record<string, string> = {};
        let tmpDir: string | undefined;
        let filePath: string | undefined;
        let fileName = "icon";
        let truncated = false;

        try {
            // Consume every part in order. The client appends the `name` text field before the file,
            // so it's known by the time the file is reached; the file streams straight to disk.
            for await (const part of request.parts()) {
                if (part.type === "file") {
                    // basename() flattens a path-traversal filename before it hits the staging dir.
                    fileName = path.basename(part.filename || fields.name || "icon");
                    const stagingBase = deps.imessageStagingDir ?? os.tmpdir();
                    await fs.mkdir(stagingBase, { recursive: true }).catch(() => {});
                    tmpDir = await fs.mkdtemp(path.join(stagingBase, "gator-icon-"));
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
                    .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "image exceeds the maximum size" }));
            }
            if (!filePath) {
                return reply
                    .status(400)
                    .send(failure(400, ResponseMessage.BAD_REQUEST, { message: "no file part in upload" }));
            }

            await deps.sender.setGroupPhoto(guid, filePath);
            return reply.status(200).send(success({ updated: true }));
        } catch (e) {
            deps.logger.error("group icon upload failed", e);
            return reply
                .status(500)
                .send(failure(500, ResponseMessage.SERVER_ERROR, { message: e instanceof Error ? e.message : String(e) }));
        } finally {
            // The helper has already read the image by the time it acks, so delete the temp file now.
            if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    });
}
