import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mountAttachmentUploadRoute, type AttachmentUploadDeps } from "../src/api/attachmentUploadRoutes";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import { RcsSender } from "../src/rcs/RcsSender";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { RateLimiter } from "../src/api/auth";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("t", { level: "fatal" });

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `bbd-upload-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    lastRequest?: TransportRequest;
    sends = 0;
    response: TransportResponse = { identifier: "GUID-1" };
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        this.sends++;
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

class FakeRunner implements AppleScriptRunner {
    async run(): Promise<string> {
        return "";
    }
}

/** A sidecar fetch stub for the RCS branch — records the request, returns a canned send outcome. */
function stubSidecarFetch(response: { ok: boolean; status?: number; body?: unknown }) {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response(JSON.stringify(response.body ?? {}), { status: response.ok ? 200 : response.status ?? 500 });
    }) as unknown as typeof fetch;
    return { impl, calls };
}

interface BuildOpts {
    transport?: FakeTransport;
    stagingDir?: string;
    rcs?: { fetchImpl: typeof fetch };
    onRcsSendError?: AttachmentUploadDeps["onRcsSendError"];
    idempotency?: IdempotencyCache<SendResult>;
    rcsActive?: () => boolean;
    rcsReady?: () => boolean;
    rcsMediaMaxBytes?: number;
    rateLimiter?: RateLimiter;
}

async function buildApp(opts: BuildOpts = {}): Promise<FastifyInstance> {
    const app = Fastify();
    // Same registration shape as backend.ts (tiny fileSize so the truncation path is testable).
    app.register(fastifyMultipart, { throwFileSizeLimit: false, limits: { fileSize: 1024, files: 1, fields: 20 } });
    const transport = opts.transport ?? new FakeTransport();
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), logger), logger);
    const rcsSender = opts.rcs
        ? new RcsSender({ source: () => ({ baseUrl: () => "http://127.0.0.1:9999", secret: "s3cr3t" }), logger, fetchImpl: opts.rcs.fetchImpl })
        : null;
    mountAttachmentUploadRoute(app, {
        sender,
        rcsSender,
        rcsActive: opts.rcsActive ?? (() => rcsSender != null),
        rcsReady: opts.rcsReady,
        rcsMediaMaxBytes: opts.rcsMediaMaxBytes,
        onRcsSendError: opts.onRcsSendError,
        idempotency: opts.idempotency,
        auth: { password: "pw", rateLimiter: opts.rateLimiter },
        logger,
        imessageStagingDir: opts.stagingDir
    });
    await app.ready();
    return app;
}

const BOUNDARY = "----bbd-test-boundary";

/** Hand-rolled multipart body: text fields first, then the file — the order the real client uses. */
function multipartBody(fields: Record<string, string>, file?: { name: string; mime: string; data: string }): Buffer {
    let body = "";
    for (const [k, v] of Object.entries(fields)) {
        body += `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
    }
    if (file) {
        body +=
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="attachment"; filename="${file.name}"\r\n` +
            `Content-Type: ${file.mime}\r\n\r\n${file.data}\r\n`;
    }
    return Buffer.from(body + `--${BOUNDARY}--\r\n`);
}

const MULTIPART_HEADERS = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
const URL_ = "/api/v1/message/attachment/upload";

test("iMessage upload: streams to the staging dir, sends BY PATH, and defers cleanup for imagent", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const app = await buildApp({ transport, stagingDir });
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "iMessage;-;+1555", tempGuid: "tmp-1" }, { name: "vid.mov", mime: "video/quicktime", data: "MOVBYTES" })
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().data.guid, "GUID-1");

        const data = transport.lastRequest?.data as Record<string, unknown>;
        assert.equal(transport.lastRequest?.action, "send-attachment");
        assert.equal(data.chatGuid, "iMessage;-;+1555");
        assert.equal(data.attachmentName, "vid.mov");
        assert.equal(data.tempGuid, "tmp-1");
        // Sent by path, and the path lives inside the sandbox-readable staging dir.
        const sentPath = String(data.filePath);
        assert.ok(sentPath.startsWith(stagingDir), `helper path ${sentPath} is inside the staging dir`);
        // Deferred cleanup: imagent uploads the file to MMCS AFTER we respond, so it must still exist.
        assert.equal(fs.readFileSync(sentPath, "utf8"), "MOVBYTES");
    } finally {
        await app.close();
    }
});

test("a path-traversal filename is flattened to its basename before staging", async () => {
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    const app = await buildApp({ transport, stagingDir });
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "c" }, { name: "../../evil.bin", mime: "application/octet-stream", data: "X" })
        });
        assert.equal(res.statusCode, 200);
        const sentPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        assert.ok(sentPath.startsWith(stagingDir), "file did not escape the staging dir");
        assert.equal(path.basename(sentPath), "evil.bin");
    } finally {
        await app.close();
    }
});

test("RCS upload (no tempGuid) relays base64 to the sidecar synchronously and acks its tmpID", async () => {
    const { impl, calls } = stubSidecarFetch({ ok: true, body: { status: "SUCCESS", tmpID: "sidecar-tmp", type: "RCS" } });
    const app = await buildApp({ rcs: { fetchImpl: impl }, stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "RCS;-;conv-1" }, { name: "pic.jpg", mime: "image/jpeg", data: "JPGBYTES" })
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().data.guid, "sidecar-tmp");
        assert.equal(res.json().data.viaPrivateApi, false);
        assert.equal(calls.length, 1);
        assert.match(calls[0]!.url, /\/send-media$/);
        assert.equal(calls[0]!.body.conversationID, "conv-1");
        assert.equal(calls[0]!.body.fileName, "pic.jpg");
        assert.equal(calls[0]!.body.mimeType, "image/jpeg");
        assert.equal(Buffer.from(String(calls[0]!.body.dataBase64), "base64").toString(), "JPGBYTES");
    } finally {
        await app.close();
    }
});

test("RCS upload (no tempGuid) stays synchronous: a sidecar send failure surfaces as a 500", async () => {
    // Without a tempGuid there is no immediate-ack/background path — the relay is awaited inline,
    // so a sidecar rejection must throw and be caught into the 500 envelope (never a false 200).
    const { impl, calls } = stubSidecarFetch({ ok: false, status: 502 });
    const app = await buildApp({ rcs: { fetchImpl: impl }, stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "RCS;-;conv-1" }, { name: "pic.jpg", mime: "image/jpeg", data: "JPGBYTES" })
        });
        assert.equal(res.statusCode, 500);
        assert.match(res.json().error.message, /502/); // the sidecar failure is surfaced, not swallowed
        assert.equal(calls.length, 1); // it really did dial the sidecar (synchronous relay)
    } finally {
        await app.close();
    }
});

test("RCS upload with tempGuid acks IMMEDIATELY; a background send failure reports via onRcsSendError (retryable)", async () => {
    const { impl } = stubSidecarFetch({ ok: false, status: 502 });
    const reported: { tempGuid: string; chatGuid: string; errorCode: number; retryable?: boolean }[] = [];
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir: tmpDir(),
        onRcsSendError: (tempGuid, chatGuid, errorCode, retryable) =>
            void reported.push({ tempGuid, chatGuid, errorCode, retryable })
    });
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "RCS;-;conv-1", tempGuid: "tmp-7" }, { name: "pic.jpg", mime: "image/jpeg", data: "JPG" })
        });
        // Acked with the app's tempGuid even though the relay will fail — that's the contract.
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().data.guid, "tmp-7");

        // The failure lands asynchronously on the message-send-error channel, keyed by tempGuid.
        // A sidecar 502 is a SEND-PHASE bridge failure → flagged retryable for the app's auto-retry.
        for (let i = 0; i < 100 && reported.length === 0; i++) await new Promise(r => setImmediate(r));
        assert.deepEqual(reported, [{ tempGuid: "tmp-7", chatGuid: "RCS;-;conv-1", errorCode: 502, retryable: true }]);
    } finally {
        await app.close();
    }
});

test("sidecar child down (rcsReady false) → fast 503 bridge_unavailable, retryable, no dispatch", async () => {
    const { impl, calls } = stubSidecarFetch({ ok: true, body: { status: "SUCCESS", tmpID: "t", type: "RCS" } });
    const app = await buildApp({ rcs: { fetchImpl: impl }, stagingDir: tmpDir(), rcsReady: () => false });
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "RCS;-;conv-1", tempGuid: "tmp-x" }, { name: "pic.jpg", mime: "image/jpeg", data: "JPG" })
        });
        assert.equal(res.statusCode, 503);
        assert.equal(res.json().error.type, "bridge_unavailable");
        assert.equal(res.json().error.retryable, true);
        assert.equal(calls.length, 0); // never dialed the dead sidecar
    } finally {
        await app.close();
    }
});

test("config drift (rcsActive true but no wired rcsSender) → 500 RCS bridge unavailable, no dispatch", async () => {
    // If the bridge is reported active yet no sender was wired (misconfiguration), an RCS guid can
    // never dispatch — fail fast and specifically rather than falling through to the iMessage path.
    const app = await buildApp({ rcsActive: () => true, stagingDir: tmpDir() }); // no `rcs` → rcsSender is null
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "RCS;-;conv-1", tempGuid: "tmp-drift" }, { name: "pic.jpg", mime: "image/jpeg", data: "JPG" })
        });
        assert.equal(res.statusCode, 500);
        assert.match(res.json().error.message, /RCS bridge unavailable/);
    } finally {
        await app.close();
    }
});

test("RCS media over the platform cap → permanent 413 BEFORE the base64 read, no dispatch", async () => {
    const { impl, calls } = stubSidecarFetch({ ok: true, body: { status: "SUCCESS", tmpID: "t", type: "RCS" } });
    const app = await buildApp({ rcs: { fetchImpl: impl }, stagingDir: tmpDir(), rcsMediaMaxBytes: 4 });
    try {
        const res = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "RCS;-;conv-1", tempGuid: "tmp-big" }, { name: "big.jpg", mime: "image/jpeg", data: "MORETHAN4" })
        });
        assert.equal(res.statusCode, 413);
        assert.equal(res.json().error.type, "media_too_large");
        assert.equal(res.json().error.retryable, false);
        assert.equal(calls.length, 0);
    } finally {
        await app.close();
    }
});

test("a same-tempGuid retry replays the first ack — the file is dispatched exactly once", async () => {
    // The app's outgoing queue re-uploads a failed/ack-lost send under the SAME tempGuid; the
    // idempotency cache must absorb the duplicate so the recipient never gets the picture twice.
    const transport = new FakeTransport();
    const app = await buildApp({ transport, stagingDir: tmpDir(), idempotency: new IdempotencyCache<SendResult>() });
    try {
        const send = () =>
            app.inject({
                method: "POST",
                url: `${URL_}?password=pw`,
                headers: MULTIPART_HEADERS,
                payload: multipartBody({ chatGuid: "iMessage;-;+1555", tempGuid: "tmp-idem" }, { name: "pic.jpg", mime: "image/jpeg", data: "JPG" })
            });
        const first = await send();
        const second = await send();
        assert.equal(first.statusCode, 200);
        assert.equal(second.statusCode, 200);
        assert.equal(second.json().data.guid, first.json().data.guid); // replayed ack
        assert.equal(transport.sends, 1); // dispatched once — no duplicate to the recipient
    } finally {
        await app.close();
    }
});

test("an RCS background failure EVICTS the cached ack so a same-tempGuid retry re-dispatches", async () => {
    // The immediate-ack path caches a synthetic success before the relay runs. When the relay
    // fails, that entry must be evicted — otherwise the app's retry (same tempGuid, inside the
    // TTL) replays the stale "success" and the picture is silently never sent.
    const { impl, calls } = stubSidecarFetch({ ok: false, status: 502 });
    const reported: string[] = [];
    const app = await buildApp({
        rcs: { fetchImpl: impl },
        stagingDir: tmpDir(),
        idempotency: new IdempotencyCache<SendResult>(),
        onRcsSendError: tempGuid => void reported.push(tempGuid)
    });
    try {
        const send = () =>
            app.inject({
                method: "POST",
                url: `${URL_}?password=pw`,
                headers: MULTIPART_HEADERS,
                payload: multipartBody({ chatGuid: "RCS;-;conv-1", tempGuid: "tmp-evict" }, { name: "pic.jpg", mime: "image/jpeg", data: "JPG" })
            });
        const first = await send();
        assert.equal(first.statusCode, 200);
        // Wait for the background failure to land (it evicts, then reports).
        for (let i = 0; i < 100 && reported.length === 0; i++) await new Promise(r => setImmediate(r));
        assert.deepEqual(reported, ["tmp-evict"]);
        assert.equal(calls.length, 1);

        const second = await send();
        assert.equal(second.statusCode, 200);
        for (let i = 0; i < 100 && reported.length < 2; i++) await new Promise(r => setImmediate(r));
        // Re-dispatched (a second sidecar call) — the stale cached ack did not swallow the retry.
        assert.equal(calls.length, 2);
    } finally {
        await app.close();
    }
});

test("400s: not multipart, no file part, missing chatGuid, over-limit file", async () => {
    const app = await buildApp({ stagingDir: tmpDir() });
    try {
        const notMultipart = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: { "content-type": "application/json" },
            payload: JSON.stringify({ chatGuid: "c" })
        });
        assert.equal(notMultipart.statusCode, 400);
        assert.match(notMultipart.json().error.message, /multipart/);

        const noFile = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "c" })
        });
        assert.equal(noFile.statusCode, 400);
        assert.match(noFile.json().error.message, /no file part/);

        const noChat = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "a.bin", mime: "application/octet-stream", data: "X" })
        });
        assert.equal(noChat.statusCode, 400);
        assert.match(noChat.json().error.message, /missing chatGuid/);

        // Over the (test-sized 1 KiB) limit: busboy truncates instead of throwing → clean 400.
        const tooBig = await app.inject({
            method: "POST",
            url: `${URL_}?password=pw`,
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ chatGuid: "c" }, { name: "big.bin", mime: "application/octet-stream", data: "x".repeat(2048) })
        });
        assert.equal(tooBig.statusCode, 400);
        assert.match(tooBig.json().error.message, /maximum size/);
    } finally {
        await app.close();
    }
});

test("auth: 401 without/with a wrong password; lockout → 403 (audit F8)", async () => {
    // Allow two failures before lockout so we can drive BOTH 401 shapes (missing + wrong) first.
    const app = await buildApp({ stagingDir: tmpDir(), rateLimiter: new RateLimiter(2, 60_000) });
    try {
        const payload = () => multipartBody({ chatGuid: "c" }, { name: "a.bin", mime: "application/octet-stream", data: "X" });
        // No password param at all → missing credential → 401 (not a lockout yet).
        const missing = await app.inject({ method: "POST", url: URL_, headers: MULTIPART_HEADERS, payload: payload() });
        assert.equal(missing.statusCode, 401);
        const first = await app.inject({ method: "POST", url: `${URL_}?password=wrong`, headers: MULTIPART_HEADERS, payload: payload() });
        assert.equal(first.statusCode, 401);
        const locked = await app.inject({ method: "POST", url: `${URL_}?password=wrong`, headers: MULTIPART_HEADERS, payload: payload() });
        assert.equal(locked.statusCode, 403);
        assert.equal(locked.json().error.type, "rate_limit");
    } finally {
        await app.close();
    }
});
