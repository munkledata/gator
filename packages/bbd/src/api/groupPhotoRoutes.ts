import fs from "node:fs";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { ChatReader } from "../data/imessage/ChatReader";
import type { AttachmentStreamer } from "../data/imessage/AttachmentStreamer";
import {
    extractGroupPhotoGuid,
    GROUP_PHOTO_MAX_JPEG_BYTES,
    GROUP_PHOTO_MAX_SOURCE_BYTES,
    isExactGroupChatGuid,
    resolveGroupPhotoJpeg,
    type GroupPhotoCommandRunner
} from "../data/imessage/groupPhoto";
import { openOwnerOnlyFileSnapshotReadStream, readFileDescriptorBufferBounded } from "../core/ownerOnlyFs";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

export interface GroupPhotoRoutesDeps {
    chatReader: Pick<ChatReader, "getPropertiesBlob">;
    attachments: Pick<AttachmentStreamer, "openForRead">;
    cacheDir: string;
    auth: AuthConfig;
    /** Test seam for the sips runs; production uses the sandboxed runner. */
    renderCommand?: GroupPhotoCommandRunner;
}

const GROUP_PHOTO_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";
const GROUP_PHOTO_CACHE_CONTROL = "private, max-age=0, must-revalidate";

/** Read one attachment through its verified descriptor, bounded, then close it. */
function readAttachmentBounded(attachments: GroupPhotoRoutesDeps["attachments"], guid: string): Buffer | null {
    const opened = attachments.openForRead(guid);
    if (!opened) return null;
    try {
        if (opened.size > GROUP_PHOTO_MAX_SOURCE_BYTES) return null;
        return readFileDescriptorBufferBounded(opened.fd, GROUP_PHOTO_MAX_SOURCE_BYTES);
    } catch {
        return null;
    } finally {
        try {
            fs.closeSync(opened.fd);
        } catch {
            // The descriptor was verified and owned here; a close failure leaves nothing to serve.
        }
    }
}

/**
 * Serves a group chat's own photo as a small JPEG, the read counterpart of POST/DELETE
 * `/chat/:guid/icon`. Like the background route: raw bytes outside the JSON envelope, auth
 * failures concealed as 404, and the photo id as the ETag so the app re-downloads only when the
 * photo changes. Only exact group chats are served, and the file is read through
 * AttachmentStreamer, so it must live under the Messages Attachments folder.
 */
export function mountGroupPhotoRoutes(app: FastifyInstance, deps: GroupPhotoRoutesDeps): void {
    app.get(
        "/api/v1/chat/:guid/icon",
        {
            onSend: async (_request, reply, payload) => {
                reply.header("Content-Security-Policy", GROUP_PHOTO_CONTENT_SECURITY_POLICY);
                return payload;
            }
        },
        async (request, reply) => {
            const requestAuth = await authenticateFastifyRequest(request, deps.auth);
            if (rejectFastifyAuth(reply, requestAuth, { concealUnauthorized: true })) return reply;

            const guid = (request.params as { guid: string }).guid;
            if (!isExactGroupChatGuid(guid)) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }
            const photoGuid = extractGroupPhotoGuid(deps.chatReader.getPropertiesBlob(guid));
            if (!photoGuid) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }

            const etag = `"${photoGuid}"`;
            const inm = request.headers["if-none-match"];
            if (typeof inm === "string" && inm.split(",").some(t => t.trim().replace(/^W\//, "") === etag)) {
                return reply.status(304).header("ETag", etag).header("Cache-Control", GROUP_PHOTO_CACHE_CONTROL).send();
            }

            const resolved = await resolveGroupPhotoJpeg(
                {
                    cacheDir: deps.cacheDir,
                    photoGuid,
                    readSource: () => readAttachmentBounded(deps.attachments, photoGuid)
                },
                deps.renderCommand
            );
            if (!resolved) {
                // A photo set from this phone may still sit in the helper's staging folder rather
                // than under Attachments; treat it as not found until Messages stores its copy.
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }

            let opened: ReturnType<typeof openOwnerOnlyFileSnapshotReadStream>;
            try {
                opened = openOwnerOnlyFileSnapshotReadStream(
                    resolved.directory,
                    resolved.fileName,
                    GROUP_PHOTO_MAX_JPEG_BYTES
                );
            } catch {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }
            if (!opened) return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));

            let handedOff = false;
            try {
                reply.type("image/jpeg");
                reply.header("Content-Length", String(opened.size));
                reply.header("ETag", etag);
                reply.header("Cache-Control", GROUP_PHOTO_CACHE_CONTROL);
                reply.header("X-Content-Type-Options", "nosniff");
                reply.header("Referrer-Policy", "no-referrer");
                reply.header("Content-Security-Policy", GROUP_PHOTO_CONTENT_SECURITY_POLICY);
                if (request.method === "HEAD") {
                    return reply.send(Readable.from([], { objectMode: false }));
                }
                const response = reply.send(opened.stream);
                handedOff = true;
                return response;
            } finally {
                if (!handedOff) opened.stream.destroy();
            }
        }
    );
}
