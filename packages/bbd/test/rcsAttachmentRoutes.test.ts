import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { mountRcsAttachmentRoutes, type RcsAttachmentLookup } from "../src/api/rcsAttachmentRoutes";
import { RcsMediaCache, type RcsMediaSource } from "../src/rcs/RcsMediaCache";
import { RcsCacheStore, type StoredRcsAttachment } from "../src/rcs/RcsCacheStore";
import type { RcsSidecarMessage } from "../src/rcs/rcsTypes";
import { RateLimiter } from "../src/api/auth";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { assertGenericInternalError } from "./fixtures/assertInternalError";
import { rcsAttachmentGuid } from "../src/rcs/rcsProviderIdentity";

const logger = createConsoleLogger("t", { level: "fatal" });
const PASSWORD_HEADERS = { authorization: "Bearer pw" };
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const STALE_PROVIDER_EPOCH = `gpe1_${"B".repeat(42)}A`;
const RCS_ATTACHMENT_PRIVATE_CANARIES = [
    "PRIVATE-rcs-message-id-never-log",
    "PRIVATE-rcs-media-id-never-log",
    "PRIVATE-rcs-file-name-never-log.jpg",
    "PRIVATE-rcs-payload-never-log",
    "/Users/private/Library/Messages/Attachments/PRIVATE-rcs-never-log.jpg",
    "https://private:credential@example.test/media?token=PRIVATE-rcs-token-never-log",
    "Bearer PRIVATE-rcs-sidecar-credential-never-log",
    "sidecar output contains PRIVATE-rcs-prose-never-log",
    "SELECT PRIVATE_rcs_sql_never_log FROM messages"
] as const;

interface RcsAttachmentLogEntry {
    level: LogLevel;
    message: string;
    args: unknown[];
}

function makeRcsAttachmentLogCapture(): { logger: Logger; entries: RcsAttachmentLogEntry[] } {
    const entries: RcsAttachmentLogEntry[] = [];
    const write =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            entries.push({ level, message, args });
        };
    const captureLogger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child: () => captureLogger
    };
    return { logger: captureLogger, entries };
}

function assertReviewedRcsAttachmentLogs(
    capture: { entries: RcsAttachmentLogEntry[] },
    expected: ReadonlyArray<{ level: LogLevel; message: string }>
): void {
    assert.deepEqual(
        capture.entries,
        expected.map(entry => ({ ...entry, args: [] }))
    );
    for (const entry of capture.entries) {
        assert.equal(entry.message.includes("\n"), false, "reviewed logs stay on one line");
        assert.deepEqual(entry.args, [], "each Logger call receives exactly one string");
        for (const canary of RCS_ATTACHMENT_PRIVATE_CANARIES) {
            assert.equal(entry.message.includes(canary), false, `private canary leaked into log: ${canary}`);
        }
    }
}

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `bbd-rcs-media-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

const ATT: StoredRcsAttachment = {
    messageId: "msg-1",
    mediaID: "media-9",
    mimeType: "image/jpeg",
    fileName: "pic.jpg",
    sizeBytes: 5,
    decryptionKey: "a2V5" // std-base64 "key"
};

function fakeCache(att: StoredRcsAttachment | null): RcsAttachmentLookup {
    return {
        getAttachment: (messageId, mediaId) =>
            att && messageId === att.messageId && mediaId === att.mediaID ? att : undefined
    };
}
const fakeSidecar: RcsMediaSource = { baseUrl: () => "http://127.0.0.1:9999", secret: "s3cr3t" };

function attachmentUrl(att: StoredRcsAttachment, providerEpoch = PROVIDER_EPOCH): string {
    return `/api/v1/rcs/attachment/${rcsAttachmentGuid(att.messageId, att.mediaID, providerEpoch)}/download`;
}

/** A fetch stub that records call count + the requested URL/headers, returning fixed bytes. */
function stubFetch(bytes: string, includeJpegSignature = true) {
    const calls: {
        url: string;
        auth: string | null;
        providerEpoch: string | null;
        method: string | undefined;
        body: string | undefined;
    }[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({
            url,
            auth: headers["Authorization"] ?? null,
            providerEpoch: headers["X-Gator-Provider-Epoch"] ?? null,
            method: init?.method,
            body: typeof init?.body === "string" ? init.body : undefined
        });
        const body = includeJpegSignature ? Buffer.concat([JPEG_SIGNATURE, Buffer.from(bytes)]) : Buffer.from(bytes);
        return new Response(body, { status: 200, headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    return { impl, calls };
}

/** Build the shared media cache the route now delegates to (fake sidecar + lookup). */
function makeMediaCache(cacheDir: string, impl: typeof fetch, att: StoredRcsAttachment | null): RcsMediaCache {
    return new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: (messageId, mediaID) =>
            att && messageId === att.messageId && mediaID === att.mediaID ? att : undefined,
        fetchImpl: impl,
        logger
    });
}

class ClearAfterDiskHitCache extends RcsMediaCache {
    clearedAfterOpen = false;
    lastDiskFd: number | undefined;
    lastDiskStream: fs.ReadStream | undefined;

    override async ensureCached(att: StoredRcsAttachment) {
        const result = await super.ensureCached(att);
        if (result?.source === "disk") {
            this.lastDiskFd = result.fd;
            this.lastDiskStream = result.stream;
            this.clear();
            this.clearedAfterOpen = true;
        }
        return result;
    }
}

function assertClosedDescriptor(fd: number | undefined): void {
    assert.notEqual(fd, undefined, "the request used a cached descriptor");
    assert.throws(
        () => fs.fstatSync(fd!),
        (error: unknown) => (error as NodeJS.ErrnoException).code === "EBADF",
        "the response closed its cached descriptor"
    );
}

test("a picture Google gave a new media id downloads its newest copy by the name the app knows", async () => {
    const cacheDir = tmpDir();
    const dbDir = tmpDir();
    const store = new RcsCacheStore(path.join(dbDir, "rcs.db"));
    const { impl, calls } = stubFetch("NEWEST");
    const app = Fastify();
    const frame = (mediaID: string, decryptionKey: string): RcsSidecarMessage => ({
        messageID: "m-part",
        conversationID: "conv1",
        sender: "me",
        senderIsMe: true,
        text: "",
        timestampMs: 1000,
        type: "RCS",
        status: "sent",
        statusRaw: "OUTGOING_COMPLETE",
        isOld: false,
        attachments: [{ mediaID, partID: "p1", mimeType: "image/jpeg", fileName: "pic.jpg", decryptionKey }]
    });
    try {
        store.clearForProviderEpoch("phone-A", PROVIDER_EPOCH);
        store.upsertMessage(frame("media-first", "Zmlyc3Q="));
        store.upsertMessage(frame("media-newest", "bmV3ZXN0"));
        mountRcsAttachmentRoutes(app, {
            cache: store,
            mediaCache: new RcsMediaCache({
                cacheDir,
                sidecar: fakeSidecar,
                lookup: (messageId, mediaID) => store.getAttachment(messageId, mediaID),
                fetchImpl: impl,
                logger
            }),
            enabled: () => true,
            currentProviderEpoch: () => PROVIDER_EPOCH,
            auth: { password: "pw" },
            logger
        });
        const res = await app.inject({
            method: "GET",
            url: `/api/v1/rcs/attachment/${rcsAttachmentGuid("m-part", "media-first", PROVIDER_EPOCH)}/download`,
            headers: PASSWORD_HEADERS
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.rawPayload.subarray(JPEG_SIGNATURE.length).toString(), "NEWEST");
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.url, "http://127.0.0.1:9999/media/media-newest", "the newest media is fetched");
        assert.deepEqual(JSON.parse(calls[0]!.body!), { key: "bmV3ZXN0", mimeType: "image/jpeg" });
    } finally {
        await app.close();
        store.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
        fs.rmSync(dbDir, { recursive: true, force: true });
    }
});

test("rcs attachment route fetches via the sidecar, streams bytes, then serves the 2nd call FROM CACHE", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("MEDIA");
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    try {
        const first = await app.inject({
            method: "GET",
            url: attachmentUrl(ATT),
            headers: PASSWORD_HEADERS
        });
        assert.equal(first.statusCode, 200);
        assert.equal(first.rawPayload.subarray(JPEG_SIGNATURE.length).toString(), "MEDIA");
        assert.match(first.headers["content-type"] as string, /image\/jpeg/);
        assert.equal(first.headers["content-disposition"], 'inline; filename="pic.jpg"');
        assert.equal(first.headers["x-content-type-options"], "nosniff");
        assert.equal(first.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(first.headers["cache-control"], "private, no-store");
        assert.equal(calls.length, 1, "sidecar fetched once");
        // The sidecar request carries the bearer while sensitive media metadata stays out of the URL.
        assert.equal(calls[0]!.auth, "Bearer s3cr3t");
        assert.equal(calls[0]!.providerEpoch, PROVIDER_EPOCH);
        assert.equal(calls[0]!.url, "http://127.0.0.1:9999/media/media-9");
        assert.equal(calls[0]!.method, "POST");
        assert.deepEqual(JSON.parse(calls[0]!.body!), { key: "a2V5", mimeType: "image/jpeg" });
        // The bytes were persisted to the on-disk cache.
        assert.equal(fs.readdirSync(cacheDir).length, 1);

        const second = await app.inject({
            method: "GET",
            url: attachmentUrl(ATT),
            headers: PASSWORD_HEADERS
        });
        assert.equal(second.statusCode, 200);
        assert.equal(second.rawPayload.subarray(JPEG_SIGNATURE.length).toString(), "MEDIA");
        assert.match(second.headers["content-type"] as string, /image\/jpeg/);
        assert.equal(second.headers["content-disposition"], 'inline; filename="pic.jpg"');
        assert.equal(second.headers["x-content-type-options"], "nosniff");
        assert.equal(second.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(second.headers["cache-control"], "private, no-store");
        assert.equal(calls.length, 1, "second call served from cache — sidecar NOT re-hit");
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs active and unknown MIME types are forced to opaque, sanitized downloads", async () => {
    const blockedMimeTypes = [
        "text/html",
        "image/svg+xml",
        "application/xml",
        "text/javascript",
        "application/javascript",
        "application/pdf",
        "application/x-sender-chosen",
        "not a mime"
    ];

    for (const [index, mimeType] of blockedMimeTypes.entries()) {
        const cacheDir = tmpDir();
        const { impl } = stubFetch("ACTIVE");
        const fileName = '../../payload"\r\nX-Evil: yes.bin';
        const att: StoredRcsAttachment = {
            ...ATT,
            mediaID: `blocked-${index}`,
            mimeType,
            fileName
        };
        const app = Fastify();
        mountRcsAttachmentRoutes(app, {
            cache: fakeCache(att),
            mediaCache: makeMediaCache(cacheDir, impl, att),
            enabled: () => true,
            currentProviderEpoch: () => PROVIDER_EPOCH,
            auth: { password: "pw" },
            logger
        });
        try {
            const response = await app.inject({
                method: "GET",
                url: attachmentUrl(att),
                headers: PASSWORD_HEADERS
            });
            assert.equal(response.statusCode, 200, mimeType);
            assert.equal(response.rawPayload.subarray(JPEG_SIGNATURE.length).toString(), "ACTIVE", mimeType);
            assert.equal(response.headers["content-type"], "application/octet-stream", mimeType);
            assert.equal(
                response.headers["content-disposition"],
                `attachment; filename="${encodeURIComponent(fileName)}"`,
                mimeType
            );
            assert.equal(response.headers["x-content-type-options"], "nosniff", mimeType);
            assert.equal(response.headers["content-security-policy"], "default-src 'none'; sandbox", mimeType);
            assert.equal(response.headers["cache-control"], "private, no-store", mimeType);
            assert.equal(response.headers["x-evil"], undefined, "encoded filename cannot inject a header");
        } finally {
            await app.close();
            fs.rmSync(cacheDir, { recursive: true, force: true });
        }
    }
});

test("rcs image MIME confusion is downloaded when active bytes lack the claimed signature", async () => {
    const cacheDir = tmpDir();
    const { impl } = stubFetch("<!doctype html><script>globalThis.pwned = true</script>", false);
    const att: StoredRcsAttachment = {
        ...ATT,
        mediaID: "claimed-image",
        mimeType: "image/jpeg",
        fileName: "claimed.jpg"
    };
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(att),
        mediaCache: makeMediaCache(cacheDir, impl, att),
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    try {
        const response = await app.inject({
            method: "GET",
            url: attachmentUrl(att),
            headers: PASSWORD_HEADERS
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-type"], "application/octet-stream");
        assert.equal(response.headers["content-disposition"], 'attachment; filename="claimed.jpg"');
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(response.headers["cache-control"], "private, no-store");
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route revokes a disk hit when the cache is cleared after opening it", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("MEDIA");
    const mediaCache = new ClearAfterDiskHitCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: (messageId, mediaID) => (messageId === ATT.messageId && mediaID === ATT.mediaID ? ATT : undefined),
        fetchImpl: impl,
        logger
    });
    const primed = await mediaCache.ensureCached(ATT);
    assert.equal(primed?.source, "memory", "the setup request primes the on-disk cache");

    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache,
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    try {
        const response = await app.inject({
            method: "GET",
            url: attachmentUrl(ATT),
            headers: PASSWORD_HEADERS
        });

        assert.equal(mediaCache.clearedAfterOpen, true, "the test cleared the file between cache hit and route send");
        assert.equal(response.statusCode, 404);
        assert.equal(calls.length, 1, "the route did not re-fetch the attachment");
        assert.deepEqual(mediaCache.info(), { count: 0, size: 0 });
        assert.equal(mediaCache.lastDiskStream?.closed, true, "the rejected disk stream closed before the response");
        assertClosedDescriptor(mediaCache.lastDiskFd);
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route closes a disk hit rejected after the provider epoch changes", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("MEDIA");
    let currentEpoch = PROVIDER_EPOCH;
    let diskResult: Extract<Awaited<ReturnType<RcsMediaCache["ensureCached"]>>, { source: "disk" }> | undefined;
    class ReplaceEpochAfterDiskHitCache extends RcsMediaCache {
        override async ensureCached(att: StoredRcsAttachment, providerEpoch?: string) {
            const result = await super.ensureCached(att, providerEpoch);
            if (result?.source === "disk") {
                diskResult = result;
                currentEpoch = STALE_PROVIDER_EPOCH;
            }
            return result;
        }
    }
    const mediaCache = new ReplaceEpochAfterDiskHitCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: (messageId, mediaID) => (messageId === ATT.messageId && mediaID === ATT.mediaID ? ATT : undefined),
        fetchImpl: impl,
        logger
    });
    assert.equal((await mediaCache.ensureCached(ATT))?.source, "memory");
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache,
        enabled: () => true,
        currentProviderEpoch: () => currentEpoch,
        auth: { password: "pw" },
        logger
    });
    try {
        const response = await app.inject({ method: "GET", url: attachmentUrl(ATT), headers: PASSWORD_HEADERS });
        assert.equal(response.statusCode, 404);
        assert.equal(response.headers["content-disposition"], undefined, "retired attachment metadata is not sent");
        assert.equal(response.headers["accept-ranges"], undefined);
        assert.equal(calls.length, 1, "the retired attachment was not re-fetched");
        assert.ok(diskResult);
        assert.equal(diskResult.signal.aborted, false, "epoch rejection must release its own descriptor");
        assert.equal(diskResult.stream.closed, true, "the rejected disk stream closed before the response");
        assertClosedDescriptor(diskResult.fd);
    } finally {
        // Release the exact descriptor even if an assertion fails.
        if (diskResult && !diskResult.stream.closed) {
            const { stream } = diskResult;
            await new Promise<void>(resolve => {
                stream.once("close", resolve);
                stream.destroy();
            });
        }
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route honors byte ranges on memory misses and descriptor-backed cache hits", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("0123456789");
    const bytes = Buffer.concat([JPEG_SIGNATURE, Buffer.from("0123456789")]);
    const mediaCache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: (messageId, mediaID) => (messageId === ATT.messageId && mediaID === ATT.mediaID ? ATT : undefined),
        fetchImpl: impl,
        logger
    });
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache,
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    const request = (method: "GET" | "HEAD", range: string) =>
        app.inject({
            method,
            url: attachmentUrl(ATT),
            headers: { ...PASSWORD_HEADERS, range }
        });

    try {
        const memoryRange = await request("GET", "bytes=3-6");
        assert.equal(memoryRange.statusCode, 206);
        assert.equal(memoryRange.body, "0123");
        assert.equal(memoryRange.headers["content-range"], `bytes 3-6/${bytes.length}`);
        assert.equal(memoryRange.headers["content-length"], "4");
        assert.equal(memoryRange.headers["accept-ranges"], "bytes");
        assert.match(memoryRange.headers["content-type"] as string, /image\/jpeg/);
        assert.equal(memoryRange.headers["content-disposition"], 'inline; filename="pic.jpg"');
        assert.equal(memoryRange.headers["x-content-type-options"], "nosniff");
        assert.equal(memoryRange.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(memoryRange.headers["cache-control"], "private, no-store");
        assert.equal(calls.length, 1);

        const diskSuffix = await request("GET", "bytes=-3");
        assert.equal(diskSuffix.statusCode, 206);
        assert.equal(diskSuffix.body, "789");
        assert.equal(diskSuffix.headers["content-range"], `bytes 10-12/${bytes.length}`);
        assert.equal(calls.length, 1, "a cached range does not re-fetch media");
        assert.deepEqual(mediaCache.info(), { count: 1, size: bytes.length });

        const openEnded = await request("GET", "bytes=8-");
        assert.equal(openEnded.statusCode, 206);
        assert.equal(openEnded.body, "56789");
        assert.equal(openEnded.headers["content-range"], `bytes 8-12/${bytes.length}`);

        const malformed = await request("GET", "bytes=0-1,3-4");
        assert.equal(malformed.statusCode, 200);
        assert.deepEqual(malformed.rawPayload, bytes, "unsupported multi-ranges fall back to the full body");
        assert.equal(malformed.headers["content-length"], String(bytes.length));
        assert.equal(calls.length, 1);

        const unsatisfiable = await request("GET", "bytes=99-100");
        assert.equal(unsatisfiable.statusCode, 416);
        assert.equal(unsatisfiable.headers["content-range"], `bytes */${bytes.length}`);

        const head = await request("HEAD", "bytes=3-6");
        assert.equal(head.statusCode, 206);
        assert.equal(head.headers["content-range"], `bytes 3-6/${bytes.length}`);
        assert.equal(head.headers["content-length"], "4");
        assert.equal(head.rawPayload.length, 0);
        assert.equal(calls.length, 1);
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route: 404 unauthorized (no oracle), 404 unknown media, 404 when disabled", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("MEDIA");
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    try {
        // No/ wrong password → 404 (indistinguishable from missing media).
        assert.equal((await app.inject({ method: "GET", url: attachmentUrl(ATT) })).statusCode, 404);
        assert.equal(
            (
                await app.inject({
                    method: "GET",
                    url: attachmentUrl(ATT),
                    headers: { authorization: "Bearer no" }
                })
            ).statusCode,
            404
        );
        // Unknown mediaID → 404.
        assert.equal(
            (
                await app.inject({
                    method: "GET",
                    url: `/api/v1/rcs/attachment/${rcsAttachmentGuid("msg-1", "nope", PROVIDER_EPOCH)}/download`,
                    headers: PASSWORD_HEADERS
                })
            ).statusCode,
            404
        );
        assert.equal(calls.length, 0, "no sidecar fetch for unauth/unknown");
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route rejects legacy and stale-epoch ids before lookup or sidecar fetch", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("MEDIA");
    let lookupCalls = 0;
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: {
            getAttachment: () => {
                lookupCalls += 1;
                return ATT;
            }
        },
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    try {
        for (const url of ["/api/v1/rcs/attachment/media-9/download", attachmentUrl(ATT, STALE_PROVIDER_EPOCH)]) {
            const response = await app.inject({ method: "GET", url, headers: PASSWORD_HEADERS });
            assert.equal(response.statusCode, 404);
        }
        assert.equal(lookupCalls, 0, "inactive public ids cannot reach cache lookup");
        assert.equal(calls.length, 0, "inactive public ids cannot reach Google media bytes");
        assert.equal(fs.readdirSync(cacheDir).length, 0);
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route: disabled bridge → 404 (media not exposed)", async () => {
    const cacheDir = tmpDir();
    const { impl } = stubFetch("MEDIA");
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => false,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    try {
        assert.equal(
            (
                await app.inject({
                    method: "GET",
                    url: attachmentUrl(ATT),
                    headers: PASSWORD_HEADERS
                })
            ).statusCode,
            404
        );
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route: sidecar has no bytes (non-2xx) → 404, nothing persisted", async () => {
    const cacheDir = tmpDir();
    const calls: string[] = [];
    // Sidecar answers non-2xx → #fetchMediaBytes returns null → ensureCached returns null → 404.
    const impl = (async (input: Parameters<typeof fetch>[0]) => {
        calls.push(String(input));
        return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger
    });
    try {
        const res = await app.inject({
            method: "GET",
            url: attachmentUrl(ATT),
            headers: PASSWORD_HEADERS
        });
        assert.equal(res.statusCode, 404, "sidecar returned nothing → 404");
        assert.equal(calls.length, 1, "sidecar was actually consulted");
        // A non-2xx fetch must NOT poison the on-disk cache.
        assert.equal(fs.readdirSync(cacheDir).length, 0, "no bytes persisted on a failed fetch");
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route: sidecar fetch throws → 500 (error not leaked)", async () => {
    const cacheDir = tmpDir();
    const capture = makeRcsAttachmentLogCapture();
    const privateAttachment: StoredRcsAttachment = {
        messageId: "private-msg",
        mediaID: "private-media",
        fileName: RCS_ATTACHMENT_PRIVATE_CANARIES[2],
        mimeType: `image/jpeg; label=${RCS_ATTACHMENT_PRIVATE_CANARIES[3]}`,
        sizeBytes: 42,
        decryptionKey: RCS_ATTACHMENT_PRIVATE_CANARIES[6]
    };
    // A network-level failure propagates out of ensureCached. Its pre-sanitizer Error deliberately
    // carries every private input the request assembled, proving the route retains metadata only.
    const impl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const authorization = (init?.headers as Record<string, string> | undefined)?.["Authorization"] ?? "";
        throw Object.assign(
            new Error(
                [
                    String(input),
                    authorization,
                    RCS_ATTACHMENT_PRIVATE_CANARIES[0],
                    RCS_ATTACHMENT_PRIVATE_CANARIES[1],
                    privateAttachment.fileName,
                    RCS_ATTACHMENT_PRIVATE_CANARIES[4],
                    RCS_ATTACHMENT_PRIVATE_CANARIES[7]
                ].join(" | ")
            ),
            {
                code: "ECONNRESET",
                errno: 54,
                status: 502,
                path: RCS_ATTACHMENT_PRIVATE_CANARIES[4],
                sql: RCS_ATTACHMENT_PRIVATE_CANARIES[8]
            }
        );
    }) as unknown as typeof fetch;
    const mediaCache = new RcsMediaCache({
        cacheDir,
        sidecar: {
            baseUrl: () => RCS_ATTACHMENT_PRIVATE_CANARIES[5],
            secret: RCS_ATTACHMENT_PRIVATE_CANARIES[6]
        },
        lookup: (messageId, mediaID) =>
            messageId === privateAttachment.messageId && mediaID === privateAttachment.mediaID
                ? privateAttachment
                : undefined,
        fetchImpl: impl,
        logger: capture.logger
    });
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(privateAttachment),
        mediaCache,
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw" },
        logger: capture.logger
    });
    try {
        const res = await app.inject({
            method: "GET",
            url: attachmentUrl(privateAttachment),
            headers: PASSWORD_HEADERS
        });
        assert.equal(res.statusCode, 500, "fetch rejection surfaces as 500, not a hang or leak");
        const requestId = assertGenericInternalError(res.json(), RCS_ATTACHMENT_PRIVATE_CANARIES);
        for (const canary of RCS_ATTACHMENT_PRIVATE_CANARIES) {
            assert.equal(res.body.includes(canary), false, `private canary leaked into response: ${canary}`);
        }
        assert.equal(fs.readdirSync(cacheDir).length, 0, "nothing persisted when the fetch throws");
        assertReviewedRcsAttachmentLogs(capture, [
            {
                level: "error",
                message: `http request failed; requestId=${requestId}; ` + "code=ECONNRESET errno=54 status=502"
            }
        ]);
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("rcs attachment route locks out after repeated bad passwords (audit F8)", async () => {
    const cacheDir = tmpDir();
    const { impl } = stubFetch("MEDIA");
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => true,
        currentProviderEpoch: () => PROVIDER_EPOCH,
        auth: { password: "pw", rateLimiter: new RateLimiter(3, 60_000) },
        logger
    });
    try {
        for (let i = 0; i < 3; i++) {
            assert.equal(
                (
                    await app.inject({
                        method: "GET",
                        url: attachmentUrl(ATT),
                        headers: { authorization: "Bearer bad" }
                    })
                ).statusCode,
                404
            );
        }
        const locked = await app.inject({
            method: "GET",
            url: attachmentUrl(ATT),
            headers: PASSWORD_HEADERS
        });
        assert.equal(locked.statusCode, 403, "locked out after too many failures");
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("RCS attachment route unexpected failures use correlated error boundaries", () => {
    const sourcePath = new URL("../src/api/rcsAttachmentRoutes.ts", import.meta.url);
    const source = fs.readFileSync(sourcePath, "utf8");
    const sourceFile = ts.createSourceFile(sourcePath.pathname, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "createInternalErrorEnvelope"
        ) {
            calls.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    assert.equal(calls.length, 2, "audit both RCS attachment route unexpected-failure boundaries");
    for (const call of calls) {
        const [loggerArg, errorArg, contextArg] = call.arguments;
        assert.equal(loggerArg?.getText(sourceFile), "deps.logger");
        assert.equal(errorArg?.getText(sourceFile), "e");
        assert.equal(contextArg?.getText(sourceFile), '{ kind: "http-request" }');
    }
});
