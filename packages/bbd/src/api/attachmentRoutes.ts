import fs from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { failure, ResponseMessage } from "@bluebubbles/protocol";
import type { AttachmentStreamer, OpenAttachmentLocation } from "../data/imessage/AttachmentStreamer";
import type { ImageProcessor, TransformResult } from "../data/imessage/imageProcessing";
import { isConversionFailure, type CafAudioConverter } from "../data/imessage/cafAudioConversion";
import {
    isVideoPosterFailure,
    videoPosterSide,
    type VideoPoster,
    type VideoPosterFailure,
    type VideoPosterMaker
} from "../data/imessage/videoPoster";
import { CONVERTED_CAF_MIME_TYPE, convertedCafTransferName, isCafAudio } from "../data/imessage/cafAudio";
import { authenticateFastifyRequest, rejectFastifyAuth } from "./fastifyAdapter";
import type { AuthConfig } from "./execute";
import {
    ATTACHMENT_CONTENT_SECURITY_POLICY,
    applyAttachmentContentPolicy,
    readAttachmentSignature
} from "./attachmentContentPolicy";

export interface AttachmentRoutesDeps {
    streamer: AttachmentStreamer;
    /** sips-backed resize/transcode + dimensions (optional; absent → no transforms/metadata dims). */
    imageProcessor?: ImageProcessor;
    /**
     * afconvert-backed CAF -> .m4a conversion for voice messages (optional; absent -> CAF served
     * as stored). On by default for CAF only; `?original=true` asks for the stored file.
     */
    audioConverter?: Pick<CafAudioConverter, "convert" | "cached">;
    /**
     * Makes video previews with the bundled gator-video-poster, inside its sandbox (optional;
     * absent → the poster route answers 404, like a missing attachment).
     */
    videoPosters?: Pick<VideoPosterMaker, "make">;
    auth: AuthConfig;
}

const ATTACHMENT_CACHE_CONTROL = "private, no-store";

/** Apply private-response isolation before auth or filesystem work so every branch inherits it. */
function applyAttachmentResponseHeaders(reply: FastifyReply): void {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", ATTACHMENT_CONTENT_SECURITY_POLICY);
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Cache-Control", ATTACHMENT_CACHE_CONTROL);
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
 *
 * Voice messages: a CAF attachment (iPhone voice message) is served as AAC in an .m4a file, type
 * audio/mp4, because Android's players cannot open CAF, and the attachment list describes it that
 * way. So that the bytes always match that description, a conversion that cannot run is a typed
 * JSON error (503 busy or transient, retryable; 500 rejected by afconvert), never the CAF under
 * the .m4a name.
 * `?original=true` returns the stored CAF. HEAD never starts a conversion.
 */
export function mountAttachmentRoutes(app: FastifyInstance, deps: AttachmentRoutesDeps): void {
    /** Shared auth gate. Returns one verified descriptor, or null after sending the error reply. */
    const authorizeAndOpen = async (
        request: FastifyRequest,
        reply: FastifyReply,
        open: (guid: string) => OpenAttachmentLocation | null = guid => deps.streamer.openForRead(guid)
    ): Promise<OpenAttachmentLocation | null> => {
        const requestAuth = await authenticateFastifyRequest(request, deps.auth);
        // Collapse unauthorized into 404 (same as a missing attachment) so this route is NOT a
        // password oracle — an attacker can't tell "wrong password" from "no such guid" (audit F8).
        if (rejectFastifyAuth(reply, requestAuth, { concealUnauthorized: true })) return null;
        const guid = (request.params as { guid: string }).guid;
        const location = open(guid);
        if (!location) {
            reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            return null;
        }
        return location;
    };

    app.get(
        "/api/v1/attachment/:guid/download",
        {
            // Global authentication can end the request before the handler installs its response
            // policy. Add only CSP here; the shared hook must retain authority over the exact
            // no-store policy for one-time download-grant requests.
            onSend: async (_request, reply, payload) => {
                reply.header("Content-Security-Policy", ATTACHMENT_CONTENT_SECURITY_POLICY);
                return payload;
            }
        },
        async (request, reply) => {
            applyAttachmentResponseHeaders(reply);

            const location = await authorizeAndOpen(request, reply);
            if (!location) return reply;

            const query = request.query as Record<string, unknown>;

            // Voice message: serve the cached/converted .m4a (with Range, since it is a stable file).
            if (deps.audioConverter && !isTruthyFlag(query.original) && isCafAudio(location)) {
                return sendConvertedVoiceMessage(request, reply, location, deps.audioConverter);
            }

            const wantsTransform =
                query.width !== undefined || query.format !== undefined || query.quality !== undefined;

            // Transform path: resize/transcode an IMAGE to a temp file and stream that (200, no Range —
            // the transformed bytes are freshly generated). The current ImageProcessor contract still
            // consumes a pathname; the verified original descriptor remains open for fallback and is
            // always closed below. Non-images ignore transform params.
            if (wantsTransform && deps.imageProcessor && (location.mimeType ?? "").startsWith("image/")) {
                // transform() is written not to throw (it degrades to null), but guard anyway so a
                // surprise rejection still falls through to serving the original rather than 500ing.
                let result: TransformResult | null;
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
                    try {
                        applyAttachmentContentPolicy(
                            reply,
                            result.mimeType,
                            location.transferName,
                            readAttachmentSignature(result.fd)
                        );
                        let response: FastifyReply;
                        if (request.method === "HEAD") {
                            await destroyReadStream(result.stream);
                            response = reply.send();
                        } else {
                            response = reply.send(result.stream);
                        }
                        closeAttachment(location.fd);
                        return response;
                    } catch {
                        // The temp name and directory are already gone. Close the descriptor before
                        // falling back if header application or Fastify rejects the stream.
                        await destroyReadStream(result.stream);
                    }
                }
                // sips failed → fall through and serve the original untouched.
            }

            return sendWithRange(request, reply, location);
        }
    );

    // Attachment metadata: byte size + pixel dimensions (for images), so a client can lay out a
    // media grid without downloading the bytes first.
    app.get(
        "/api/v1/attachment/:guid/metadata",
        {
            onSend: async (_request, reply, payload) => {
                reply.header("Content-Security-Policy", ATTACHMENT_CONTENT_SECURITY_POLICY);
                return payload;
            }
        },
        async (request, reply) => {
            applyAttachmentResponseHeaders(reply);

            const location = await authorizeAndOpen(request, reply);
            if (!location) return reply;

            try {
                // A voice message is described as the .m4a the download serves; its size is known
                // only once converted (null before). `?original=true` describes the stored CAF.
                const query = request.query as Record<string, unknown>;
                if (deps.audioConverter && !isTruthyFlag(query.original) && isCafAudio(location)) {
                    const guid = (request.params as { guid: string }).guid;
                    const cached = deps.audioConverter.cached(guid, location);
                    if (cached) closeAttachment(cached.fd);
                    return reply.send({
                        status: 200,
                        message: "Success",
                        data: {
                            mimeType: CONVERTED_CAF_MIME_TYPE,
                            transferName: convertedCafTransferName(location.transferName),
                            size: cached ? cached.size : null,
                            width: null,
                            height: null
                        }
                    });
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
                    data: {
                        mimeType: location.mimeType,
                        transferName: location.transferName,
                        size: location.size,
                        width,
                        height
                    }
                });
            } finally {
                closeAttachment(location.fd);
            }
        }
    );

    // Live Photo motion clip: the QuickTime movie Messages keeps beside a still (same base name,
    // ".MOV", no attachment row of its own), asked for by the still's GUID. It goes through the same
    // root containment and descriptor checks as any attachment. 404 means not found, not a Live
    // Photo, or a clip that failed a check, so asking again will not help. Range is supported so a
    // player can seek. HEAD is not offered: answering it would mean opening the clip, and the app
    // never asks.
    app.get(
        "/api/v1/attachment/:guid/live",
        {
            exposeHeadRoute: false,
            onSend: async (_request, reply, payload) => {
                reply.header("Content-Security-Policy", ATTACHMENT_CONTENT_SECURITY_POLICY);
                return payload;
            }
        },
        async (request, reply) => {
            applyAttachmentResponseHeaders(reply);

            const location = await authorizeAndOpen(request, reply, guid => deps.streamer.openLivePhotoForRead(guid));
            if (!location) return reply;

            return sendWithRange(request, reply, location);
        }
    );

    // Video preview ("poster"): a small JPEG of one frame for the app's Shared Media grid, made by
    // the bundled gator-video-poster inside its sandbox. It is never the video itself:
    // - 404 means there is no poster: not found, not a video, previews off, or a video that no
    //   poster can be made from. Asking again will not help.
    // - 503 means busy or a passing failure, so try again later.
    // HEAD is not offered, because answering it would mean making the poster.
    app.get(
        "/api/v1/attachment/:guid/poster",
        {
            exposeHeadRoute: false,
            onSend: async (_request, reply, payload) => {
                reply.header("Content-Security-Policy", ATTACHMENT_CONTENT_SECURITY_POLICY);
                return payload;
            }
        },
        async (request, reply) => {
            applyAttachmentResponseHeaders(reply);

            const location = await authorizeAndOpen(request, reply);
            if (!location) return reply;

            let result: VideoPoster | VideoPosterFailure | null = null;
            try {
                const isVideo = (location.mimeType ?? "").toLowerCase().startsWith("video/");
                if (deps.videoPosters && isVideo) {
                    const query = request.query as Record<string, unknown>;
                    result = await deps.videoPosters.make(location.path, videoPosterSide(toInt(query.width)));
                }
            } finally {
                // The maker reads the video by its checked path, so this descriptor is not needed.
                closeAttachment(location.fd);
            }

            if (result === null || (isVideoPosterFailure(result) && result.failure === "unreadable")) {
                return reply.status(404).send(failure(404, ResponseMessage.NOT_FOUND));
            }
            if (isVideoPosterFailure(result)) return sendPosterUnavailable(reply);
            try {
                applyAttachmentContentPolicy(reply, result.mimeType, "poster.jpg", readAttachmentSignature(result.fd));
                // A plain, complete answer with its size, which the app's downloader expects.
                reply.header("Content-Length", String(fs.fstatSync(result.fd).size));
                return reply.send(result.stream);
            } catch {
                await destroyReadStream(result.stream);
                return sendPosterUnavailable(reply);
            }
        }
    );
}

/** Error type for a video preview that cannot be made right now (503, retryable). */
export const VIDEO_POSTER_UNAVAILABLE_ERROR = "video_poster_unavailable";

function sendPosterUnavailable(reply: FastifyReply): FastifyReply {
    return reply.status(503).send(
        failure(503, ResponseMessage.SERVICE_UNAVAILABLE, {
            type: VIDEO_POSTER_UNAVAILABLE_ERROR,
            message: "A preview of this video could not be made right now; try again later.",
            retryable: true
        })
    );
}

/**
 * Serve a voice message as its converted .m4a. Owns `location.fd` (always closed). HEAD answers
 * from the cache only: a miss gets the .m4a headers without a length rather than starting afconvert.
 */
async function sendConvertedVoiceMessage(
    request: FastifyRequest,
    reply: FastifyReply,
    location: OpenAttachmentLocation,
    converter: Pick<CafAudioConverter, "convert" | "cached">
): Promise<FastifyReply> {
    const guid = (request.params as { guid: string }).guid;
    const transferName = convertedCafTransferName(location.transferName);
    let result: Awaited<ReturnType<CafAudioConverter["convert"]>> | null;
    try {
        result = request.method === "HEAD" ? converter.cached(guid, location) : await converter.convert(guid, location);
    } finally {
        closeAttachment(location.fd);
    }
    if (result === null) {
        reply.type(CONVERTED_CAF_MIME_TYPE);
        reply.header(
            "Content-Disposition",
            transferName ? `inline; filename="${encodeURIComponent(transferName)}"` : "inline"
        );
        reply.header("Accept-Ranges", "bytes");
        return reply.send();
    }
    if (isConversionFailure(result)) {
        // Busy or a passing failure (timeout, sandbox, disk) is retryable; a file afconvert rejected is not.
        const retryable = result.failure !== "unconvertible";
        return reply.status(retryable ? 503 : 500).send(
            failure(
                retryable ? 503 : 500,
                retryable ? ResponseMessage.SERVICE_UNAVAILABLE : ResponseMessage.SERVER_ERROR,
                {
                    type: VOICE_MESSAGE_CONVERSION_ERROR,
                    message: retryable
                        ? "This voice message could not be converted right now; try again shortly."
                        : "This voice message could not be converted; ?original=true returns the stored CAF.",
                    retryable
                }
            )
        );
    }
    return sendWithRange(request, reply, {
        path: location.path,
        fd: result.fd,
        size: result.size,
        mimeType: result.mimeType,
        transferName
    });
}

/** `error.type` of the JSON error a voice message download returns when it cannot be converted. */
export const VOICE_MESSAGE_CONVERSION_ERROR = "voice_message_conversion_failed";

/** Stream a file, honoring a single `Range: bytes=start-end` request with a 206 response. */
function sendWithRange(request: FastifyRequest, reply: FastifyReply, location: OpenAttachmentLocation): FastifyReply {
    let ownsDescriptor = true;
    try {
        reply.header("Accept-Ranges", "bytes");
        const total = location.size;

        const range = parseRange(request.headers["range"], total);
        if (range === "invalid") {
            // Unsatisfiable range → 416 with the valid extent, per RFC 7233.
            return reply.status(416).header("Content-Range", `bytes */${total}`).send();
        }
        applyAttachmentContentPolicy(
            reply,
            location.mimeType,
            location.transferName,
            readAttachmentSignature(location.fd)
        );
        if (range) {
            reply.status(206);
            reply.header("Content-Range", `bytes ${range.start}-${range.end}/${total}`);
            reply.header("Content-Length", String(range.end - range.start + 1));
        } else {
            reply.header("Content-Length", String(total));
        }

        // Fastify's automatic HEAD route invokes this handler, but it does not need a stream. The
        // finally block closes explicitly, independent of framework body suppression.
        if (request.method === "HEAD") return reply.send();
        if (total === 0) return reply.send(Buffer.alloc(0));

        const stream = fs.createReadStream(location.path, {
            fd: location.fd,
            autoClose: true,
            ...(range ? { start: range.start, end: range.end } : { start: 0, end: total - 1 })
        });
        ownsDescriptor = false;
        try {
            return reply.send(stream);
        } catch (error) {
            stream.destroy();
            throw error;
        }
    } finally {
        if (ownsDescriptor) closeAttachment(location.fd);
    }
}

function closeAttachment(fd: number): void {
    try {
        fs.closeSync(fd);
    } catch {
        // Response cleanup must stay path-free and must not turn concealment into a new error.
    }
}

async function destroyReadStream(stream: fs.ReadStream): Promise<void> {
    if (stream.closed) return;
    await new Promise<void>(resolve => {
        stream.once("close", resolve);
        stream.destroy();
    });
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

function isTruthyFlag(v: unknown): boolean {
    return v === "true" || v === "1";
}

function toInt(v: unknown): number | undefined {
    const n = Number(v);
    return v !== undefined && v !== "" && Number.isFinite(n) ? n : undefined;
}
function toFormat(v: unknown): "jpeg" | "png" | "gif" | undefined {
    return v === "jpeg" || v === "png" || v === "gif" ? v : undefined;
}
