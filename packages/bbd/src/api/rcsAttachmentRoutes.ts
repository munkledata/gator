import fs from "node:fs";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { StoredRcsAttachment } from "../rcs/RcsCacheStore";
import type { RcsMediaCache, RcsMediaCacheReadResult } from "../rcs/RcsMediaCache";
import type { Logger } from "../core/logger";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import { createInternalErrorEnvelope, type AuthConfig } from "./execute";
import {
    ATTACHMENT_CONTENT_SECURITY_POLICY,
    applyAttachmentContentPolicy,
    readAttachmentSignature
} from "./attachmentContentPolicy";
import { isRcsProviderEpoch, parseRcsAttachmentGuid } from "../rcs/rcsProviderIdentity";

/** The narrow read surface the route needs from {@link RcsCacheStore} (fakeable in tests). */
export interface RcsAttachmentLookup {
    getAttachment(messageId: string, mediaId: string): StoredRcsAttachment | undefined;
}

export interface RcsAttachmentRoutesDeps {
    cache: RcsAttachmentLookup;
    /** The shared byte cache (serve-from-disk / fetch-and-persist); also filled eagerly on receipt. */
    mediaCache: RcsMediaCache;
    /** Live `rcsEnabled` gate. When false the route 404s (indistinguishable from a missing media). */
    enabled: () => boolean;
    /** Exact pairing epoch admitted by the process-local identity gate. */
    currentProviderEpoch: () => string | undefined;
    auth: AuthConfig;
    logger: Logger;
}

/**
 * RCS attachment-byte streaming — a sibling of {@link mountAttachmentRoutes} for Google Messages
 * media, on its OWN path (`/api/v1/rcs/attachment/:mediaID/download`) so the frozen iMessage
 * attachment route is left completely untouched. Flow: decode the epoch-qualified public ID, look
 * up the attachment by its exact message/media owner pair, then hand off to {@link RcsMediaCache},
 * which uses that same pair for disk and in-flight identity. A miss fetches DECRYPTED bytes from the
 * loopback sidecar, persists them, and returns them to stream. (The listener eagerly fills the same
 * cache when media arrives.) Auth routes through the SAME shared password+lockout helper the
 * operations use, and unauthorized collapses to 404 so this route is not a password/media oracle.
 */
export function mountRcsAttachmentRoutes(app: FastifyInstance, deps: RcsAttachmentRoutesDeps): void {
    app.get(
        "/api/v1/rcs/attachment/:mediaID/download",
        {
            // Global authentication can end the request before this handler runs. Add only CSP at
            // the route boundary; the shared hook retains authority over the exact cache policy
            // for one-time download-grant requests.
            onSend: async (_request, reply, payload) => {
                reply.header("Content-Security-Policy", ATTACHMENT_CONTENT_SECURITY_POLICY);
                return payload;
            }
        },
        async (request, reply) => {
            const requestAuth = await authenticateFastifyRequest(request, deps.auth);
            // Collapse unauthorized into 404 (same as a missing media) so it isn't a password oracle.
            if (rejectFastifyAuth(reply, requestAuth, { concealUnauthorized: true })) return reply;

            // Disabled bridge → media is not available (404, like a missing attachment).
            if (!deps.enabled()) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }

            const publicAttachmentId = (request.params as { mediaID: string }).mediaID;
            const currentProviderEpoch = deps.currentProviderEpoch();
            const attachmentIdentity = parseRcsAttachmentGuid(publicAttachmentId);
            if (
                !isRcsProviderEpoch(currentProviderEpoch) ||
                !attachmentIdentity ||
                attachmentIdentity.providerEpoch !== currentProviderEpoch
            ) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }
            const att = deps.cache.getAttachment(attachmentIdentity.messageId, attachmentIdentity.mediaId);
            if (!att) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }

            let result: Awaited<ReturnType<RcsMediaCache["ensureCached"]>>;
            try {
                result = await deps.mediaCache.ensureCached(att, attachmentIdentity.providerEpoch);
            } catch (e) {
                const envelope = createInternalErrorEnvelope(deps.logger, e, { kind: "http-request" });
                return reply.status(500).send(envelope);
            }
            if (!result || result.signal.aborted || deps.currentProviderEpoch() !== attachmentIdentity.providerEpoch) {
                // An opened cache hit belongs to this request even when its authority expires
                // before streaming. Complete closure here; an epoch change need not abort the
                // cache signal, and clear() may only have scheduled asynchronous destruction.
                if (result?.source === "disk") await destroyReadStream(result.stream);
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }

            try {
                return await sendRcsAttachment(request, reply, att, result);
            } catch (e) {
                const envelope = createInternalErrorEnvelope(deps.logger, e, { kind: "http-request" });
                return reply.status(500).send(envelope);
            }
        }
    );
}

async function sendRcsAttachment(
    request: FastifyRequest,
    reply: FastifyReply,
    attachment: StoredRcsAttachment,
    result: RcsMediaCacheReadResult
): Promise<FastifyReply> {
    let ownsDiskStream = result.source === "disk";
    try {
        if (result.signal.aborted) {
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }
        const total = result.source === "memory" ? result.bytes.length : result.size;
        const signature =
            result.source === "memory" ? result.bytes.subarray(0, 64) : readAttachmentSignature(result.fd, total);
        const range = parseRcsRange(request.headers["range"], total);
        // Finish all synchronous inspection before installing attachment headers. A clear/unpair
        // that revoked this generation must receive a clean JSON 404, never stale length, range,
        // MIME, or filename metadata from the retired media.
        if (result.signal.aborted) {
            return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
        }

        applyAttachmentContentPolicy(reply, attachment.mimeType, attachment.fileName, signature);
        reply.header("Accept-Ranges", "bytes");
        if (range === "invalid") {
            return reply.status(416).header("Content-Range", `bytes */${total}`).send();
        }
        if (range) {
            reply.status(206);
            reply.header("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
            reply.header("Content-Length", String(range.end - range.start + 1));
        } else {
            reply.header("Content-Length", String(total));
        }

        if (request.method === "HEAD") {
            // Fastify preserves an explicit Content-Length for stream-shaped HEAD payloads. Use an
            // empty placeholder so the finally block can close the real cached stream immediately.
            return reply.send(Readable.from([], { objectMode: false }));
        }
        if (result.source === "memory") {
            return reply.send(range ? result.bytes.subarray(range.start, range.end + 1) : result.bytes);
        }

        // The cache opened, verified, size-captured, and revocation-bound this exact descriptor.
        // Positional reads keep that inode and never cross the captured boundary if it later grows.
        const responseStream = bindStreamToAbort(
            Readable.from(
                readOpenedRange(result.stream, result.fd, range?.start ?? 0, range?.end ?? total - 1, result.signal),
                { objectMode: false }
            ),
            result.signal
        );
        ownsDiskStream = false;
        try {
            return reply.send(responseStream);
        } catch (error) {
            responseStream.destroy();
            result.stream.destroy();
            throw error;
        }
    } finally {
        if (ownsDiskStream && result.source === "disk") await destroyReadStream(result.stream);
    }
}

async function* readOpenedRange(
    stream: fs.ReadStream,
    fd: number,
    start: number,
    end: number,
    signal: AbortSignal
): AsyncGenerator<Buffer> {
    let position = start;
    let remaining = end - start + 1;
    try {
        while (remaining > 0) {
            if (signal.aborted) return;
            const bytes = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
            let count: number;
            try {
                count = await readAt(fd, bytes, position);
            } catch (error) {
                if (signal.aborted) return;
                throw error;
            }
            if (signal.aborted) return;
            if (count === 0) return;
            position += count;
            remaining -= count;
            yield bytes.subarray(0, count);
        }
    } finally {
        await destroyReadStream(stream);
    }
}

function bindStreamToAbort(stream: Readable, signal: AbortSignal): Readable {
    const revoke = (): void => {
        stream.destroy();
    };
    const detach = (): void => signal.removeEventListener("abort", revoke);
    stream.once("close", detach);
    signal.addEventListener("abort", revoke, { once: true });
    if (signal.aborted) stream.destroy();
    return stream;
}

function readAt(fd: number, bytes: Buffer, position: number): Promise<number> {
    return new Promise((resolve, reject) => {
        fs.read(fd, bytes, 0, bytes.length, position, (error, count) => {
            if (error) reject(error);
            else resolve(count);
        });
    });
}

async function destroyReadStream(stream: fs.ReadStream): Promise<void> {
    if (stream.closed) return;
    await new Promise<void>(resolve => {
        stream.once("close", resolve);
        stream.destroy();
    });
}

/** Match the established iMessage single-range policy; malformed/multi-range headers mean full body. */
function parseRcsRange(
    header: string | string[] | undefined,
    total: number
): { start: number; end: number } | null | "invalid" {
    const value = Array.isArray(header) ? header[0] : header;
    if (!value) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
    if (!match) return null;
    if (total === 0) return "invalid";

    const startRaw = match[1];
    const endRaw = match[2];
    let start: number;
    let end: number;
    if (startRaw === "" && endRaw === "") return "invalid";
    if (startRaw === "") {
        const suffixLength = Number(endRaw);
        if (suffixLength <= 0) return "invalid";
        start = Math.max(0, total - suffixLength);
        end = total - 1;
    } else {
        start = Number(startRaw);
        end = endRaw === "" ? total - 1 : Number(endRaw);
    }
    if (start > end || start >= total) return "invalid";
    if (end >= total) end = total - 1;
    return { start, end };
}
