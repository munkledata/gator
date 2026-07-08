import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { StoredRcsAttachment } from "../rcs/RcsCacheStore";
import type { Logger } from "../core/logger";
import { checkPasswordAuth, clientIpForRateLimit, isTrustedLocal } from "./auth";
import { extractCredential, extractLocalToken } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

/** The narrow read surface the route needs from {@link RcsCacheStore} (fakeable in tests). */
export interface RcsAttachmentLookup {
    getAttachmentByMediaId(mediaId: string): StoredRcsAttachment | undefined;
}

/** The narrow read surface the route needs from {@link RcsSidecarService} (fakeable in tests). */
export interface RcsMediaSource {
    baseUrl(): string;
    readonly secret: string;
}

export interface RcsAttachmentRoutesDeps {
    cache: RcsAttachmentLookup;
    sidecar: RcsMediaSource;
    /** Live `rcsEnabled` gate. When false the route 404s (indistinguishable from a missing media). */
    enabled: () => boolean;
    /** On-disk byte cache dir (fetched-once decrypted media, keyed by a hash of the mediaID). */
    cacheDir: string;
    auth: AuthConfig;
    logger: Logger;
    /** Injectable for tests; defaults to the global fetch. */
    fetchImpl?: typeof fetch;
}

/**
 * RCS attachment-byte streaming — a sibling of {@link mountAttachmentRoutes} for Google
 * Messages media, on its OWN path (`/api/v1/rcs/attachment/:mediaID/download`) so the frozen
 * iMessage attachment route is left completely untouched (byte-identical). Flow: look up the
 * cached attachment by mediaID → serve from the on-disk cache if present → else fetch the
 * DECRYPTED bytes from the loopback sidecar (`GET /media/:mediaID?key=&mime=`, bearer), persist
 * them to the cache (atomic tmp+rename), and stream. The mediaID is HASHED into the cache
 * filename (never used as a path component) to close path-traversal. Auth routes through the
 * SAME shared password+lockout helper the operations use, and the unauthorized case collapses
 * to 404 so this route isn't a password/media oracle (audit F8). The decryptionKey is NEVER
 * logged.
 */
export function mountRcsAttachmentRoutes(app: FastifyInstance, deps: RcsAttachmentRoutesDeps): void {
    fs.mkdirSync(deps.cacheDir, { recursive: true });
    const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);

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
        // Hash the mediaID → a fixed, traversal-safe cache filename (never interpolate the id).
        const cacheFile = path.join(deps.cacheDir, createHash("sha256").update(mediaID).digest("hex"));

        // Cache hit: stream the previously-fetched bytes without re-hitting the sidecar.
        if (fs.existsSync(cacheFile)) {
            reply.type(contentType);
            if (att.fileName) {
                reply.header("Content-Disposition", `inline; filename="${encodeURIComponent(att.fileName)}"`);
            }
            return reply.send(fs.createReadStream(cacheFile));
        }

        // Cache miss: fetch decrypted bytes from the sidecar, persist, then stream.
        let bytes: Buffer | null;
        try {
            bytes = await fetchMediaBytes(fetchImpl, deps.sidecar, att);
        } catch (e) {
            deps.logger.warn(`rcs media fetch failed for a mediaID: ${(e as Error)?.message ?? e}`);
            return reply.status(500).send(failure(500, ResponseMessage.SERVER_ERROR));
        }
        if (!bytes) {
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }

        // Atomic write (tmp + rename) so a partial/failed fetch never poisons the cache.
        try {
            const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmp, bytes);
            fs.renameSync(tmp, cacheFile);
        } catch (e) {
            // Caching is best-effort — a write failure must not block serving the bytes we have.
            deps.logger.debug(`rcs media cache write failed: ${(e as Error)?.message ?? e}`);
        }

        reply.type(contentType);
        if (att.fileName) {
            reply.header("Content-Disposition", `inline; filename="${encodeURIComponent(att.fileName)}"`);
        }
        return reply.send(bytes);
    });
}

/**
 * Fetch one attachment's decrypted bytes from the sidecar's `GET /media/:mediaID?key=&mime=`
 * (bearer-authed). Returns null on any non-2xx (treated as "not available"). The base64
 * decryptionKey is passed as the `key` query param and is NEVER logged.
 */
async function fetchMediaBytes(
    fetchImpl: typeof fetch,
    sidecar: RcsMediaSource,
    att: StoredRcsAttachment
): Promise<Buffer | null> {
    const qs = new URLSearchParams();
    if (att.decryptionKey) qs.set("key", att.decryptionKey);
    if (att.mimeType) qs.set("mime", att.mimeType);
    const url = `${sidecar.baseUrl()}/media/${encodeURIComponent(att.mediaID)}?${qs.toString()}`;
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${sidecar.secret}` } });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
}
