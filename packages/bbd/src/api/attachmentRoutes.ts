import fs from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { AttachmentStreamer, AttachmentLocation } from "../data/imessage/AttachmentStreamer";
import type { ImageProcessor } from "../data/imessage/imageProcessing";
import { checkPasswordAuth, clientIpForRateLimit, isTrustedLocal } from "./auth";
import { extractCredential, extractLocalToken } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";

export interface AttachmentRoutesDeps {
    streamer: AttachmentStreamer;
    /** sips-backed resize/transcode + dimensions (optional; absent → no transforms/metadata dims). */
    imageProcessor?: ImageProcessor;
    auth: AuthConfig;
}

/**
 * Binary attachment streaming — outside the JSON-envelope operation layer because the body is raw
 * bytes. Auth routes through the SAME shared password+lockout helper the operations use (audit F8),
 * so this route is brute-force-throttled too; the file is streamed (not buffered), and the streamer
 * enforces the path-traversal guard before we ever open it.
 *
 * Adds (Batch 7): HTTP Range (206) so clients can scrub video/audio; on-the-fly resize/thumbnail +
 * HEIC->JPEG transcode via `?width=&format=&quality=` (macOS `sips`, no native dep); and a
 * `/metadata` endpoint (dimensions + byte size).
 */
export function mountAttachmentRoutes(app: FastifyInstance, deps: AttachmentRoutesDeps): void {
    /** Shared auth gate. Returns the resolved attachment, or null after sending the error reply. */
    const authorizeAndResolve = (request: FastifyRequest, reply: FastifyReply): AttachmentLocation | null => {
        const trusted = isTrustedLocal(extractLocalToken(request), deps.auth.localToken);
        if (!trusted) {
            const result = checkPasswordAuth(
                extractCredential(request),
                deps.auth.password,
                clientIpForRateLimit(request.ip, request.headers["x-forwarded-for"]),
                deps.auth.rateLimiter
            );
            if (result === "locked") {
                reply
                    .status(403)
                    .send(failure(403, ResponseMessage.FORBIDDEN, { type: "rate_limit", message: "too many failed attempts" }));
                return null;
            }
            // Collapse unauthorized into 404 (same as a missing attachment) so this route is NOT a
            // password oracle — an attacker can't tell "wrong password" from "no such guid" (audit F8).
            if (result === "unauthorized") {
                reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
                return null;
            }
        }
        const guid = (request.params as { guid: string }).guid;
        const location = deps.streamer.resolve(guid);
        if (!location) {
            reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            return null;
        }
        return location;
    };

    app.get("/api/v1/attachment/:guid/download", async (request, reply) => {
        const location = authorizeAndResolve(request, reply);
        if (!location) return reply;

        const query = request.query as Record<string, unknown>;
        const wantsTransform =
            query.width !== undefined || query.format !== undefined || query.quality !== undefined;

        // Transform path: resize/transcode an IMAGE to a temp file and stream that (200, no Range —
        // the transformed bytes are freshly generated). Non-images ignore transform params.
        if (wantsTransform && deps.imageProcessor && (location.mimeType ?? "").startsWith("image/")) {
            // transform() is written not to throw (it degrades to null), but guard anyway so a
            // surprise rejection still falls through to serving the original rather than 500ing.
            let result = null;
            try {
                result = await deps.imageProcessor.transform(
                    location.path,
                    { width: toInt(query.width), format: toFormat(query.format), quality: toInt(query.quality) },
                    location.mimeType
                );
            } catch {
                result = null;
            }
            if (result) {
                reply.type(result.mimeType);
                const stream = fs.createReadStream(result.path);
                // Remove the whole temp DIRECTORY once streamed (or on error) — not just the file,
                // or the empty mkdtemp dir leaks one-per-request.
                const cleanup = (): void => {
                    fs.rm(result.dir, { recursive: true, force: true }, () => undefined);
                };
                stream.on("close", cleanup);
                stream.on("error", cleanup);
                return reply.send(stream);
            }
            // sips failed → fall through and serve the original untouched.
        }

        if (location.transferName) {
            reply.header("Content-Disposition", `inline; filename="${encodeURIComponent(location.transferName)}"`);
        }
        return sendWithRange(request, reply, location);
    });

    // Attachment metadata: byte size + pixel dimensions (for images), so a client can lay out a
    // media grid without downloading the bytes first.
    app.get("/api/v1/attachment/:guid/metadata", async (request, reply) => {
        const location = authorizeAndResolve(request, reply);
        if (!location) return reply;

        let size: number | null = null;
        try {
            size = fs.statSync(location.path).size;
        } catch {
            size = null;
        }
        let width: number | null = null;
        let height: number | null = null;
        if (deps.imageProcessor && (location.mimeType ?? "").startsWith("image/")) {
            const dims = await deps.imageProcessor.dimensions(location.path);
            if (dims) {
                width = dims.width;
                height = dims.height;
            }
        }
        return reply.send({
            status: 200,
            message: "Success",
            data: { mimeType: location.mimeType, transferName: location.transferName, size, width, height }
        });
    });
}

/** Stream a file, honoring a single `Range: bytes=start-end` request with a 206 response. */
function sendWithRange(request: FastifyRequest, reply: FastifyReply, location: AttachmentLocation): FastifyReply {
    if (location.mimeType) reply.type(location.mimeType);
    reply.header("Accept-Ranges", "bytes");

    let total: number;
    try {
        total = fs.statSync(location.path).size;
    } catch {
        return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
    }

    const range = parseRange(request.headers["range"], total);
    if (range === "invalid") {
        // Unsatisfiable range → 416 with the valid extent, per RFC 7233.
        return reply.status(416).header("Content-Range", `bytes */${total}`).send();
    }
    if (range) {
        reply.status(206);
        reply.header("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
        reply.header("Content-Length", String(range.end - range.start + 1));
        return reply.send(fs.createReadStream(location.path, { start: range.start, end: range.end }));
    }
    reply.header("Content-Length", String(total));
    return reply.send(fs.createReadStream(location.path));
}

/**
 * Parse a single-range `bytes=start-end` header (both inclusive). Returns the clamped byte range,
 * `null` when there's no Range header, or `"invalid"` for an unsatisfiable range. Multi-range
 * requests (comma-separated) are intentionally not supported — we serve the whole file instead.
 */
function parseRange(
    header: string | string[] | undefined,
    total: number
): { start: number; end: number } | null | "invalid" {
    const h = Array.isArray(header) ? header[0] : header;
    if (!h) return null;
    const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
    if (!m) return null; // malformed / multi-range → ignore, serve whole file
    if (total === 0) return "invalid";

    const startRaw = m[1];
    const endRaw = m[2];
    let start: number;
    let end: number;
    if (startRaw === "" && endRaw === "") return "invalid";
    if (startRaw === "") {
        // Suffix range: last N bytes.
        const n = Number(endRaw);
        if (n <= 0) return "invalid";
        start = Math.max(0, total - n);
        end = total - 1;
    } else {
        start = Number(startRaw);
        end = endRaw === "" ? total - 1 : Number(endRaw);
    }
    if (start > end || start >= total) return "invalid";
    if (end >= total) end = total - 1;
    return { start, end };
}

function toInt(v: unknown): number | undefined {
    const n = Number(v);
    return v !== undefined && v !== "" && Number.isFinite(n) ? n : undefined;
}
function toFormat(v: unknown): "jpeg" | "png" | "gif" | undefined {
    return v === "jpeg" || v === "png" || v === "gif" ? v : undefined;
}
