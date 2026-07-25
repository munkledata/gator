import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mountRcsAttachmentRoutes, type RcsAttachmentLookup } from "../src/api/rcsAttachmentRoutes";
import { RcsMediaCache, type RcsMediaSource } from "../src/rcs/RcsMediaCache";
import type { StoredRcsAttachment } from "../src/rcs/RcsCacheStore";
import { RateLimiter } from "../src/api/auth";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("t", { level: "fatal" });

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
    return { getAttachmentByMediaId: id => (att && id === att.mediaID ? att : undefined) };
}
const fakeSidecar: RcsMediaSource = { baseUrl: () => "http://127.0.0.1:9999", secret: "s3cr3t" };

/** A fetch stub that records call count + the requested URL/headers, returning fixed bytes. */
function stubFetch(bytes: string) {
    const calls: { url: string; auth: string | null }[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url, auth: headers["Authorization"] ?? null });
        return new Response(Buffer.from(bytes), { status: 200, headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    return { impl, calls };
}

/** Build the shared media cache the route now delegates to (fake sidecar + lookup). */
function makeMediaCache(cacheDir: string, impl: typeof fetch, att: StoredRcsAttachment | null): RcsMediaCache {
    return new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: id => (att && id === att.mediaID ? att : undefined),
        fetchImpl: impl,
        logger
    });
}

test("rcs attachment route fetches via the sidecar, streams bytes, then serves the 2nd call FROM CACHE", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("MEDIA");
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => true,
        auth: { password: "pw" },
        logger
    });
    try {
        const first = await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=pw" });
        assert.equal(first.statusCode, 200);
        assert.equal(first.body, "MEDIA");
        assert.match(first.headers["content-type"] as string, /image\/jpeg/);
        assert.equal(calls.length, 1, "sidecar fetched once");
        // The sidecar request carried the bearer + the decryptionKey (base64) + mime.
        assert.equal(calls[0]!.auth, "Bearer s3cr3t");
        assert.match(calls[0]!.url, /\/media\/media-9\?/);
        assert.match(calls[0]!.url, /key=a2V5/);
        assert.match(calls[0]!.url, /mime=image%2Fjpeg/);
        // The bytes were persisted to the on-disk cache.
        assert.equal(fs.readdirSync(cacheDir).length, 1);

        const second = await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=pw" });
        assert.equal(second.statusCode, 200);
        assert.equal(second.body, "MEDIA");
        assert.equal(calls.length, 1, "second call served from cache — sidecar NOT re-hit");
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
        auth: { password: "pw" },
        logger
    });
    try {
        // No/ wrong password → 404 (indistinguishable from missing media).
        assert.equal((await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download" })).statusCode, 404);
        assert.equal((await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=no" })).statusCode, 404);
        // Unknown mediaID → 404.
        assert.equal((await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/nope/download?password=pw" })).statusCode, 404);
        assert.equal(calls.length, 0, "no sidecar fetch for unauth/unknown");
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
        auth: { password: "pw" },
        logger
    });
    try {
        assert.equal((await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=pw" })).statusCode, 404);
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
        auth: { password: "pw" },
        logger
    });
    try {
        const res = await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=pw" });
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
    // A network-level failure (fetch rejects) propagates out of ensureCached → route 500s.
    const impl = (async () => {
        throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const app = Fastify();
    mountRcsAttachmentRoutes(app, {
        cache: fakeCache(ATT),
        mediaCache: makeMediaCache(cacheDir, impl, ATT),
        enabled: () => true,
        auth: { password: "pw" },
        logger
    });
    try {
        const res = await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=pw" });
        assert.equal(res.statusCode, 500, "fetch rejection surfaces as 500, not a hang or leak");
        // The raw error text must not bleed into the response body.
        assert.doesNotMatch(res.body, /ECONNREFUSED/, "internal error detail is not leaked to the client");
        assert.equal(fs.readdirSync(cacheDir).length, 0, "nothing persisted when the fetch throws");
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
        auth: { password: "pw", rateLimiter: new RateLimiter(3, 60_000) },
        logger
    });
    try {
        for (let i = 0; i < 3; i++) {
            assert.equal((await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=bad" })).statusCode, 404);
        }
        const locked = await app.inject({ method: "GET", url: "/api/v1/rcs/attachment/media-9/download?password=pw" });
        assert.equal(locked.statusCode, 403, "locked out after too many failures");
    } finally {
        await app.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});
