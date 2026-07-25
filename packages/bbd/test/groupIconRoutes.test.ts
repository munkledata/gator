import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mountGroupIconRoute } from "../src/api/groupIconRoutes";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger } from "../src/core/logger";
import { RateLimiter } from "../src/api/auth";
import type { AuthConfig } from "../src/api/execute";

const logger = createConsoleLogger("t", { level: "fatal" });

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `bbd-icon-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

class FakeTransport implements PrivateApiTransport {
    connected = true;
    lastRequest?: TransportRequest;
    response: TransportResponse = { identifier: "GUID-1" };
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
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

async function buildApp(opts: { transport?: FakeTransport; stagingDir?: string; auth?: AuthConfig } = {}): Promise<{ app: FastifyInstance; transport: FakeTransport }> {
    const app = Fastify();
    app.register(fastifyMultipart, { throwFileSizeLimit: false, limits: { fileSize: 1024, files: 1, fields: 20 } });
    const transport = opts.transport ?? new FakeTransport();
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), logger), logger);
    mountGroupIconRoute(app, { sender, auth: opts.auth ?? { password: "pw" }, logger, imessageStagingDir: opts.stagingDir });
    await app.ready();
    return { app, transport };
}

const BOUNDARY = "----bbd-icon-boundary";

/** Hand-rolled multipart body: text fields first, then the `icon` file — the order the RN client uses. */
function multipartBody(fields: Record<string, string>, file?: { name: string; mime: string; data: string }): Buffer {
    let body = "";
    for (const [k, v] of Object.entries(fields)) {
        body += `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
    }
    if (file) {
        body +=
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="icon"; filename="${file.name}"\r\n` +
            `Content-Type: ${file.mime}\r\n\r\n${file.data}\r\n`;
    }
    return Buffer.from(body + `--${BOUNDARY}--\r\n`);
}

const MULTIPART_HEADERS = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
const url = (guid: string) => `/api/v1/chat/${encodeURIComponent(guid)}/icon?password=pw`;

test("SET group icon streams the image, sends update-group-photo BY PATH, and cleans up after the ack", async () => {
    const stagingDir = tmpDir();
    const { app, transport } = await buildApp({ stagingDir });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("iMessage;-;chat1"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ name: "pic.png" }, { name: "pic.png", mime: "image/png", data: "PNGBYTES" })
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().data.updated, true);
        assert.equal(transport.lastRequest?.action, "update-group-photo");
        const data = transport.lastRequest?.data as Record<string, unknown>;
        assert.equal(data.chatGuid, "iMessage;-;chat1");
        const sentPath = String(data.filePath);
        assert.ok(sentPath.startsWith(stagingDir), `helper path ${sentPath} is inside the staging dir`);
        // The temp file is deleted after the helper acks (the helper read it during the call). The
        // cleanup runs just after the response is flushed, so let the pending `finally` settle.
        for (let i = 0; i < 100 && fs.existsSync(sentPath); i++) await new Promise(r => setImmediate(r));
        assert.equal(fs.existsSync(sentPath), false, "temp file removed after the ack");
    } finally {
        await app.close();
    }
});

test("a path-traversal filename is flattened to its basename before staging", async () => {
    const stagingDir = tmpDir();
    const { app, transport } = await buildApp({ stagingDir });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "../../evil.png", mime: "image/png", data: "X" })
        });
        assert.equal(res.statusCode, 200);
        // The helper request captured the (already-cleaned-up) staged path; assert on its shape.
        const sentPath = String((transport.lastRequest?.data as Record<string, unknown>).filePath);
        assert.ok(sentPath.startsWith(stagingDir), "file did not escape the staging dir");
        assert.equal(path.basename(sentPath), "evil.png");
    } finally {
        await app.close();
    }
});

test("SET group icon rejects a request with no file part (400)", async () => {
    const { app } = await buildApp({ stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ name: "x.png" })
        });
        assert.equal(res.statusCode, 400);
        assert.match(res.json().error.message, /no file part/);
    } finally {
        await app.close();
    }
});

test("SET group icon rejects a non-multipart body (400)", async () => {
    const { app } = await buildApp({ stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: { "content-type": "application/json" },
            payload: JSON.stringify({})
        });
        assert.equal(res.statusCode, 400);
        assert.match(res.json().error.message, /multipart/);
    } finally {
        await app.close();
    }
});

test("SET group icon: over-limit file → 400", async () => {
    const { app } = await buildApp({ stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "big.png", mime: "image/png", data: "x".repeat(2048) })
        });
        assert.equal(res.statusCode, 400);
        assert.match(res.json().error.message, /maximum size/);
    } finally {
        await app.close();
    }
});

test("SET group icon: 401 without a password", async () => {
    const { app } = await buildApp({ stagingDir: tmpDir() });
    try {
        const res = await app.inject({
            method: "POST",
            url: "/api/v1/chat/c/icon",
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "x.png", mime: "image/png", data: "X" })
        });
        assert.equal(res.statusCode, 401);
    } finally {
        await app.close();
    }
});

test("SET group icon: 403 when the rate limiter has locked the client", async () => {
    // Pre-seed a limiter to the locked state for the loopback key `app.inject` presents,
    // so auth short-circuits to FORBIDDEN before any upload work — the distinct 403 branch.
    const rateLimiter = new RateLimiter(1, 60_000);
    rateLimiter.recordFailure("127.0.0.1"); // count reaches maxFailures(1) → locked
    const { app } = await buildApp({ stagingDir: tmpDir(), auth: { password: "pw", rateLimiter } });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("c"), // even WITH the correct password, a locked key is refused
            headers: MULTIPART_HEADERS,
            payload: multipartBody({}, { name: "x.png", mime: "image/png", data: "X" })
        });
        assert.equal(res.statusCode, 403);
        assert.equal(res.json().error.type, "rate_limit");
    } finally {
        await app.close();
    }
});

test("SET group icon: a helper failure surfaces as 500, not a false-positive 200", async () => {
    // The transport acks with an error, so MessageSender.setGroupPhoto throws → the route's
    // catch/500 branch. Without it the upload would report success despite the helper failing.
    const stagingDir = tmpDir();
    const transport = new FakeTransport();
    transport.response = { error: "boom" };
    const { app } = await buildApp({ stagingDir, transport });
    try {
        const res = await app.inject({
            method: "POST",
            url: url("iMessage;-;chat1"),
            headers: MULTIPART_HEADERS,
            payload: multipartBody({ name: "pic.png" }, { name: "pic.png", mime: "image/png", data: "PNGBYTES" })
        });
        assert.equal(res.statusCode, 500);
        assert.match(res.json().error.message, /boom/);
        // The temp file is still cleaned up on the error path (the `finally` in the route).
        for (let i = 0; i < 100 && fs.readdirSync(stagingDir).length > 0; i++) await new Promise(r => setImmediate(r));
        assert.equal(fs.readdirSync(stagingDir).length, 0, "staged temp dir removed even after a helper failure");
    } finally {
        await app.close();
    }
});
