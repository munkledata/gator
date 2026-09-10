import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { ChatReader } from "../data/imessage/ChatReader";
import {
    extractBackgroundChannelGuid,
    resolveBackgroundJpeg,
    TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES
} from "../data/imessage/transcriptBackground";
import { openOwnerOnlyFileSnapshotReadStream } from "../core/ownerOnlyFs";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

export interface ChatBackgroundRoutesDeps {
    chatReader: ChatReader;
    messagesDir: string;
    cacheDir: string;
    auth: AuthConfig;
}

const CHAT_BACKGROUND_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox";
const CHAT_BACKGROUND_CACHE_CONTROL = "private, max-age=0, must-revalidate";

/**
 * Serves a chat's synced "transcript background" (macOS 26 chat wallpaper) as a JPEG —
 * outside the JSON-envelope operation layer because the body is raw bytes (like the
 * attachment route). Auth routes through the SAME shared password+lockout helper, and the
 * unauthorized case collapses to 404 so it isn't a password/guid oracle (audit F8). The
 * channel GUID is the version: the response carries it as an ETag so the app can
 * conditional-GET (If-None-Match → 304) and only re-download when the background changes.
 */
export function mountChatBackgroundRoutes(app: FastifyInstance, deps: ChatBackgroundRoutesDeps): void {
    app.get(
        "/api/v1/chat/:guid/background",
        {
            // Global authentication can end the request before this handler runs. Add only CSP so
            // the successful ETag cache policy and one-time download-grant override keep authority.
            onSend: async (_request, reply, payload) => {
                reply.header("Content-Security-Policy", CHAT_BACKGROUND_CONTENT_SECURITY_POLICY);
                return payload;
            }
        },
        async (request, reply) => {
            const requestAuth = await authenticateFastifyRequest(request, deps.auth);
            if (rejectFastifyAuth(reply, requestAuth, { concealUnauthorized: true })) return reply;

            const guid = (request.params as { guid: string }).guid;
            const channelGuid = extractBackgroundChannelGuid(deps.chatReader.getPropertiesBlob(guid));
            if (!channelGuid) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }

            // The channel GUID is the content version — let the client skip the download when unchanged.
            const etag = `"${channelGuid}"`;
            const inm = request.headers["if-none-match"];
            if (typeof inm === "string" && inm.split(",").some(t => t.trim().replace(/^W\//, "") === etag)) {
                return reply
                    .status(304)
                    .header("ETag", etag)
                    .header("Cache-Control", CHAT_BACKGROUND_CACHE_CONTROL)
                    .send();
            }

            const resolved = await resolveBackgroundJpeg({
                messagesDir: deps.messagesDir,
                cacheDir: deps.cacheDir,
                channelGuid
            });
            if (!resolved) {
                // Background is set but the local asset isn't available yet (Messages fetches it
                // on receipt; an MMCS fallback can be added later). Not-found for now.
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }

            let opened: ReturnType<typeof openOwnerOnlyFileSnapshotReadStream>;
            try {
                opened = openOwnerOnlyFileSnapshotReadStream(
                    resolved.directory,
                    resolved.fileName,
                    TRANSCRIPT_BACKGROUND_MAX_JPEG_BYTES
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
                reply.header("Cache-Control", CHAT_BACKGROUND_CACHE_CONTROL);
                reply.header("X-Content-Type-Options", "nosniff");
                reply.header("Referrer-Policy", "no-referrer");
                reply.header("Content-Security-Policy", CHAT_BACKGROUND_CONTENT_SECURITY_POLICY);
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
