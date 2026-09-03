import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import Fastify from "fastify";
import { Server as SocketIOServer } from "socket.io";
import { io as connectSocketIo, type Socket } from "socket.io-client";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { mountSocket } from "../src/api/socketAdapter";
import { createConsoleLogger } from "../src/core/logger";
import { ErrorReportStore } from "../src/errors/ErrorReportStore";
import { buildErrorReportOperations, ErrorReportRateLimiter } from "../src/api/operations/errorReportOperations";
import { buildCoreOperations } from "../src/api/operations/coreOperations";

const ctx = { logger: createConsoleLogger("t", { level: "fatal" }) };
const PASSWORD = "pw";
const LOCAL_TOKEN = "local-report-token";
const ERROR_REPORT_UPLOAD_FIXTURE_SHA256 = "ee0505e0a7a810e88bb2e5ddc6b7ecdd51410b4405cda54954d9292284e2a359";

interface ErrorReportUploadFixture {
    reports: Array<{
        level: string;
        message: string;
        stack?: string;
        tag?: string;
        meta?: string;
        timestamp: number;
    }>;
    appVersion?: string;
    platform?: string;
    osVersion?: string;
}

function readErrorReportUploadFixture(): ErrorReportUploadFixture {
    const bytes = fs.readFileSync(new URL("./fixtures/contract/v1/errorReports.upload.gator.json", import.meta.url));
    assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        ERROR_REPORT_UPLOAD_FIXTURE_SHA256,
        "the canonical error-report upload fixture changed without a coordinated contract update"
    );
    return JSON.parse(bytes.toString("utf8")) as ErrorReportUploadFixture;
}

function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "errop-"));
}
function ingestOp(enabled: boolean) {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir);
    const [op] = buildErrorReportOperations({ store, isEnabled: () => enabled });
    assert.ok(op?.outputSchema, "error-report ingestion has a runtime output contract");
    return { dir, op: op! };
}
const batch = { reports: [{ level: "error", message: "boom", stack: "at F", timestamp: 1 }] };

function countingStore() {
    const calls: number[] = [];
    const store: Pick<ErrorReportStore, "ingest"> = {
        ingest(reports) {
            calls.push(reports.length);
            return reports.length;
        }
    };
    return { store, calls };
}

function listenLoopback(server: HttpServer): Promise<string> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
            server.off("error", reject);
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("error-report Socket.IO test server did not bind a TCP port"));
                return;
            }
            resolve(`http://127.0.0.1:${address.port}`);
        });
    });
}

function connectPasswordSocket(baseUrl: string, source: string): Promise<Socket> {
    const socket = connectSocketIo(baseUrl, {
        auth: { password: PASSWORD },
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"],
        extraHeaders: { "x-forwarded-for": source }
    });
    return new Promise((resolve, reject) => {
        const cleanup = (): void => {
            clearTimeout(timeout);
            socket.off("connect", onConnect);
            socket.off("connect_error", onError);
        };
        const onConnect = (): void => {
            cleanup();
            resolve(socket);
        };
        const onError = (error: Error): void => {
            cleanup();
            socket.disconnect();
            reject(error);
        };
        const timeout = setTimeout(() => onError(new Error("error-report Socket.IO test connection timed out")), 5_000);
        socket.once("connect", onConnect);
        socket.once("connect_error", onError);
        socket.connect();
    });
}

function callSocket(socket: Socket, data: unknown): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(
            () => reject(new Error("ingest-error-reports Socket.IO acknowledgement timed out")),
            5_000
        );
        socket.emit("ingest-error-reports", data, (response: unknown) => {
            clearTimeout(timeout);
            resolve(response as Record<string, unknown>);
        });
    });
}

test("ingest requires auth (401 without the password)", async t => {
    const { op, dir } = ingestOp(true);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await executeOperation(op, { input: batch }, ctx, { password: "pw" });
    assert.equal(r.status, 401);
});

test("ingest stores the canonical digest-locked app/server batch when enabled", async t => {
    const { op, dir } = ingestOp(true);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixture = readErrorReportUploadFixture();
    const r = await executeOperation(op, { input: fixture, credential: "pw" }, ctx, {
        password: "pw"
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ingested: 3 });
    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as {
        total?: unknown;
        categories?: Record<string, { count?: unknown; sampleFile?: unknown }>;
    };
    assert.equal(index.total, 3, "the store persisted all three fixture reports");
    const categories = Object.values(index.categories ?? {});
    assert.equal(categories.length, 1, "the fixture produced exactly one diagnostic category");
    const [category] = categories;
    assert.equal(category?.count, 3, "the diagnostic category counts all three fixture reports");
    const sampleFile = category?.sampleFile;
    assert.ok(typeof sampleFile === "string", "the fixture produced one stored sample generation");
    assert.match(
        sampleFile,
        /^v1-[a-f0-9]{16}-[a-f0-9]{64}-[a-f0-9]{32}\.jsonl$/,
        "the sample manifest references one direct, digest-bearing file"
    );
    const samples = fs
        .readFileSync(path.join(dir, "categories", sampleFile), "utf8")
        .trim()
        .split("\n")
        .map(
            line =>
                JSON.parse(line) as ErrorReportUploadFixture["reports"][number] & {
                    client?: unknown;
                }
        );
    assert.equal(samples.length, 3);
    assert.deepEqual(
        samples.map(({ level, message, stack, tag, meta, timestamp }) => ({
            level,
            message,
            stack,
            tag,
            meta,
            timestamp
        })),
        fixture.reports
    );
    assert.deepEqual(samples[0]?.client, {
        appVersion: fixture.appVersion,
        platform: fixture.platform,
        osVersion: fixture.osVersion
    });
});

test("a real store with an unconfirmed index commit keeps the 200 schema but reports ingested zero", async () => {
    const dir = tmpDir();
    const privateWriterError = "PRIVATE_OPERATION_INDEX_CANARY /Users/alice/private token=secret";
    const store = new ErrorReportStore(dir, {
        indexWriter: () => {
            throw new Error(privateWriterError);
        }
    });
    const [op] = buildErrorReportOperations({ store, isEnabled: () => true });
    assert.ok(op);

    try {
        const response = await executeOperation(
            op,
            { input: batch, credential: PASSWORD, rateLimitKey: "failing-index-source" },
            ctx,
            { password: PASSWORD }
        );

        assert.equal(response.status, 200);
        assert.deepEqual(response.data, { ingested: 0 });
        assert.doesNotMatch(
            JSON.stringify(response),
            /PRIVATE_OPERATION_INDEX_CANARY|alice|token=secret/,
            "the persistence failure stays behind the best-effort wire contract"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("ingest no-ops with disabled:true for the canonical batch when ingestion is off", async t => {
    const { op, dir } = ingestOp(false);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await executeOperation(op, { input: readErrorReportUploadFixture(), credential: "pw" }, ctx, {
        password: "pw"
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ingested: 0, disabled: true });
    assert.equal(fs.existsSync(path.join(dir, "index.json")), false);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["categories"]);
    assert.deepEqual(fs.readdirSync(path.join(dir, "categories")), []);
});

test("ingest rejects malformed input (400)", async t => {
    const { op, dir } = ingestOp(true);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const r = await executeOperation(op, { input: { reports: [{ message: 123 }] }, credential: "pw" }, ctx, {
        password: "pw"
    });
    assert.equal(r.status, 400);
});

test("report budgets are per source within one shared window that resets using the injected clock", () => {
    let now = 0;
    const limiter = new ErrorReportRateLimiter({
        maxReportsPerWindow: 3,
        windowMs: 100,
        maxSources: 10,
        now: () => now
    });

    assert.equal(limiter.tryConsume("source-a", 2), true);
    assert.equal(limiter.tryConsume("source-a", 2), false, "the whole over-budget batch is rejected");
    assert.equal(limiter.tryConsume("source-b", 3), true, "a different source has an independent budget");

    now = 100;
    assert.equal(limiter.tryConsume("source-a", 3), true, "the source receives a fresh budget next window");
});

test("the global window caps accepted reports even when an attacker rotates source keys", () => {
    const limiter = new ErrorReportRateLimiter({
        maxReportsPerWindow: 3,
        maxReportsGloballyPerWindow: 5,
        windowMs: 1_000,
        maxSources: 100
    });

    assert.equal(limiter.tryConsume("source-a", 3), true);
    assert.equal(limiter.tryConsume("source-b", 2), true);
    assert.equal(limiter.tryConsume("source-c", 1), false, "a fresh source cannot bypass the aggregate cap");
});

test("source tracking stays bounded and excess source keys share a fail-safe overflow budget", () => {
    const limiter = new ErrorReportRateLimiter({ maxReportsPerWindow: 2, windowMs: 1_000, maxSources: 2 });

    assert.equal(limiter.tryConsume("source-a", 1), true);
    assert.equal(limiter.tryConsume("source-b", 1), true);
    assert.equal(limiter.tryConsume("overflow-a", 1), true);
    assert.equal(limiter.tryConsume("overflow-b", 1), true);
    for (let i = 0; i < 500; i++) {
        assert.equal(limiter.tryConsume(`rotating-source-${i}`, 1), false);
    }
    assert.equal(limiter.trackedSourceCount, 2, "untrusted source rotation cannot grow the key map");
});

test("a rejected batch returns the supported typed response before reaching the store", async () => {
    const observed = countingStore();
    const [op] = buildErrorReportOperations({
        store: observed.store,
        isEnabled: () => true,
        rateLimiter: new ErrorReportRateLimiter({ maxReportsPerWindow: 1 })
    });
    assert.ok(op);

    const accepted = await executeOperation(op, { input: batch, credential: PASSWORD, rateLimitKey: "source-a" }, ctx, {
        password: PASSWORD
    });
    const rejected = await executeOperation(op, { input: batch, credential: PASSWORD, rateLimitKey: "source-a" }, ctx, {
        password: PASSWORD
    });

    assert.equal(accepted.status, 200);
    assert.deepEqual(rejected, {
        status: 503,
        message: "Service Unavailable",
        error: {
            type: "error_report_rate_limit",
            retryable: true,
            message: "error report upload limit reached; retry later"
        }
    });
    assert.deepEqual(observed.calls, [1], "the rejected report batch never reaches persistent storage");
});

test("HTTP and Socket.IO share source limits across password, proxy, and local HTTP paths", async () => {
    const observed = countingStore();
    const operations = buildErrorReportOperations({
        store: observed.store,
        isEnabled: () => true,
        rateLimiter: new ErrorReportRateLimiter({
            maxReportsPerWindow: 1,
            maxReportsGloballyPerWindow: 10
        })
    });
    const registry = new OperationRegistry().registerAll(operations);
    const app = Fastify();
    mountFastify(app, registry, {
        logger: ctx.logger,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN },
        allowLocalAdmin: true
    });
    const socketHttpServer = createServer();
    const socketServer = new SocketIOServer(socketHttpServer);
    mountSocket(socketServer, registry, {
        logger: ctx.logger,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN }
    });
    const sockets: Socket[] = [];

    const passwordUpload = (source: string) =>
        app.inject({
            method: "POST",
            url: "/api/v1/error-reports",
            remoteAddress: "127.0.0.1",
            headers: { authorization: `Bearer ${PASSWORD}`, "x-forwarded-for": source },
            payload: batch
        });
    const localUpload = () =>
        app.inject({
            method: "POST",
            url: "/api/v1/error-reports",
            remoteAddress: "127.0.0.1",
            headers: { "x-bbd-local-auth": LOCAL_TOKEN },
            payload: batch
        });
    try {
        const socketUrl = await listenLoopback(socketHttpServer);
        const passwordSocket = async (source: string): Promise<Socket> => {
            const socket = await connectPasswordSocket(socketUrl, source);
            sockets.push(socket);
            return socket;
        };
        const rateLimitEnvelope = {
            status: 503,
            message: "Service Unavailable",
            error: {
                type: "error_report_rate_limit",
                retryable: true,
                message: "error report upload limit reached; retry later"
            }
        };

        const sharedSource = "203.0.113.10";
        const acceptedHttp = await passwordUpload(sharedSource);
        assert.equal(acceptedHttp.statusCode, 200);
        assert.deepEqual(acceptedHttp.json(), {
            status: 200,
            message: "Success",
            data: { ingested: 1 }
        });
        const crossTransportRejection = await callSocket(await passwordSocket(sharedSource), batch);
        assert.deepEqual(
            crossTransportRejection,
            rateLimitEnvelope,
            "Socket.IO sees the report budget already consumed by HTTP for the same proxied source"
        );

        const independentSocket = await callSocket(await passwordSocket("203.0.113.11"), batch);
        assert.deepEqual(
            independentSocket,
            { status: 200, message: "Success", data: { ingested: 1 } },
            "a different proxied Socket.IO source has its own budget"
        );

        const acceptedLocal = await localUpload();
        assert.equal(acceptedLocal.statusCode, 200, "the trusted HTTP caller can use its bounded budget");
        assert.deepEqual(acceptedLocal.json(), {
            status: 200,
            message: "Success",
            data: { ingested: 1 }
        });
        const localHttpRejection = await localUpload();
        assert.equal(localHttpRejection.statusCode, 503, "trusted-local HTTP cannot bypass the report limit");
        assert.deepEqual(localHttpRejection.json(), rateLimitEnvelope);
        const localSocketRejection = await callSocket(await passwordSocket("127.0.0.1"), batch);
        assert.deepEqual(
            localSocketRejection,
            rateLimitEnvelope,
            "a password socket shares the same local-source budget"
        );

        assert.deepEqual(observed.calls, [1, 1, 1], "no rejected HTTP or Socket report reaches persistent storage");
    } finally {
        for (const socket of sockets) socket.disconnect();
        await new Promise<void>(resolve => socketServer.close(() => resolve()));
        await app.close();
    }
});

test("server-info advertises supports_error_log_upload from the config toggle", async () => {
    const serverInfoOp = (errorLogIngestionEnabled: boolean) => {
        const configStore = {
            getConfig: () => ({
                enablePrivateApi: false,
                tunnelProvider: "none",
                rcsEnabled: false,
                errorLogIngestionEnabled
            })
        } as never;
        const op = buildCoreOperations({
            configStore,
            configService: {
                snapshot: () => {
                    throw new Error("server-info must not read the config snapshot operation");
                }
            },
            version: "1.0.0"
        }).find(o => o.name === "server-info");
        assert.ok(op);
        return op;
    };
    const on = await executeOperation(serverInfoOp(true), { input: {}, credential: "pw" }, ctx, { password: "pw" });
    assert.equal((on.data as Record<string, unknown>).supports_error_log_upload, true);
    const off = await executeOperation(serverInfoOp(false), { input: {}, credential: "pw" }, ctx, { password: "pw" });
    assert.equal((off.data as Record<string, unknown>).supports_error_log_upload, false);
});
