import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { ChatReader } from "../data/imessage/ChatReader";
import { extractBackgroundChannelGuid, resolveBackgroundJpeg } from "../data/imessage/transcriptBackground";
import { checkPasswordAuth, clientIpForRateLimit, isTrustedLocal } from "./auth";
import { extractCredential, extractLocalToken } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

export interface ChatBackgroundRoutesDeps {
    chatReader: ChatReader;
    messagesDir: string;
    cacheDir: string;
    auth: AuthConfig;
}

/**
 * Serves a chat's synced "transcript background" (macOS 26 chat wallpaper) as a JPEG —
 * outside the JSON-envelope operation layer because the body is raw bytes (like the
 * attachment route). Auth routes through the SAME shared password+lockout helper, and the
 * unauthorized case collapses to 404 so it isn't a password/guid oracle (audit F8). The
 * channel GUID is the version: the response carries it as an ETag so the app can
 * conditional-GET (If-None-Match → 304) and only re-download when the background changes.
 */
export function mountChatBackgroundRoutes(app: FastifyInstance, deps: ChatBackgroundRoutesDeps): void {
    app.get("/api/v1/chat/:guid/background", async (request, reply) => {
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
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }
        }

        const guid = (request.params as { guid: string }).guid;
        const channelGuid = extractBackgroundChannelGuid(deps.chatReader.getPropertiesBlob(guid));
        if (!channelGuid) {
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }

        // The channel GUID is the content version — let the client skip the download when unchanged.
        const etag = `"${channelGuid}"`;
        const inm = request.headers["if-none-match"];
        if (typeof inm === "string" && inm.split(",").some(t => t.trim().replace(/^W\//, "") === etag)) {
            return reply.status(304).header("ETag", etag).send();
        }

        const jpgPath = await resolveBackgroundJpeg({
            messagesDir: deps.messagesDir,
            cacheDir: deps.cacheDir,
            channelGuid
        });
        if (!jpgPath) {
            // Background is set but the local asset isn't available yet (Messages fetches it
            // on receipt; an MMCS fallback can be added later). Not-found for now.
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }

        reply.type("image/jpeg");
        reply.header("ETag", etag);
        reply.header("Cache-Control", "private, max-age=0, must-revalidate");
        return reply.send(fs.createReadStream(jpgPath));
    });
}
