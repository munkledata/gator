import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { mountChatBackgroundRoutes } from "../src/api/chatBackgroundRoutes";
import type { ChatReader } from "../src/data/imessage/ChatReader";
import { RateLimiter } from "../src/api/auth";

const BG_GUID = "A2EA440B-8005-460A-A0DC-3E5CC25F0DEB";
const PASSWORD_HEADERS = { authorization: "Bearer pw" };

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `bbd-chatbg-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

// Real binary plist (as stored in chat.properties), minted via plutil — same as transcriptBackground.test.ts.
function binaryPlist(dictInnerXml: string): Buffer {
    const dir = tmpDir();
    try {
        const xmlPath = path.join(dir, "in.plist");
        const binPath = path.join(dir, "out.plist");
        fs.writeFileSync(
            xmlPath,
            `<?xml version="1.0" encoding="UTF-8"?>` +
                `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
                `<plist version="1.0"><dict>${dictInnerXml}</dict></plist>`
        );
        execFileSync("/usr/bin/plutil", ["-convert", "binary1", xmlPath, "-o", binPath]);
        return fs.readFileSync(binPath);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function fakeChatReader(blob: Buffer | null): ChatReader {
    return { getPropertiesBlob: () => blob } as unknown as ChatReader;
}

/** App with the route mounted over a chat whose background is BG_GUID, pre-extracted into cacheDir. */
function appWithBackground(opts?: { blob?: Buffer | null; jpegBytes?: string; rateLimiter?: RateLimiter }) {
    const cacheDir = tmpDir();
    const blob =
        opts && "blob" in opts
            ? opts.blob ?? null
            : binaryPlist(`<key>backgroundChannelGUID</key><string>${BG_GUID}</string>`);
    if (opts?.jpegBytes !== undefined) fs.writeFileSync(path.join(cacheDir, `${BG_GUID}.jpg`), opts.jpegBytes);
    const app = Fastify();
    mountChatBackgroundRoutes(app, {
        chatReader: fakeChatReader(blob),
        messagesDir: tmpDir(), // no TranscriptBackgroundCache here — the cacheDir hit is the path under test
        cacheDir,
        auth: { password: "pw", rateLimiter: opts?.rateLimiter }
    });
    return app;
}

test("serves the cached background JPEG with the channel GUID as ETag", async () => {
    const app = appWithBackground({ jpegBytes: "JPEG-BYTES" });
    try {
        const res = await app.inject({ method: "GET", url: "/api/v1/chat/any-chat/background", headers: PASSWORD_HEADERS });
        assert.equal(res.statusCode, 200);
        assert.match(res.headers["content-type"] as string, /image\/jpeg/);
        assert.equal(res.headers["etag"], `"${BG_GUID}"`);
        assert.match(res.headers["cache-control"] as string, /must-revalidate/);
        assert.equal(res.headers["x-content-type-options"], "nosniff");
        assert.equal(res.headers["referrer-policy"], "no-referrer");
        assert.equal(res.headers["content-security-policy"], "default-src 'none'; sandbox");
        assert.equal(res.body, "JPEG-BYTES");
    } finally {
        await app.close();
    }
});

test("If-None-Match on the channel GUID → 304 with no body (strong and weak forms)", async () => {
    const app = appWithBackground({ jpegBytes: "JPEG-BYTES" });
    try {
        for (const inm of [
            `"${BG_GUID}"`,
            `W/"${BG_GUID}"`,
            `"other", "${BG_GUID}"`,
            `"other", W/"${BG_GUID}"`
        ]) {
            const res = await app.inject({
                method: "GET",
                url: "/api/v1/chat/any-chat/background",
                headers: { ...PASSWORD_HEADERS, "if-none-match": inm }
            });
            assert.equal(res.statusCode, 304, `for If-None-Match: ${inm}`);
            assert.equal(res.headers["etag"], `"${BG_GUID}"`);
            assert.equal(res.body, "");
        }
        // A stale ETag still gets the full body.
        const res = await app.inject({
            method: "GET",
            url: "/api/v1/chat/any-chat/background",
            headers: { ...PASSWORD_HEADERS, "if-none-match": `"old-guid"` }
        });
        assert.equal(res.statusCode, 200);
    } finally {
        await app.close();
    }
});

test("bad password → 404 (not 401: no password/guid oracle, audit F8)", async () => {
    const app = appWithBackground({ jpegBytes: "JPEG-BYTES" });
    try {
        for (const headers of [undefined, { authorization: "Bearer wrong" }]) {
            const res = await app.inject({ method: "GET", url: "/api/v1/chat/any-chat/background", headers });
            assert.equal(res.statusCode, 404);
        }
    } finally {
        await app.close();
    }
});

test("repeated bad passwords lock out with 403 (audit F8)", async () => {
    const app = appWithBackground({ jpegBytes: "JPEG-BYTES", rateLimiter: new RateLimiter(1, 60_000) });
    try {
        const first = await app.inject({
            method: "GET",
            url: "/api/v1/chat/any-chat/background",
            headers: { authorization: "Bearer wrong" }
        });
        assert.equal(first.statusCode, 404);
        const locked = await app.inject({
            method: "GET",
            url: "/api/v1/chat/any-chat/background",
            headers: { authorization: "Bearer wrong" }
        });
        assert.equal(locked.statusCode, 403);
        // The lockout applies even with the RIGHT password (it is keyed on the client, not the guess).
        const stillLocked = await app.inject({
            method: "GET",
            url: "/api/v1/chat/any-chat/background",
            headers: PASSWORD_HEADERS
        });
        assert.equal(stillLocked.statusCode, 403);
    } finally {
        await app.close();
    }
});

test("404 when the chat has no background, and when the asset is not extractable", async () => {
    // No background key in the properties blob (and a chat with no blob at all).
    for (const blob of [binaryPlist(`<key>pv</key><integer>34</integer>`), null]) {
        const app = appWithBackground({ blob, jpegBytes: "JPEG-BYTES" });
        try {
            const res = await app.inject({
                method: "GET",
                url: "/api/v1/chat/any-chat/background",
                headers: PASSWORD_HEADERS
            });
            assert.equal(res.statusCode, 404);
        } finally {
            await app.close();
        }
    }
    // Background set, but no cached JPEG and no source archive → 404 (asset not available yet).
    const app = appWithBackground();
    try {
        const res = await app.inject({ method: "GET", url: "/api/v1/chat/any-chat/background", headers: PASSWORD_HEADERS });
        assert.equal(res.statusCode, 404);
    } finally {
        await app.close();
    }
});
