import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import Fastify from "fastify";
import { Server as SocketIOServer } from "socket.io";
import { io as connectSocketIo, type Socket } from "socket.io-client";
import { OperationRegistry } from "../src/api/registry";
import { buildCacheOperations } from "../src/api/operations/cacheOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { mountSocket } from "../src/api/socketAdapter";
import { generateOpenApi } from "../src/api/openapi";
import { createConsoleLogger } from "../src/core/logger";
import {
    AdminDashboardOperations,
    ATTACHMENT_CACHE_CLEAR_FIXTURE,
    ATTACHMENT_CACHE_INFO_FIXTURE
} from "@bluebubbles/admin-contract";

const logger = createConsoleLogger("cache-operations-test", { level: "fatal" });

function listenLoopback(server: HttpServer): Promise<string> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
            server.off("error", reject);
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("cache Socket.IO test server did not bind a TCP port"));
                return;
            }
            resolve(`http://127.0.0.1:${address.port}`);
        });
    });
}

function connectPasswordSocket(baseUrl: string): Promise<Socket> {
    const socket = connectSocketIo(baseUrl, {
        auth: { password: "pw" },
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"]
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
        const timeout = setTimeout(
            () => onError(new Error("cache Socket.IO test connection timed out")),
            5_000
        );
        socket.once("connect", onConnect);
        socket.once("connect_error", onError);
        socket.connect();
    });
}

function callSocket(socket: Socket, event: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(
            () => reject(new Error(`${event} Socket.IO acknowledgement timed out`)),
            5_000
        );
        socket.emit(event, {}, (response: unknown) => {
            clearTimeout(timeout);
            resolve(response);
        });
    });
}

test("attachment cache controls use the real adapter, require local trust, and report mutations", async () => {
    let count = 2;
    let size = 18;
    let infoCalls = 0;
    let clearCalls = 0;
    const ops = buildCacheOperations({
        attachmentCache: {
            info: () => {
                infoCalls += 1;
                return { count, size, path: "PRIVATE_CACHE_PATH_CANARY" };
            },
            clear: () => {
                clearCalls += 1;
                const result = {
                    removed: count,
                    bytesFreed: size,
                    remaining: { count: 0, size: 0 },
                    file: "PRIVATE_CACHE_FILE_CANARY"
                };
                count = 0;
                size = 0;
                return result;
            }
        }
    });
    const [infoOperation, clearOperation] = ops;
    assert.ok(infoOperation);
    assert.ok(clearOperation);
    assert.equal(infoOperation.name, AdminDashboardOperations.getAttachmentCacheInfo.name);
    assert.equal(infoOperation.method, AdminDashboardOperations.getAttachmentCacheInfo.method);
    assert.equal(infoOperation.path, AdminDashboardOperations.getAttachmentCacheInfo.path);
    assert.equal(infoOperation.outputSchema, AdminDashboardOperations.getAttachmentCacheInfo.outputSchema);
    assert.strictEqual(infoOperation.examples?.[0]?.output, ATTACHMENT_CACHE_INFO_FIXTURE);
    assert.equal(clearOperation.name, AdminDashboardOperations.clearAttachmentCache.name);
    assert.equal(clearOperation.method, AdminDashboardOperations.clearAttachmentCache.method);
    assert.equal(clearOperation.path, AdminDashboardOperations.clearAttachmentCache.path);
    assert.equal(clearOperation.outputSchema, AdminDashboardOperations.clearAttachmentCache.outputSchema);
    assert.strictEqual(clearOperation.examples?.[0]?.output, ATTACHMENT_CACHE_CLEAR_FIXTURE);
    assert.equal(infoOperation.auth, true);
    assert.equal(infoOperation.adminOnly, true);
    assert.equal(clearOperation.auth, true);
    assert.equal(clearOperation.adminOnly, true);
    const registry = new OperationRegistry().registerAll(ops);
    const app = Fastify();
    mountFastify(app, registry, {
        logger,
        auth: { password: "pw", localToken: "local-token" },
        allowLocalAdmin: true
    });
    const socketHttpServer = createServer();
    const socketServer = new SocketIOServer(socketHttpServer);
    mountSocket(socketServer, registry, {
        logger,
        auth: { password: "pw", localToken: "local-token" }
    });
    let socket: Socket | undefined;

    try {
        const socketUrl = await listenLoopback(socketHttpServer);
        socket = await connectPasswordSocket(socketUrl);
        const deniedEnvelope = {
            status: 403,
            message: "Forbidden",
            error: {
                type: "admin_only",
                message: "admin operation requires local access"
            }
        };

        const passwordOnly = await app.inject({
            method: "POST",
            url: "/api/v1/cache/attachments/clear",
            headers: { authorization: "Bearer pw" },
            payload: {}
        });
        assert.equal(passwordOnly.statusCode, 403);
        assert.deepEqual(passwordOnly.json(), deniedEnvelope);
        assert.deepEqual(await callSocket(socket, clearOperation.name), deniedEnvelope);
        assert.equal(clearCalls, 0, "password HTTP and Socket.IO cannot mutate the operator cache");

        const passwordOnlyRead = await app.inject({
            method: "GET",
            url: "/api/v1/cache/attachments",
            headers: { authorization: "Bearer pw" }
        });
        assert.equal(passwordOnlyRead.statusCode, 403);
        assert.deepEqual(passwordOnlyRead.json(), deniedEnvelope);
        assert.deepEqual(await callSocket(socket, infoOperation.name), deniedEnvelope);
        assert.equal(infoCalls, 0, "password HTTP and Socket.IO cannot inspect the operator cache");

        const before = await app.inject({
            method: "GET",
            url: "/api/v1/cache/attachments",
            headers: { "x-bbd-local-auth": "local-token" }
        });
        assert.equal(before.statusCode, 200);
        assert.deepEqual(before.json(), {
            status: 200,
            message: "Success",
            data: { count: 2, size: 18 }
        });
        assert.equal(infoCalls, 1);

        const cleared = await app.inject({
            method: "POST",
            url: "/api/v1/cache/attachments/clear",
            headers: { "x-bbd-local-auth": "local-token" },
            payload: {}
        });
        assert.equal(cleared.statusCode, 200);
        assert.deepEqual(cleared.json(), {
            status: 200,
            message: "Success",
            data: {
                removed: 2,
                bytesFreed: 18,
                remaining: { count: 0, size: 0 }
            }
        });
        assert.equal(clearCalls, 1);
    } finally {
        socket?.disconnect();
        await new Promise<void>(resolve => socketServer.close(() => resolve()));
        await app.close();
    }
});

test("attachment cache results are runtime-validated before they reach the UI", async () => {
    const logs: string[] = [];
    const operations = buildCacheOperations({
        attachmentCache: {
            info: () => ({ count: 0, size: 1, path: "PRIVATE_CACHE_PATH_CANARY" }),
            clear: () => ({
                removed: 0,
                bytesFreed: 1,
                remaining: { count: 0, size: 0 },
                file: "PRIVATE_CACHE_FILE_CANARY"
            })
        }
    });
    for (const operation of operations) {
        const response = await executeOperation(
            operation,
            { input: {}, trusted: true },
            {
                logger: createConsoleLogger("cache-contract-test", {
                    level: "trace",
                    sink: (_level, line) => logs.push(line)
                })
            },
            { password: "pw" }
        );

        assert.equal(response.status, 500);
        assert.equal(response.error?.type, "contract_violation");
        assert.equal(response.error?.message, "operation returned an invalid response");
    }

    assert.equal(logs.length, 2);
    assert.match(logs[0]!, /attachment-cache-info.*output schema/);
    assert.match(logs[1]!, /attachment-cache-clear.*output schema/);
    // Request correlation uses a random UUID, so matching a bare two-digit value makes this
    // assertion flaky whenever those digits happen to occur in the request id. The private
    // response field names are the stable proof that the rejected payload itself was not logged.
    assert.doesNotMatch(logs.join("\n"), /\b(?:count|size|path|file)\b|PRIVATE_CACHE/);
});

test("attachment cache OpenAPI stays local-admin-only with bounded exact result shapes", () => {
    const operations = buildCacheOperations({
        attachmentCache: {
            info: () => ATTACHMENT_CACHE_INFO_FIXTURE,
            clear: () => ATTACHMENT_CACHE_CLEAR_FIXTURE
        }
    });
    const document = generateOpenApi(
        new OperationRegistry().registerAll(operations),
        { title: "Attachment Cache Contract Test", version: "1.0.0" }
    ) as Record<string, any>;
    const info = document.paths["/api/v1/cache/attachments"].get;
    const clear = document.paths["/api/v1/cache/attachments/clear"].post;
    const infoData = info.responses["200"].content["application/json"].schema.properties.data;
    const clearData = clear.responses["200"].content["application/json"].schema.properties.data;

    assert.deepEqual(info.security, [{ localAdmin: [] }]);
    assert.deepEqual(clear.security, [{ localAdmin: [] }]);
    assert.equal(infoData.additionalProperties, false);
    assert.equal(infoData.properties.count.minimum, 0);
    assert.equal(infoData.properties.count.maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(infoData.properties.size.maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(clearData.additionalProperties, false);
    assert.equal(clearData.properties.removed.maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(clearData.properties.bytesFreed.maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(clearData.properties.remaining.additionalProperties, false);
});
