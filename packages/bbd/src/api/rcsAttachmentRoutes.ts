import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { StoredRcsAttachment } from "../rcs/RcsCacheStore";
import type { RcsMediaCache } from "../rcs/RcsMediaCache";
import type { Logger } from "../core/logger";
import { checkPasswordAuth, clientIpForRateLimit, isTrustedLocal } from "./auth";
import { extractCredential, extractLocalToken } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

/** The narrow read surface the route needs from {@link RcsCacheStore} (fakeable in tests). */
export interface RcsAttachmentLookup {
    getAttachmentByMediaId(mediaId: string): StoredRcsAttachment | undefined;
}

export interface RcsAttachmentRoutesDeps {
    cache: RcsAttachmentLookup;
    /** The shared byte cache (serve-from-disk / fetch-and-persist); also filled eagerly on receipt. */
    mediaCache: RcsMediaCache;
    /** Live `rcsEnabled` gate. When false the route 404s (indistinguishable from a missing media). */
    enabled: () => boolean;
    auth: AuthConfig;
    logger: Logger;
}

/**
 * RCS attachment-byte streaming — a sibling of {@link mountAttachmentRoutes} for Google Messages
 * media, on its OWN path (`/api/v1/rcs/attachment/:mediaID/download`) so the frozen iMessage
 * attachment route is left completely untouched. Flow: look up the attachment metadata by mediaID →
 * hand off to {@link RcsMediaCache}, which serves from the on-disk cache if present else fetches the
 * DECRYPTED bytes from the loopback sidecar, persists them, and returns them to stream. (The same
 * cache is filled EAGERLY by the listener the moment media arrives, so the common case is already a
 * hit.) Auth routes through the SAME shared password+lockout helper the operations use, and the
 * unauthorized case collapses to 404 so this route isn't a password/media oracle (audit F8).
 */
export function mountRcsAttachmentRoutes(app: FastifyInstance, deps: RcsAttachmentRoutesDeps): void {
    app.get("/api/v1/rcs/attachment/:mediaID/download", async (request, reply) => {
        // The trusted local UI (x-bbd-local-auth) skips the password, like the operations.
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
            // Collapse unauthorized into 404 (same as a missing media) so it isn't a password oracle.
            if (result === "unauthorized") {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }
        }

        // Disabled bridge → media is not available (404, like a missing attachment).
        if (!deps.enabled()) {
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }

        const mediaID = (request.params as { mediaID: string }).mediaID;
        const att = deps.cache.getAttachmentByMediaId(mediaID);
        if (!att) {
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }

        const contentType = att.mimeType && att.mimeType.length > 0 ? att.mimeType : "application/octet-stream";

        let result: { bytes: Buffer | null } | null;
        try {
            result = await deps.mediaCache.ensureCached(att);
        } catch (e) {
            deps.logger.warn(`rcs media fetch failed for a mediaID: ${(e as Error)?.message ?? e}`);
            return reply.status(500).send(failure(500, ResponseMessage.SERVER_ERROR));
        }
        if (!result) {
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }

        reply.type(contentType);
        if (att.fileName) {
            reply.header("Content-Disposition", `inline; filename="${encodeURIComponent(att.fileName)}"`);
        }
        // Cache miss returned the freshly-fetched bytes; a hit streams the on-disk file.
        return result.bytes
            ? reply.send(result.bytes)
            : reply.send(fs.createReadStream(deps.mediaCache.fileFor(mediaID)));
    });
}
