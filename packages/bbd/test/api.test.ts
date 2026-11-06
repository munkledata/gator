import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { createConnection } from "node:net";
import Fastify from "fastify";
import { z } from "zod";
import { isPublicHttpsUrl } from "@bluebubbles/admin-contract";
import {
    FCM_PUSH_ENCRYPTION_TYPE,
    FCM_PUSH_ENCRYPTION_TYPE_V3,
    FCM_PUSH_KEY_ROTATION_OVERLAP_MS
} from "@bluebubbles/protocol";
import { OperationRegistry } from "../src/api/registry";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { defineOperation } from "../src/api/Operation";
import { mountFastify } from "../src/api/fastifyAdapter";
import { AUTHED_ROOM, mountSocket } from "../src/api/socketAdapter";
import { executeOperation, type AuthConfig } from "../src/api/execute";
import type { DeviceAuthPrincipal } from "../src/api/authPrincipal";
import { RateLimiter } from "../src/api/auth";
import { generatePartialOpenApi } from "../src/api/openapi";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { SecretStorageUnavailableError } from "../src/data/config-db/VaultedConfigStore";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import type { Device } from "../src/notifications/types";
import { encryptAes128gcm } from "../src/notifications/webpush/encrypt";

const silent = createConsoleLogger("t", { level: "fatal" });
const PASSWORD = "secret";
const LOCAL_TOKEN = "local-trust-token-xyz";
const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RFC8291_WEB_PUSH_KEYS = {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg"
} as const;

type CoreOperationOptions = Parameters<typeof buildCoreOperations>[0];

function buildTestCoreOperations(
    options: Omit<CoreOperationOptions, "configService"> & Partial<Pick<CoreOperationOptions, "configService">>
) {
    const { configStore, configService, ...rest } = options;
    return buildCoreOperations({
        ...rest,
        configStore,
        configService: configService ?? {
            snapshot: () => ({
                authority: {
                    generation: "00000000-0000-4000-8000-000000000001",
                    revision: 0
                },
                config: structuredClone(configStore.getConfig())
            })
        }
    });
}

function webPushKeys(seed: number): { p256dh: string; auth: string } {
    const privateKey = Buffer.alloc(32);
    privateKey.writeUInt32BE(seed, 28);
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(privateKey);
    return {
        p256dh: ecdh.getPublicKey().toString("base64url"),
        auth: Buffer.alloc(16, seed & 0xff).toString("base64url")
    };
}

function withCanonicalBase64UrlPadding(value: string): string {
    return value + "=".repeat((4 - (value.length % 4)) % 4);
}

function setup(store = new InMemoryConfigStore()) {
    const ops = buildTestCoreOperations({ configStore: store, version: "9.9.9", now: () => 1000 });
    const registry = new OperationRegistry().registerAll(ops);
    return { store, ops, registry };
}

class FirstUpsertGateStore extends InMemoryConfigStore {
    readonly firstUpsertStarted: Promise<void>;
    upsertCalls = 0;
    #markFirstUpsertStarted!: () => void;
    #releaseFirstUpsert!: () => void;

    constructor() {
        super();
        this.firstUpsertStarted = new Promise(resolve => {
            this.#markFirstUpsertStarted = resolve;
        });
    }

    releaseFirstUpsert(): void {
        this.#releaseFirstUpsert?.();
    }

    async seedDevice(device: Device): Promise<void> {
        await super.upsertDevice(device);
    }

    override async upsertDevice(device: Device): Promise<void> {
        this.upsertCalls += 1;
        if (this.upsertCalls === 1) {
            this.#markFirstUpsertStarted();
            await new Promise<void>(resolve => {
                this.#releaseFirstUpsert = resolve;
            });
        }
        await super.upsertDevice(device);
    }
}

class TrackingDeviceStore extends InMemoryConfigStore {
    upsertCalls = 0;
    removeCalls = 0;

    async seedDevice(device: Device): Promise<void> {
        await super.upsertDevice(device);
    }

    override async upsertDevice(device: Device): Promise<void> {
        this.upsertCalls += 1;
        await super.upsertDevice(device);
    }

    override async removeDevice(id: string): Promise<void> {
        this.removeCalls += 1;
        await super.removeDevice(id);
    }
}

function seededFcmDevice(index: number, token = `seeded-fcm-${index}`): Device {
    return { id: `seeded-device-${index}`, name: `Seed ${index}`, provider: "fcm", token, createdAt: index + 1 };
}

function registerDeviceOperation(store: InMemoryConfigStore) {
    return setup(store).ops.find(candidate => candidate.name === "register-device")!;
}

function invokeDeviceRegistration(
    operation: ReturnType<typeof registerDeviceOperation>,
    input: unknown,
    logger = silent
) {
    return executeOperation(operation, { input, credential: PASSWORD }, { logger }, { password: PASSWORD });
}

function invokeScopedDeviceRegistration(
    operation: ReturnType<typeof registerDeviceOperation>,
    input: unknown,
    principal: DeviceAuthPrincipal
) {
    const auth: AuthConfig = {
        password: PASSWORD,
        deviceCredentials: {
            authenticate: () => null,
            authorize: (identity, requiredScopes) => {
                if (identity.credentialId !== principal.credentialId || identity.deviceId !== principal.deviceId) {
                    return { result: "unauthorized" };
                }
                return requiredScopes.every(scope => principal.scopes.includes(scope))
                    ? { result: "ok" }
                    : { result: "insufficient_scope" };
            }
        }
    };
    return executeOperation(operation, { input, principal }, { logger: silent }, auth);
}

function fastifyApp(registry: OperationRegistry) {
    const app = Fastify();
    mountFastify(app, registry, {
        logger: silent,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN },
        allowLocalAdmin: true
    });
    return app;
}

function registeredDeviceId(data: unknown): string {
    assert.ok(data !== null && typeof data === "object");
    const id = Reflect.get(data, "id");
    assert.equal(typeof id, "string");
    return id;
}

/** Send a deliberately unfinished chunked body and resolve only after the server closes the socket. */
async function incompleteChunkedResponse(app: ReturnType<typeof Fastify>, path: string): Promise<string> {
    const address = app.server.address();
    assert.ok(address && typeof address === "object", "app must be listening before opening a raw socket");

    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let socketError: Error | undefined;
        let timedOut = false;
        const socket = createConnection({ host: "127.0.0.1", port: address.port });
        const timer = setTimeout(() => {
            timedOut = true;
            socket.destroy(new Error("timed out waiting for the auth denial to close the socket"));
        }, 2_000);
        socket.once("connect", () => {
            socket.write(
                `POST ${path} HTTP/1.1\r\n` +
                    `Host: 127.0.0.1:${address.port}\r\n` +
                    "Transfer-Encoding: chunked\r\n" +
                    "Content-Type: application/json\r\n" +
                    "Connection: keep-alive\r\n\r\n" +
                    // Claim a 256-byte chunk, but never finish it or send the terminal zero chunk.
                    '100\r\n{"value":"unfinished'
            );
        });
        socket.on("data", chunk => chunks.push(Buffer.from(chunk)));
        socket.once("error", error => {
            socketError = error;
        });
        socket.once("close", () => {
            clearTimeout(timer);
            const raw = Buffer.concat(chunks).toString("utf8");
            if (timedOut) {
                reject(socketError ?? new Error("timed out waiting for the auth denial to close the socket"));
            } else if (raw) {
                resolve(raw);
            } else {
                reject(socketError ?? new Error("socket closed without an HTTP response"));
            }
        });
    });
}

test("protected API auth runs before malformed or oversized JSON is parsed", async () => {
    let handled = 0;
    const probe = defineOperation({
        name: "pre-body-auth-probe",
        method: "POST",
        path: "/api/v1/pre-body-auth-probe",
        auth: true,
        input: z.object({ value: z.string() }),
        outputSchema: z.object({ length: z.number() }).strict(),
        handler: (_ctx, input) => {
            handled += 1;
            return { length: input.value.length };
        }
    });
    const app = Fastify({ bodyLimit: 128 });
    mountFastify(app, new OperationRegistry().register(probe), {
        logger: silent,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN },
        allowLocalAdmin: true
    });

    const malformed = await app.inject({
        method: "POST",
        url: probe.path,
        headers: { "content-type": "application/json" },
        payload: "{"
    });
    assert.equal(malformed.statusCode, 401, "auth rejects malformed JSON before the parser can return 400");
    assert.equal(malformed.headers.connection, "close");

    const oversized = await app.inject({ method: "POST", url: probe.path, payload: { value: "x".repeat(512) } });
    assert.equal(oversized.statusCode, 401, "auth rejects oversized JSON before the parser can return 413");
    assert.equal(oversized.headers.connection, "close");
    assert.equal(handled, 0, "unauthenticated requests never reach the operation");

    const authenticatedMalformed = await app.inject({
        method: "POST",
        url: probe.path,
        headers: { authorization: `Bearer ${PASSWORD}`, "content-type": "application/json" },
        payload: "{"
    });
    assert.equal(authenticatedMalformed.statusCode, 400, "password auth proceeds to normal JSON parsing");

    const passwordOversized = await app.inject({
        method: "POST",
        url: probe.path,
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: { value: "x".repeat(512) }
    });
    assert.equal(passwordOversized.statusCode, 413, "password auth proceeds to the normal body limit");

    const localMalformed = await app.inject({
        method: "POST",
        url: probe.path,
        headers: { "x-bbd-local-auth": LOCAL_TOKEN, "content-type": "application/json" },
        payload: "{"
    });
    assert.equal(localMalformed.statusCode, 400, "local-token auth proceeds to normal JSON parsing");

    const localOversized = await app.inject({
        method: "POST",
        url: probe.path,
        headers: { "x-bbd-local-auth": LOCAL_TOKEN },
        payload: { value: "x".repeat(512) }
    });
    assert.equal(localOversized.statusCode, 413, "local-token auth proceeds to the normal body limit");
    await app.close();
});

test("pre-body auth denies and closes a raw socket without waiting for an incomplete chunked body", async () => {
    let handled = 0;
    const probe = defineOperation({
        name: "incomplete-chunked-auth-probe",
        method: "POST",
        path: "/api/v1/incomplete-chunked-auth-probe",
        auth: true,
        input: z.object({ value: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => {
            handled += 1;
            return { ok: true };
        }
    });
    const app = Fastify();
    mountFastify(app, new OperationRegistry().register(probe), {
        logger: silent,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN }
    });

    try {
        await app.listen({ port: 0, host: "127.0.0.1" });
        const raw = await incompleteChunkedResponse(app, probe.path);
        assert.match(raw, /^HTTP\/1\.1 401 /);
        assert.match(raw, /\r\nconnection: close\r\n/i);
        assert.equal(handled, 0);
    } finally {
        await app.close();
    }
});

test("a separately mounted attachment upload is rejected before multipart parsing", async () => {
    let parsed = 0;
    let handled = 0;
    const app = Fastify();
    // Instrument the content parser directly: if onRequest does not halt the lifecycle,
    // this counter exposes it before the separately-mounted route handler can run.
    app.addContentTypeParser(/^multipart\/form-data(?:;|$)/, { parseAs: "buffer" }, (_request, body, done) => {
        parsed += 1;
        done(null, body);
    });
    mountFastify(app, new OperationRegistry(), {
        logger: silent,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN }
    });
    app.post("/api/v1/message/attachment/upload", async () => {
        handled += 1;
        return { ok: true };
    });

    const headers = { "content-type": "multipart/form-data; boundary=security-test" };
    const rejected = await app.inject({
        method: "POST",
        url: "/api/v1/message/attachment/upload",
        headers,
        payload: "untrusted multipart bytes"
    });
    assert.equal(rejected.statusCode, 401);
    assert.equal(parsed, 0, "reply.send from onRequest stops the lifecycle before the multipart parser");
    assert.equal(handled, 0, "the attachment handler is not invoked");

    const accepted = await app.inject({
        method: "POST",
        url: "/api/v1/message/attachment/upload",
        headers: { ...headers, authorization: `Bearer ${PASSWORD}` },
        payload: "trusted multipart bytes"
    });
    assert.equal(accepted.statusCode, 200);
    assert.equal(parsed, 1, "the parser instrumentation is active for an authenticated request");
    assert.equal(handled, 1);
    await app.close();
});

test("only reviewed API routes bypass the default-deny pre-body auth hook", async () => {
    const { registry } = setup();
    const app = fastifyApp(registry);
    app.get("/api/v1/health", async () => ({ ok: true }));
    app.get("/api/v1/future-public-route", async () => ({ exposed: true }));
    app.get("/api/v1/attachment/:guid/download", async () => ({ exposed: true }));
    app.get("/oauth/callback", async () => ({ local: true }));

    assert.equal((await app.inject({ method: "GET", url: "/api/v1/ping" })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/api/v1/health" })).statusCode, 200);
    const future = await app.inject({ method: "GET", url: "/api/v1/future-public-route" });
    assert.equal(future.statusCode, 401, "new API routes are protected until deliberately allowlisted");
    assert.equal(future.headers.connection, "close");
    const concealed = await app.inject({ method: "GET", url: "/api/v1/attachment/missing/download" });
    assert.equal(
        concealed.statusCode,
        404,
        "concealed resource routes preserve their established not-found auth response"
    );
    assert.equal(concealed.headers.connection, "close");
    assert.equal((await app.inject({ method: "GET", url: "/oauth/callback" })).statusCode, 200);
    await app.close();
});

test("an authenticated operation can receive a narrow route-specific JSON limit", async () => {
    const limited = defineOperation({
        name: "normal-body-probe",
        method: "POST",
        path: "/api/v1/normal-body-probe",
        auth: true,
        input: z.object({ value: z.string() }),
        outputSchema: z.object({ length: z.number() }).strict(),
        handler: (_ctx, input) => ({ length: input.value.length })
    });
    const raised = defineOperation({
        name: "raised-body-probe",
        method: "POST",
        path: "/api/v1/raised-body-probe",
        auth: true,
        input: z.object({ value: z.string() }),
        outputSchema: z.object({ length: z.number() }).strict(),
        handler: (_ctx, input) => ({ length: input.value.length })
    });
    const app = Fastify({ bodyLimit: 128 });
    mountFastify(app, new OperationRegistry().registerAll([limited, raised]), {
        logger: silent,
        auth: { password: PASSWORD },
        operationBodyLimits: { [raised.name]: 1024 }
    });
    const request = {
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: { value: "x".repeat(512) }
    };

    assert.equal((await app.inject({ ...request, method: "POST", url: limited.path })).statusCode, 413);
    const accepted = await app.inject({ ...request, method: "POST", url: raised.path });
    assert.equal(accepted.statusCode, 200);
    assert.deepEqual(accepted.json().data, { length: 512 });
    await app.close();
});

test("operation input preserves non-object JSON for strict schema rejection", async () => {
    let handled = 0;
    const probe = defineOperation({
        name: "strict-empty-input-probe",
        method: "POST",
        path: "/api/v1/strict-empty-input-probe",
        auth: true,
        input: z.object({}).strict(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => {
            handled += 1;
            return { ok: true };
        }
    });
    const app = fastifyApp(new OperationRegistry().register(probe));
    const headers = {
        authorization: `Bearer ${PASSWORD}`,
        "content-type": "application/json"
    };

    try {
        for (const payload of ["null", "[]", "0", "false", JSON.stringify("PRIVATE_INPUT_CANARY")]) {
            const rejected = await app.inject({ method: "POST", url: probe.path, headers, payload });
            assert.equal(rejected.statusCode, 400, `${payload} remains visible to the strict object schema`);
            assert.doesNotMatch(rejected.body, /PRIVATE_INPUT_CANARY/);
        }
        assert.equal(handled, 0, "no malformed top-level JSON value reaches the handler");

        const explicitEmpty = await app.inject({
            method: "POST",
            url: probe.path,
            headers,
            payload: "{}"
        });
        assert.equal(explicitEmpty.statusCode, 200);
        const omittedBody = await app.inject({
            method: "POST",
            url: probe.path,
            headers: { authorization: `Bearer ${PASSWORD}` }
        });
        assert.equal(omittedBody.statusCode, 200, "an omitted body retains the established no-input convention");
        assert.equal(handled, 2);
    } finally {
        await app.close();
    }
});

test("registry rejects duplicate operations", () => {
    const { ops } = setup();
    const reg = new OperationRegistry().registerAll(ops);
    assert.throws(() => reg.register(ops[0]!), /duplicate operation/);
});

test("GET /api/v1/ping -> 200 success envelope, no auth", async () => {
    const { registry } = setup();
    const app = fastifyApp(registry);
    const res = await app.inject({ method: "GET", url: "/api/v1/ping" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 200, message: "Success", data: { pong: true } });
    await app.close();
});

test("API responses default to non-cacheable nosniff policy without overriding reviewed routes", async () => {
    const privateCanary = "PRIVATE_API_RESPONSE_CACHE_CANARY_4bce";
    const privateOperation = defineOperation({
        name: "private-cache-policy-probe",
        method: "GET",
        path: "/api/v1/private-cache-policy-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ privateCanary: z.string() }).strict(),
        handler: () => ({ privateCanary })
    });
    const { registry } = setup();
    registry.register(privateOperation);
    const app = fastifyApp(registry);
    app.get("/api/v1/reviewed-cache-policy", async (_request, reply) => {
        reply.header("Cache-Control", "private, max-age=86400");
        reply.header("Referrer-Policy", "same-origin");
        reply.header("X-Content-Type-Options", "nosniff");
        return reply.type("image/png").send(Buffer.from("reviewed-binary"));
    });
    app.get("/oauth/header-policy-control", async () => ({ callback: true }));
    app.get("/oauth/header-policy-query-control", async (_request, reply) => {
        reply.header("Cache-Control", "public, max-age=120");
        reply.header("Referrer-Policy", "origin");
        return { callback: true };
    });

    const assertDefaults = (headers: Record<string, string | number | string[] | undefined>): void => {
        assert.equal(headers["cache-control"], "no-store");
        assert.equal(headers["referrer-policy"], "no-referrer");
        assert.equal(headers["x-content-type-options"], "nosniff");
    };

    const authenticated = await app.inject({
        method: "GET",
        url: privateOperation.path,
        headers: { authorization: `Bearer ${PASSWORD}` }
    });
    assert.equal(authenticated.statusCode, 200);
    assert.equal(authenticated.json().data.privateCanary, privateCanary);
    assertDefaults(authenticated.headers);

    const unauthorized = await app.inject({ method: "GET", url: privateOperation.path });
    assert.equal(unauthorized.statusCode, 401);
    assertDefaults(unauthorized.headers);

    const encodedMatchedApi = await app.inject({
        method: "GET",
        url: "/%61pi/v1/reviewed-cache-policy"
    });
    assert.equal(encodedMatchedApi.statusCode, 401);
    assertDefaults(encodedMatchedApi.headers);
    assert.doesNotMatch(encodedMatchedApi.body, /reviewed-binary/);

    const encodedUnmatchedApi = await app.inject({ method: "GET", url: "/%61pi/v1/not-registered" });
    assert.equal(encodedUnmatchedApi.statusCode, 401);
    assertDefaults(encodedUnmatchedApi.headers);

    const repeatedlyEncodedUnmatchedApi = await app.inject({
        method: "GET",
        url: "/%25252561pi/v1/not-registered"
    });
    assert.equal(repeatedlyEncodedUnmatchedApi.statusCode, 401);
    assertDefaults(repeatedlyEncodedUnmatchedApi.headers);

    const ping = await app.inject({ method: "GET", url: "/api/v1/ping" });
    assert.equal(ping.statusCode, 200);
    assertDefaults(ping.headers);

    const encodedPing = await app.inject({ method: "GET", url: "/%61pi/v1/ping" });
    assert.equal(encodedPing.statusCode, 200);
    assertDefaults(encodedPing.headers);

    const explicitlyCacheable = await app.inject({
        method: "GET",
        url: "/api/v1/reviewed-cache-policy",
        headers: { authorization: `Bearer ${PASSWORD}` }
    });
    assert.equal(explicitlyCacheable.statusCode, 200);
    assert.equal(explicitlyCacheable.headers["cache-control"], "private, max-age=86400");
    assert.equal(explicitlyCacheable.headers["referrer-policy"], "same-origin");
    assert.equal(explicitlyCacheable.headers["x-content-type-options"], "nosniff");

    const grantBearing = await app.inject({
        method: "GET",
        url: "/api/v1/reviewed-cache-policy?downloadGrant=authorization-wins",
        headers: { authorization: `Bearer ${PASSWORD}` }
    });
    assert.equal(grantBearing.statusCode, 200);
    assertDefaults(grantBearing.headers);

    const nonApi = await app.inject({ method: "GET", url: "/oauth/header-policy-control" });
    assert.equal(nonApi.statusCode, 200);
    assert.equal(nonApi.headers["cache-control"], undefined);
    assert.equal(nonApi.headers["referrer-policy"], undefined);
    assert.equal(nonApi.headers["x-content-type-options"], undefined);

    const nonApiGrantQuery = await app.inject({
        method: "GET",
        url: "/oauth/header-policy-query-control?downloadGrant=non-api-control"
    });
    assert.equal(nonApiGrantQuery.statusCode, 200);
    assert.equal(nonApiGrantQuery.headers["cache-control"], "public, max-age=120");
    assert.equal(nonApiGrantQuery.headers["referrer-policy"], "origin");
    assert.equal(nonApiGrantQuery.headers["x-content-type-options"], undefined);
    await app.close();
});

test("unexpected HTTP handler errors are generic and correlate with one safe local log", async () => {
    const httpPassword = "HTTP_AUTH_PASSWORD_CANARY_f009";
    const privateProse = "HTTP_ERROR_PROSE_CANARY_8c70";
    const privatePath = "/Users/private/HTTP_ERROR_PATH_CANARY_a473/messages.db";
    const privateSql = "SELECT text FROM message WHERE token = 'HTTP_SQL_TOKEN_CANARY_6186'";
    const privateUrl = "https://user:pass@http.invalid/private?token=HTTP_URL_TOKEN_CANARY_d429";
    const privateStack = `Error: ${privateProse}\n    at ${privatePath}:7:11`;
    const requestToken = "HTTP_REQUEST_TOKEN_CANARY_cad2";
    const handlerError = Object.assign(new Error(`${privateProse} ${privateUrl}`), {
        code: "EIO",
        errno: -5,
        path: privatePath,
        sql: privateSql
    });
    handlerError.stack = privateStack;
    const operation = defineOperation({
        name: "http-failure-probe",
        method: "GET",
        path: "/api/v1/http-failure-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.never(),
        handler: () => {
            throw handlerError;
        }
    });
    const calls: Array<{ message: string; args: unknown[] }> = [];
    let logger!: Logger;
    const record = (message: string, ...args: unknown[]): void => {
        calls.push({ message, args });
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    const app = Fastify();
    mountFastify(app, new OperationRegistry().register(operation), { logger, auth: { password: httpPassword } });

    const response = await app.inject({
        method: "GET",
        url: `${operation.path}?token=${encodeURIComponent(requestToken)}`,
        headers: { authorization: `Bearer ${httpPassword}` }
    });
    assert.equal(response.statusCode, 500);
    const body = response.json();
    const requestId = body.error?.requestId as string | undefined;
    assert.match(requestId ?? "", REQUEST_ID_RE);
    assert.deepEqual(body, {
        status: 500,
        message: "Server Error",
        error: {
            type: "internal_error",
            message: "an internal server error occurred",
            retryable: false,
            requestId
        }
    });
    assert.deepEqual(calls, [
        {
            message:
                "legacy authentication transport observed; transport=http source=query alias=token deprecated=true",
            args: []
        },
        {
            message: `operation "http-failure-probe" failed; requestId=${requestId}; code=EIO errno=-5`,
            args: []
        }
    ]);
    const privateCanaries = [
        httpPassword,
        privateProse,
        privatePath,
        privateSql,
        privateUrl,
        privateStack,
        requestToken,
        "HTTP_SQL_TOKEN_CANARY_6186",
        "HTTP_URL_TOKEN_CANARY_d429"
    ];
    const publicAndRetainedText = `${response.body}\n${JSON.stringify(calls)}`;
    for (const canary of privateCanaries) {
        assert.equal(publicAndRetainedText.includes(canary), false, `HTTP response or log leaked ${canary}`);
    }
    await app.close();
});

test("auth-gated route: 401 without password, 200 with; the config read is dashboard-only", async () => {
    const { registry } = setup();
    const app = fastifyApp(registry);
    // A remote caller needs the password.
    assert.equal(
        (await app.inject({ method: "GET", url: "/api/v1/server/info", remoteAddress: "203.0.113.5" })).statusCode,
        401
    );
    const ok = await app.inject({
        method: "GET",
        url: "/api/v1/server/info",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(ok.statusCode, 200);
    // The password authenticates, but the configuration read belongs to the dashboard: it carries
    // file paths, share addresses and hostnames a phone never needs.
    const dashboardOnly = await app.inject({
        method: "GET",
        url: "/api/v1/config",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(dashboardOnly.statusCode, 403);
    assert.equal(dashboardOnly.json().error?.type, "dashboard_only");
    const local = await app.inject({
        method: "GET",
        url: "/api/v1/config",
        headers: { "x-bbd-local-auth": LOCAL_TOKEN },
        remoteAddress: "127.0.0.1"
    });
    assert.equal(local.statusCode, 200);
    assert.equal(local.json().data.password, undefined, "password not leaked");
    await app.close();
});

test("a busy shared-password authority answers 503 without spending the caller's guess budget", async () => {
    const { registry } = setup();
    const app = Fastify();
    const rateLimiter = new RateLimiter(1);
    mountFastify(app, registry, {
        logger: silent,
        auth: { password: "", rateLimiter, verifySharedPassword: async () => "busy" }
    });
    const busy = await app.inject({
        method: "GET",
        url: "/api/v1/config",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(busy.statusCode, 503);
    assert.equal(busy.json().error?.type, "auth_unavailable");
    assert.equal(busy.json().error?.retryable, true);
    assert.equal(busy.headers["retry-after"], "1");
    assert.equal(rateLimiter.isLocked("203.0.113.5"), false, "the unchecked candidate costs no guess");
    await app.close();
});

test("an empty configured password never authenticates any caller", async () => {
    const { registry } = setup();
    const app = Fastify();
    // Server configured with a blank password: checkPasswordAuth gates on password.length > 0,
    // so NO credential (not even a matching empty one) may open an auth-gated route.
    mountFastify(app, registry, { logger: silent, auth: { password: "" } });
    // A caller presenting an empty password must NOT be let in.
    assert.equal(
        (
            await app.inject({
                method: "GET",
                url: "/api/v1/config",
                headers: { authorization: "Bearer " },
                remoteAddress: "203.0.113.5"
            })
        ).statusCode,
        401,
        "empty presented password does not authenticate against an empty configured password"
    );
    // Nor a caller presenting nothing at all.
    assert.equal(
        (await app.inject({ method: "GET", url: "/api/v1/config", remoteAddress: "203.0.113.5" })).statusCode,
        401
    );
    await app.close();
});

test("local trust requires both the per-boot token and a raw loopback peer (audit S1)", async () => {
    const { registry } = setup();
    const app = fastifyApp(registry);
    // Loopback IP alone is NOT trusted (a same-host reverse proxy would forge it).
    assert.equal(
        (await app.inject({ method: "GET", url: "/api/v1/config", remoteAddress: "127.0.0.1" })).statusCode,
        401
    );
    // The per-boot token is trusted without a password only on the private loopback listener.
    const trusted = await app.inject({
        method: "GET",
        url: "/api/v1/config",
        headers: { "x-bbd-local-auth": LOCAL_TOKEN },
        remoteAddress: "127.0.0.1"
    });
    assert.equal(trusted.statusCode, 200);
    // A leaked token presented by a non-loopback peer is not an administrator credential.
    assert.equal(
        (
            await app.inject({
                method: "GET",
                url: "/api/v1/config",
                headers: { "x-bbd-local-auth": LOCAL_TOKEN },
                remoteAddress: "203.0.113.5"
            })
        ).statusCode,
        401
    );
    // A wrong token is not trusted.
    assert.equal(
        (await app.inject({ method: "GET", url: "/api/v1/config", headers: { "x-bbd-local-auth": "nope" } }))
            .statusCode,
        401
    );
    await app.close();
});

test("register-device validates the provider discriminated union and persists", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    const bad = await app.inject({
        method: "POST",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: { name: "P", provider: "fcm" } // missing token
    });
    assert.equal(bad.statusCode, 400);
    const ok = await app.inject({
        method: "POST",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: { name: "Phone", provider: "fcm", token: "fcm-token-abc" }
    });
    assert.equal(ok.statusCode, 200);
    assert.equal((await store.listDevices()).length, 1);
    await app.close();
});

test("register-device rejects insecure, credential-bearing, and internal webpush endpoints (SSRF guard)", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    // The endpoint is fetched server-side on every push, so an internal/metadata URL is an SSRF sink.
    for (const endpoint of [
        "http://93.184.216.34/push",
        "https://user:password@fcm.googleapis.com/push",
        "https://169.254.169.254/push",
        "https://localhost/push",
        "https://127.0.0.1/push",
        "https://[::ffff:127.0.0.1]/push"
    ]) {
        const bad = await app.inject({
            method: "POST",
            url: "/api/v1/devices",
            headers: { authorization: `Bearer ${PASSWORD}` },
            payload: {
                name: "W",
                provider: "webpush",
                subscription: { endpoint, keys: RFC8291_WEB_PUSH_KEYS }
            }
        });
        assert.equal(bad.statusCode, 400, `${endpoint} must be refused`);
    }
    assert.equal((await store.listDevices()).length, 0, "no internal-endpoint device is persisted");
    await app.close();
});

test("register-device accepts the RFC 8291 Web Push keys on a public https host", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    const ok = await app.inject({
        method: "POST",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: {
            name: "W",
            provider: "webpush",
            subscription: { endpoint: "https://fcm.googleapis.com/wp/abc", keys: RFC8291_WEB_PUSH_KEYS }
        }
    });
    assert.equal(ok.statusCode, 200);
    const devices = await store.listDevices();
    assert.equal(devices.length, 1);
    assert.equal(devices[0]!.provider, "webpush");
    assert.deepEqual(devices[0]!.subscription.keys, RFC8291_WEB_PUSH_KEYS);
    await app.close();
});

test("register-device accepts canonical optional Web Push padding", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    const paddedKeys = {
        p256dh: withCanonicalBase64UrlPadding(RFC8291_WEB_PUSH_KEYS.p256dh),
        auth: withCanonicalBase64UrlPadding(RFC8291_WEB_PUSH_KEYS.auth)
    };

    const response = await app.inject({
        method: "POST",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: {
            name: "Padded browser",
            provider: "webpush",
            subscription: { endpoint: "https://fcm.googleapis.com/wp/padded", keys: paddedKeys }
        }
    });

    assert.equal(response.statusCode, 200);
    const [stored] = await store.listDevices();
    assert.ok(stored?.provider === "webpush");
    assert.deepEqual(stored.subscription.keys, paddedKeys, "registration preserves the browser's canonical spelling");
    await app.close();
});

test("register-device rejects malformed Web Push keys before any persistence or removal", async () => {
    const store = new TrackingDeviceStore();
    await store.seedDevice(seededFcmDevice(1));
    const app = fastifyApp(setup(store).registry);
    const invalidPoint = Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url");
    const malformed: Array<[string, { p256dh: string; auth: string }]> = [
        [
            "wrong-length p256dh",
            { p256dh: Buffer.alloc(64, 1).toString("base64url"), auth: RFC8291_WEB_PUSH_KEYS.auth }
        ],
        ["off-curve p256dh", { p256dh: invalidPoint, auth: RFC8291_WEB_PUSH_KEYS.auth }],
        [
            "p256dh with noncanonical padding",
            { p256dh: `${RFC8291_WEB_PUSH_KEYS.p256dh}==`, auth: RFC8291_WEB_PUSH_KEYS.auth }
        ],
        [
            "p256dh with standard-base64 alphabet",
            { p256dh: `${RFC8291_WEB_PUSH_KEYS.p256dh.slice(0, -1)}/`, auth: RFC8291_WEB_PUSH_KEYS.auth }
        ],
        [
            "p256dh with noncanonical trailing bits",
            { p256dh: `${RFC8291_WEB_PUSH_KEYS.p256dh.slice(0, -1)}5`, auth: RFC8291_WEB_PUSH_KEYS.auth }
        ],
        ["15-byte auth", { p256dh: RFC8291_WEB_PUSH_KEYS.p256dh, auth: Buffer.alloc(15, 2).toString("base64url") }],
        ["17-byte auth", { p256dh: RFC8291_WEB_PUSH_KEYS.p256dh, auth: Buffer.alloc(17, 2).toString("base64url") }],
        ["auth with partial padding", { p256dh: RFC8291_WEB_PUSH_KEYS.p256dh, auth: `${RFC8291_WEB_PUSH_KEYS.auth}=` }],
        [
            "auth with noncanonical trailing bits",
            { p256dh: RFC8291_WEB_PUSH_KEYS.p256dh, auth: `${RFC8291_WEB_PUSH_KEYS.auth.slice(0, -1)}h` }
        ],
        ["auth with whitespace", { p256dh: RFC8291_WEB_PUSH_KEYS.p256dh, auth: `${RFC8291_WEB_PUSH_KEYS.auth}\n` }]
    ];
    const before = structuredClone(await store.listDevices());

    for (const [label, keys] of malformed) {
        const response = await app.inject({
            method: "POST",
            url: "/api/v1/devices",
            headers: { authorization: `Bearer ${PASSWORD}` },
            payload: {
                name: `Invalid ${label}`,
                provider: "webpush",
                subscription: { endpoint: `https://fcm.googleapis.com/wp/invalid-${encodeURIComponent(label)}`, keys }
            }
        });
        assert.equal(response.statusCode, 400, label);
        assert.equal(store.upsertCalls, 0, `${label} cannot reach persistence`);
        assert.equal(store.removeCalls, 0, `${label} cannot remove another registration`);
        assert.deepEqual(await store.listDevices(), before);
    }
    await app.close();
});

test("delivery encryption rejects legacy malformed Web Push keys with fixed classifications", () => {
    const invalidPoint = Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url");
    assert.throws(
        () => encryptAes128gcm(Buffer.from("payload"), invalidPoint, RFC8291_WEB_PUSH_KEYS.auth),
        new Error("invalid Web Push p256dh key")
    );
    assert.throws(
        () =>
            encryptAes128gcm(
                Buffer.from("payload"),
                RFC8291_WEB_PUSH_KEYS.p256dh,
                Buffer.alloc(15, 2).toString("base64url")
            ),
        new Error("invalid Web Push auth secret")
    );
});

test("register-device accepts compatible field ceilings and rejects one-over before store mutation", async () => {
    const store = new TrackingDeviceStore();
    const app = fastifyApp(setup(store).registry);
    const endpointAt = (length: number): string => {
        const prefix = "https://fcm.googleapis.com/wp/";
        return prefix + "e".repeat(length - prefix.length);
    };
    const register = (payload: Record<string, unknown>) =>
        app.inject({
            method: "POST",
            url: "/api/v1/devices",
            headers: { authorization: `Bearer ${PASSWORD}` },
            payload
        });

    assert.equal(isPublicHttpsUrl(endpointAt(4_096)), true);
    assert.equal(isPublicHttpsUrl(endpointAt(4_097)), true, "the shared host policy has no Web Push length cap");

    assert.equal((await register({ name: "n".repeat(256), provider: "fcm", token: "t".repeat(4096) })).statusCode, 200);
    assert.equal(
        (
            await register({
                name: "w".repeat(256),
                provider: "webpush",
                subscription: {
                    endpoint: endpointAt(4096),
                    keys: RFC8291_WEB_PUSH_KEYS
                }
            })
        ).statusCode,
        200
    );
    assert.equal(store.upsertCalls, 2, "exact boundaries reach persistence");
    const before = structuredClone(await store.listDevices());

    // One code point but two UTF-16 units. The device store re-reads tokens and endpoints counting
    // UTF-16 units, so the request check counts them that way too (Zod 4's .max() counts code points).
    const emoji = String.fromCodePoint(0x1f600);
    const invalid = [
        { name: "n".repeat(257), provider: "fcm", token: "valid" },
        { name: "Phone", provider: "fcm", token: "t".repeat(4097) },
        { name: "Phone", provider: "fcm", token: emoji.repeat(2049) },
        {
            name: "Browser",
            provider: "webpush",
            subscription: { endpoint: endpointAt(4097), keys: RFC8291_WEB_PUSH_KEYS }
        },
        {
            name: "Browser",
            provider: "webpush",
            subscription: {
                endpoint: `https://fcm.googleapis.com/wp/${emoji.repeat(2034)}`,
                keys: RFC8291_WEB_PUSH_KEYS
            }
        },
        {
            name: "Browser",
            provider: "webpush",
            subscription: {
                endpoint: "https://fcm.googleapis.com/wp/key-one-over",
                keys: { p256dh: "p".repeat(1025), auth: RFC8291_WEB_PUSH_KEYS.auth }
            }
        },
        {
            name: "Browser",
            provider: "webpush",
            subscription: {
                endpoint: "https://fcm.googleapis.com/wp/auth-one-over",
                keys: { p256dh: RFC8291_WEB_PUSH_KEYS.p256dh, auth: "a".repeat(1025) }
            }
        }
    ];
    for (const payload of invalid) {
        assert.equal((await register(payload)).statusCode, 400);
        assert.equal(store.upsertCalls, 2, "invalid input cannot reach upsert");
        assert.equal(store.removeCalls, 0, "invalid input cannot delete another registration");
        assert.deepEqual(await store.listDevices(), before);
    }
    await app.close();
});

test("register-device fills the final slot then returns a fixed safe 409 without poisoning the FIFO", async () => {
    const store = new TrackingDeviceStore();
    for (let index = 0; index < 255; index += 1) await store.seedDevice(seededFcmDevice(index));
    const operation = registerDeviceOperation(store);
    const logCalls: string[] = [];
    let logger!: Logger;
    const record = (message: string, ...args: unknown[]): void => {
        logCalls.push(JSON.stringify([message, args]));
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };

    const final = await invokeDeviceRegistration(
        operation,
        { name: "Final slot", provider: "fcm", token: "final-slot-target" },
        logger
    );
    assert.equal(final.status, 200);
    assert.equal((await store.listDevices()).length, 256);
    const beforeRejected = structuredClone(await store.listDevices());
    const canary = "PRIVATE_DEVICE_LIMIT_TARGET_CANARY_97d3";
    const rejected = await invokeDeviceRegistration(
        operation,
        { name: canary, provider: "fcm", token: canary },
        logger
    );
    assert.deepEqual(rejected, {
        status: 409,
        message: "Conflict",
        error: {
            message: "registered device limit reached; remove an existing device before adding another",
            type: "device_registration_limit",
            retryable: false
        }
    });
    assert.equal(store.upsertCalls, 1, "rejected registration performs no write");
    assert.equal(store.removeCalls, 0, "the cap never auto-prunes a device");
    assert.deepEqual(await store.listDevices(), beforeRejected);
    assert.equal(JSON.stringify({ rejected, logCalls }).includes(canary), false);

    const recovered = await invokeDeviceRegistration(
        operation,
        { name: "Final slot renamed", provider: "fcm", token: "final-slot-target" },
        logger
    );
    assert.equal(recovered.status, 200, "a rejected admission leaves the FIFO usable for an existing target");
    assert.equal(registeredDeviceId(recovered.data), registeredDeviceId(final.data));
    assert.equal(store.upsertCalls, 2);
});

test("register-device updates FCM and rotates Web Push keys at the distinct-target cap", async () => {
    const store = new TrackingDeviceStore();
    const rotatedWebPushKeys = webPushKeys(2);
    for (let index = 0; index < 254; index += 1) await store.seedDevice(seededFcmDevice(index));
    await store.seedDevice({
        id: "existing-fcm",
        name: "Old phone",
        provider: "fcm",
        token: "existing-fcm-target",
        createdAt: 500
    });
    await store.seedDevice({
        id: "existing-webpush",
        name: "Old browser",
        provider: "webpush",
        subscription: {
            endpoint: "https://fcm.googleapis.com/wp/existing-at-cap",
            keys: { p256dh: "old-p256dh", auth: "old-auth" }
        },
        createdAt: 600
    });
    const operation = registerDeviceOperation(store);

    const fcm = await invokeDeviceRegistration(operation, {
        name: "Renamed phone",
        provider: "fcm",
        token: "existing-fcm-target"
    });
    const webpush = await invokeDeviceRegistration(operation, {
        name: "Rotated browser",
        provider: "webpush",
        subscription: {
            endpoint: "https://fcm.googleapis.com/wp/existing-at-cap",
            keys: rotatedWebPushKeys
        }
    });

    assert.equal(fcm.status, 200);
    assert.equal(webpush.status, 200);
    assert.equal(registeredDeviceId(fcm.data), "existing-fcm");
    assert.equal(registeredDeviceId(webpush.data), "existing-webpush");
    assert.equal(store.upsertCalls, 2);
    assert.equal(store.removeCalls, 0);
    const devices = await store.listDevices();
    assert.equal(devices.length, 256);
    assert.deepEqual(
        devices.find(device => device.id === "existing-fcm"),
        {
            id: "existing-fcm",
            name: "Renamed phone",
            provider: "fcm",
            token: "existing-fcm-target",
            createdAt: 500,
            lastActiveAt: 1000
        }
    );
    assert.deepEqual(
        devices.find(device => device.id === "existing-webpush"),
        {
            id: "existing-webpush",
            name: "Rotated browser",
            provider: "webpush",
            subscription: {
                endpoint: "https://fcm.googleapis.com/wp/existing-at-cap",
                keys: rotatedWebPushKeys
            },
            createdAt: 600,
            lastActiveAt: 1000
        }
    );
});

test("register-device permits over-cap duplicate collapse without pruning unrelated devices", async () => {
    const store = new TrackingDeviceStore();
    for (let index = 0; index < 256; index += 1) await store.seedDevice(seededFcmDevice(index));
    await store.seedDevice({
        id: "duplicate-later-a",
        name: "Duplicate A",
        provider: "fcm",
        token: "seeded-fcm-0",
        createdAt: 400
    });
    await store.seedDevice({
        id: "duplicate-later-b",
        name: "Duplicate B",
        provider: "fcm",
        token: "seeded-fcm-0",
        createdAt: 500
    });
    const operation = registerDeviceOperation(store);

    const collapsed = await invokeDeviceRegistration(operation, {
        name: "Canonical at cap",
        provider: "fcm",
        token: "seeded-fcm-0"
    });

    assert.equal(collapsed.status, 200);
    assert.equal(registeredDeviceId(collapsed.data), "seeded-device-0");
    assert.equal(store.upsertCalls, 1);
    assert.equal(store.removeCalls, 2, "only duplicates of the requested target are removed");
    const devices = await store.listDevices();
    assert.equal(devices.length, 256);
    assert.ok(
        devices.some(device => device.id === "seeded-device-255"),
        "unrelated final target is preserved"
    );
});

test("concurrent distinct registrations serialize the final slot to one success and one fixed 409", async () => {
    const store = new FirstUpsertGateStore();
    for (let index = 0; index < 255; index += 1) await store.seedDevice(seededFcmDevice(index));
    const operation = registerDeviceOperation(store);

    const first = invokeDeviceRegistration(operation, {
        name: "Concurrent final A",
        provider: "fcm",
        token: "concurrent-final-a"
    });
    await store.firstUpsertStarted;
    const second = invokeDeviceRegistration(operation, {
        name: "Concurrent final B",
        provider: "fcm",
        token: "concurrent-final-b"
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(store.upsertCalls, 1, "the second cap decision waits behind the first mutation");
    store.releaseFirstUpsert();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(firstResult.status, 200);
    assert.deepEqual(secondResult, {
        status: 409,
        message: "Conflict",
        error: {
            message: "registered device limit reached; remove an existing device before adding another",
            type: "device_registration_limit",
            retryable: false
        }
    });
    assert.equal(store.upsertCalls, 1);
    assert.equal((await store.listDevices()).length, 256);
});

test("register-device keeps one stable FCM identity across sequential and concurrent admission", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    const register = (name: string, token: string) =>
        app.inject({
            method: "POST",
            url: "/api/v1/devices",
            headers: { authorization: `Bearer ${PASSWORD}` },
            payload: { name, provider: "fcm", token }
        });

    const first = await register("First name", "stable-fcm-target");
    const repeated = await register("Updated name", "stable-fcm-target");
    assert.equal(first.statusCode, 200);
    assert.equal(repeated.statusCode, 200);
    assert.equal(repeated.json().data.id, first.json().data.id, "sequential reconnect retains the device id");
    assert.deepEqual(await store.listDevices(), [
        {
            id: first.json().data.id,
            name: "Updated name",
            provider: "fcm",
            token: "stable-fcm-target",
            createdAt: 1000,
            lastActiveAt: 1000
        }
    ]);

    const distinct = await register("Different phone", "different-fcm-target");
    assert.equal(distinct.statusCode, 200);
    assert.notEqual(distinct.json().data.id, first.json().data.id);
    assert.equal((await store.listDevices()).length, 2, "different FCM targets remain separate devices");
    await app.close();

    const gatedStore = new FirstUpsertGateStore();
    const concurrentOperation = setup(gatedStore).ops.find(candidate => candidate.name === "register-device")!;
    const request = (name: string) =>
        executeOperation(
            concurrentOperation,
            { input: { name, provider: "fcm", token: "concurrent-fcm-target" }, credential: PASSWORD },
            { logger: silent },
            { password: PASSWORD }
        );
    const concurrentFirst = request("Concurrent first");
    await gatedStore.firstUpsertStarted;
    const concurrentSecond = request("Concurrent second");
    await new Promise<void>(resolve => setImmediate(resolve));
    const callsWhileFirstMutationWasBlocked = gatedStore.upsertCalls;
    gatedStore.releaseFirstUpsert();
    const [firstResult, secondResult] = await Promise.all([concurrentFirst, concurrentSecond]);

    assert.equal(callsWhileFirstMutationWasBlocked, 1, "the second registration waits outside the mutation boundary");
    assert.equal(firstResult.status, 200);
    assert.equal(secondResult.status, 200);
    const firstId = registeredDeviceId(firstResult.data);
    assert.equal(registeredDeviceId(secondResult.data), firstId);
    assert.deepEqual(await gatedStore.listDevices(), [
        {
            id: firstId,
            name: "Concurrent second",
            provider: "fcm",
            token: "concurrent-fcm-target",
            createdAt: 1000,
            lastActiveAt: 1000
        }
    ]);
});

test("register-device keeps one Web Push endpoint identity and replaces rotated subscription keys", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    const endpoint = "https://fcm.googleapis.com/wp/stable-endpoint";
    const originalKeys = webPushKeys(3);
    const rotatedKeys = webPushKeys(4);
    const distinctKeys = webPushKeys(5);
    const register = (name: string, target: string, p256dh: string, auth: string) =>
        app.inject({
            method: "POST",
            url: "/api/v1/devices",
            headers: { authorization: `Bearer ${PASSWORD}` },
            payload: { name, provider: "webpush", subscription: { endpoint: target, keys: { p256dh, auth } } }
        });

    const first = await register("Browser", endpoint, originalKeys.p256dh, originalKeys.auth);
    const rotated = await register("Renamed browser", endpoint, rotatedKeys.p256dh, rotatedKeys.auth);
    assert.equal(first.statusCode, 200);
    assert.equal(rotated.statusCode, 200);
    assert.equal(rotated.json().data.id, first.json().data.id, "key rotation retains the endpoint's device id");
    assert.deepEqual(await store.listDevices(), [
        {
            id: first.json().data.id,
            name: "Renamed browser",
            provider: "webpush",
            subscription: {
                endpoint,
                keys: rotatedKeys
            },
            createdAt: 1000,
            lastActiveAt: 1000
        }
    ]);

    const distinct = await register(
        "Different browser",
        "https://fcm.googleapis.com/wp/different-endpoint",
        distinctKeys.p256dh,
        distinctKeys.auth
    );
    assert.equal(distinct.statusCode, 200);
    assert.notEqual(distinct.json().data.id, first.json().data.id);
    assert.equal((await store.listDevices()).length, 2, "different Web Push endpoints remain separate devices");

    const crossProvider = await app.inject({
        method: "POST",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: { name: "FCM URL-shaped token", provider: "fcm", token: endpoint }
    });
    assert.equal(crossProvider.statusCode, 200);
    assert.notEqual(crossProvider.json().data.id, first.json().data.id);
    assert.equal((await store.listDevices()).length, 3, "equal raw target text never merges different providers");
    await app.close();

    const gatedStore = new FirstUpsertGateStore();
    const concurrentOperation = setup(gatedStore).ops.find(candidate => candidate.name === "register-device")!;
    const concurrentEndpoint = "https://fcm.googleapis.com/wp/concurrent-endpoint";
    const concurrentKeysOne = webPushKeys(6);
    const concurrentKeysTwo = webPushKeys(7);
    const request = (name: string, keys: { p256dh: string; auth: string }) =>
        executeOperation(
            concurrentOperation,
            {
                input: {
                    name,
                    provider: "webpush",
                    subscription: {
                        endpoint: concurrentEndpoint,
                        keys
                    }
                },
                credential: PASSWORD
            },
            { logger: silent },
            { password: PASSWORD }
        );
    const concurrentFirst = request("Concurrent browser one", concurrentKeysOne);
    await gatedStore.firstUpsertStarted;
    const concurrentSecond = request("Concurrent browser two", concurrentKeysTwo);
    await new Promise<void>(resolve => setImmediate(resolve));
    const callsWhileFirstMutationWasBlocked = gatedStore.upsertCalls;
    gatedStore.releaseFirstUpsert();
    const [firstResult, secondResult] = await Promise.all([concurrentFirst, concurrentSecond]);

    assert.equal(callsWhileFirstMutationWasBlocked, 1, "the second endpoint admission waits for the first mutation");
    assert.equal(firstResult.status, 200);
    assert.equal(secondResult.status, 200);
    const firstId = registeredDeviceId(firstResult.data);
    assert.equal(registeredDeviceId(secondResult.data), firstId);
    assert.deepEqual(await gatedStore.listDevices(), [
        {
            id: firstId,
            name: "Concurrent browser two",
            provider: "webpush",
            subscription: {
                endpoint: concurrentEndpoint,
                keys: concurrentKeysTwo
            },
            createdAt: 1000,
            lastActiveAt: 1000
        }
    ]);
});

test("register-device deterministically collapses historical target duplicates", async () => {
    const store = new InMemoryConfigStore();
    const currentWebPushKeys = webPushKeys(8);
    for (const device of [
        { id: "fcm-z", name: "Older z", provider: "fcm", token: "duplicate-fcm", createdAt: 100 },
        { id: "fcm-new", name: "Newer", provider: "fcm", token: "duplicate-fcm", createdAt: 200 },
        { id: "fcm-a", name: "Older a", provider: "fcm", token: "duplicate-fcm", createdAt: 100 },
        {
            id: "web-new",
            name: "Web newer",
            provider: "webpush",
            subscription: {
                endpoint: "https://fcm.googleapis.com/wp/duplicate",
                keys: { p256dh: "old-new-p256dh", auth: "old-new-auth" }
            },
            createdAt: 400
        },
        {
            id: "web-old",
            name: "Web older",
            provider: "webpush",
            subscription: {
                endpoint: "https://fcm.googleapis.com/wp/duplicate",
                keys: { p256dh: "old-old-p256dh", auth: "old-old-auth" }
            },
            createdAt: 300
        }
    ] satisfies Device[]) {
        await store.upsertDevice(device);
    }
    const app = fastifyApp(setup(store).registry);

    const fcm = await app.inject({
        method: "POST",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: { name: "Canonical FCM", provider: "fcm", token: "duplicate-fcm" }
    });
    const web = await app.inject({
        method: "POST",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: {
            name: "Canonical Web Push",
            provider: "webpush",
            subscription: {
                endpoint: "https://fcm.googleapis.com/wp/duplicate",
                keys: currentWebPushKeys
            }
        }
    });

    assert.equal(fcm.statusCode, 200);
    assert.equal(web.statusCode, 200);
    assert.equal(fcm.json().data.id, "fcm-a", "oldest createdAt then lexical id selects the FCM survivor");
    assert.equal(web.json().data.id, "web-old", "the oldest Web Push row survives");
    assert.deepEqual(await store.listDevices(), [
        {
            id: "fcm-a",
            name: "Canonical FCM",
            provider: "fcm",
            token: "duplicate-fcm",
            createdAt: 100,
            lastActiveAt: 1000
        },
        {
            id: "web-old",
            name: "Canonical Web Push",
            provider: "webpush",
            subscription: {
                endpoint: "https://fcm.googleapis.com/wp/duplicate",
                keys: currentWebPushKeys
            },
            createdAt: 300,
            lastActiveAt: 1000
        }
    ]);
    await app.close();
});

test("a scoped device adopts an unmanaged legacy target without losing its enrolled FCM key", async () => {
    class FailFirstLegacyCleanupStore extends InMemoryConfigStore {
        readonly events: string[] = [];
        #failCleanup = true;

        async seedDevice(device: Device): Promise<void> {
            await super.upsertDevice(device);
        }

        override async upsertDevice(device: Device): Promise<void> {
            this.events.push(`upsert:${device.id}`);
            await super.upsertDevice(device);
        }

        override async removeDevice(id: string): Promise<void> {
            this.events.push(`remove:${id}`);
            if (this.#failCleanup) {
                this.#failCleanup = false;
                throw new Error("injected legacy cleanup failure");
            }
            await super.removeDevice(id);
        }
    }

    const legacyDeviceId = "10000000-0000-4000-8000-000000000001";
    const scopedDeviceId = "20000000-0000-4000-8000-000000000002";
    const pushEncryptionKey = Buffer.alloc(32, 17).toString("base64url");
    const target = "legacy-fcm-target-for-scoped-adoption";
    const store = new FailFirstLegacyCleanupStore();
    await store.seedDevice({
        id: legacyDeviceId,
        name: "Legacy phone",
        provider: "fcm",
        token: target,
        createdAt: 500,
        pushEncryptionKey
    });
    const operation = buildTestCoreOperations({
        configStore: store,
        version: "9.9.9",
        now: () => 1_000,
        deviceCredentials: {
            authorize: () => ({ result: "unauthorized" }),
            serverInstallationId: () => "40000000-0000-4000-8000-000000000004",
            pushDeviceAuthority: () => ({
                managedDeviceIds: new Set<string>(),
                authorizedDeviceIds: new Set([scopedDeviceId]),
                authorizedPrincipalIdsByDeviceId: new Map([[scopedDeviceId, "30000000-0000-4000-8000-000000000003"]])
            })
        }
    }).find(candidate => candidate.name === "register-device")!;
    const principal: DeviceAuthPrincipal = {
        kind: "device",
        credentialId: "30000000-0000-4000-8000-000000000003",
        deviceId: scopedDeviceId,
        scopes: ["push:self"]
    };
    const input = { name: "Scoped phone", provider: "fcm", token: target };

    const interrupted = await invokeScopedDeviceRegistration(operation, input, principal);
    assert.deepEqual(interrupted, {
        status: 503,
        message: "Service Unavailable",
        error: {
            message: "push registration adoption is incomplete; retry the same registration",
            type: "device_adoption_cleanup_incomplete",
            retryable: true
        }
    });
    assert.deepEqual(store.events, [`upsert:${scopedDeviceId}`, `remove:${legacyDeviceId}`]);
    assert.deepEqual(
        (await store.listDevices()).map(device => ({
            id: device.id,
            pushEncryptionKey: device.provider === "fcm" ? device.pushEncryptionKey : undefined
        })),
        [
            { id: legacyDeviceId, pushEncryptionKey },
            { id: scopedDeviceId, pushEncryptionKey }
        ],
        "the new credential-owned row is durable before a failed cleanup and inherits V2 enrollment"
    );

    const retried = await invokeScopedDeviceRegistration(operation, input, principal);
    assert.deepEqual(retried, {
        status: 200,
        message: "Success",
        data: { id: scopedDeviceId }
    });
    assert.deepEqual(await store.listDevices(), [
        {
            id: scopedDeviceId,
            name: "Scoped phone",
            provider: "fcm",
            token: target,
            createdAt: 500,
            lastActiveAt: 1_000,
            pushEncryptionKey,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE
        }
    ]);
});

test("omitted-key refresh makes V3 authoritative over a cleanup-interrupted V2 duplicate", async () => {
    const deviceId = "20000000-0000-4000-8000-000000000002";
    const credentialId = "30000000-0000-4000-8000-000000000003";
    const target = "cleanup-interrupted-fcm-target";
    const v2Key = Buffer.alloc(32, 0x22).toString("base64url");
    const v3Key = Buffer.alloc(32, 0x33).toString("base64url");
    const rotationId = "40000000-0000-4000-8000-000000000004";
    const seedDuplicateState = async (): Promise<TrackingDeviceStore> => {
        const store = new TrackingDeviceStore();
        await store.seedDevice({
            id: "legacy-v2-row",
            name: "Legacy row",
            provider: "fcm",
            token: target,
            createdAt: 100,
            pushEncryptionKey: v2Key,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE
        });
        await store.seedDevice({
            id: deviceId,
            name: "Scoped V3 row",
            provider: "fcm",
            token: target,
            createdAt: 500,
            pushEncryptionKey: v3Key,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
            pushEncryptionKeyVersion: 2,
            pushEncryptionRotationId: rotationId,
            pushEncryptionPreviousKeyExpiresAt: 10_000
        });
        return store;
    };
    const operationFor = (store: TrackingDeviceStore) =>
        buildTestCoreOperations({
            configStore: store,
            version: "9.9.9",
            now: () => 2_000,
            deviceCredentials: {
                authorize: () => ({ result: "unauthorized" }),
                serverInstallationId: () => "10000000-0000-4000-8000-000000000001",
                pushDeviceAuthority: () => ({
                    managedDeviceIds: new Set([deviceId]),
                    authorizedDeviceIds: new Set([deviceId]),
                    authorizedPrincipalIdsByDeviceId: new Map([[deviceId, credentialId]])
                })
            }
        }).find(candidate => candidate.name === "register-device")!;
    const expectedDevice = (name: string): Device => ({
        id: deviceId,
        name,
        provider: "fcm",
        token: target,
        createdAt: 500,
        lastActiveAt: 2_000,
        pushEncryptionKey: v3Key,
        pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
        pushEncryptionKeyVersion: 2,
        pushEncryptionRotationId: rotationId,
        pushEncryptionPreviousKeyExpiresAt: 10_000
    });
    const principal: DeviceAuthPrincipal = {
        kind: "device",
        credentialId,
        deviceId,
        scopes: ["push:self"]
    };

    const scopedStore = await seedDuplicateState();
    assert.deepEqual(
        await invokeScopedDeviceRegistration(
            operationFor(scopedStore),
            { name: "Scoped refresh", provider: "fcm", token: target },
            principal
        ),
        { status: 200, message: "Success", data: { id: deviceId } }
    );
    assert.deepEqual(await scopedStore.listDevices(), [expectedDevice("Scoped refresh")]);
    assert.equal(scopedStore.upsertCalls, 1);
    assert.equal(scopedStore.removeCalls, 1);

    const sharedStore = await seedDuplicateState();
    assert.deepEqual(
        await invokeDeviceRegistration(operationFor(sharedStore), {
            name: "Shared refresh",
            provider: "fcm",
            token: target
        }),
        { status: 200, message: "Success", data: { id: deviceId } }
    );
    assert.deepEqual(await sharedStore.listDevices(), [expectedDevice("Shared refresh")]);
    assert.equal(sharedStore.upsertCalls, 1);
    assert.equal(sharedStore.removeCalls, 1);
});

test("scoped registration cannot adopt managed targets and reduced credentials cannot register", async () => {
    const managedDeviceId = "40000000-0000-4000-8000-000000000004";
    const claimantDeviceId = "50000000-0000-4000-8000-000000000005";
    const store = new TrackingDeviceStore();
    await store.seedDevice({
        id: managedDeviceId,
        name: "Managed phone",
        provider: "fcm",
        token: "managed-fcm-target",
        createdAt: 500
    });
    const operation = buildTestCoreOperations({
        configStore: store,
        version: "9.9.9",
        now: () => 1_000,
        deviceCredentials: {
            authorize: () => ({ result: "unauthorized" }),
            serverInstallationId: () => "80000000-0000-4000-8000-000000000008",
            pushDeviceAuthority: () => ({
                // The durable inventory deliberately includes revoked credential tombstones.
                managedDeviceIds: new Set([managedDeviceId]),
                authorizedDeviceIds: new Set([claimantDeviceId]),
                authorizedPrincipalIdsByDeviceId: new Map([[claimantDeviceId, "60000000-0000-4000-8000-000000000006"]])
            })
        }
    }).find(candidate => candidate.name === "register-device")!;
    const claimant: DeviceAuthPrincipal = {
        kind: "device",
        credentialId: "60000000-0000-4000-8000-000000000006",
        deviceId: claimantDeviceId,
        scopes: ["push:self"]
    };

    assert.deepEqual(
        await invokeScopedDeviceRegistration(
            operation,
            { name: "Claimant", provider: "fcm", token: "managed-fcm-target" },
            claimant
        ),
        {
            status: 409,
            message: "Conflict",
            error: {
                message: "push delivery target is already owned by another device",
                type: "device_target_owned",
                retryable: false
            }
        }
    );

    const reducedPrincipal: DeviceAuthPrincipal = {
        ...claimant,
        credentialId: "70000000-0000-4000-8000-000000000007",
        scopes: ["server:read"]
    };
    assert.deepEqual(
        await invokeScopedDeviceRegistration(
            operation,
            { name: "Reduced", provider: "fcm", token: "new-fcm-target" },
            reducedPrincipal
        ),
        {
            status: 403,
            message: "Forbidden",
            error: {
                type: "insufficient_scope",
                message: "device credential does not permit this operation"
            }
        }
    );
    assert.equal(store.upsertCalls, 0);
    assert.equal(store.removeCalls, 0);
    assert.equal((await store.listDevices())[0]?.id, managedDeviceId);
});

test("a failed registration does not poison later admission or expose delivery material", async () => {
    const failedEndpoint = "https://fcm.googleapis.com/wp/PRIVATE_FAILED_ENDPOINT_CANARY_61f3";
    const failedKeys = webPushKeys(9);
    const failedP256dh = failedKeys.p256dh;
    const failedAuth = failedKeys.auth;
    class FailFirstUpsertStore extends InMemoryConfigStore {
        calls = 0;

        override async upsertDevice(device: Device): Promise<void> {
            this.calls += 1;
            if (this.calls === 1) {
                const target = device.provider === "fcm" ? device.token : device.subscription.endpoint;
                const keys = device.provider === "webpush" ? JSON.stringify(device.subscription.keys) : "";
                throw Object.assign(new Error(`injected write failure for ${target} ${keys}`), { code: "EIO" });
            }
            await super.upsertDevice(device);
        }
    }

    const store = new FailFirstUpsertStore();
    const { ops } = setup(store);
    const operation = ops.find(candidate => candidate.name === "register-device")!;
    const logCalls: string[] = [];
    let logger!: Logger;
    const capture = (message: string, ...args: unknown[]): void => {
        logCalls.push(JSON.stringify([message, args]));
    };
    logger = {
        trace: capture,
        debug: capture,
        info: capture,
        warn: capture,
        error: capture,
        fatal: capture,
        child: () => logger
    };
    const invoke = (input: unknown) =>
        executeOperation(operation, { input, credential: PASSWORD }, { logger }, { password: PASSWORD });

    const failed = await invoke({
        name: "Failed browser",
        provider: "webpush",
        subscription: { endpoint: failedEndpoint, keys: { p256dh: failedP256dh, auth: failedAuth } }
    });
    const recovered = await invoke({ name: "Recovered phone", provider: "fcm", token: "recovered-fcm-target" });

    assert.equal(failed.status, 500);
    assert.equal(recovered.status, 200, "a rejected admission tail releases the next registration");
    assert.equal(store.calls, 2);
    assert.equal((await store.listDevices()).length, 1);
    assert.ok(logCalls.length > 0, "the injected store failure reaches the reviewed error logger");
    const publicAndLogged = JSON.stringify({ failed, logCalls });
    for (const secret of [failedEndpoint, failedP256dh, failedAuth]) {
        assert.ok(!publicAndLogged.includes(secret), `registration failure must not expose ${secret}`);
    }
});

test("register-device reports a redacted retryable 503 when secure key storage is unavailable", async () => {
    const privateCanary = "PRIVATE_DEVICE_KEYCHAIN_CANARY_45a9";
    class UnavailableSecretStore extends InMemoryConfigStore {
        override async upsertDevice(): Promise<void> {
            throw new SecretStorageUnavailableError(privateCanary);
        }
    }

    const operation = registerDeviceOperation(new UnavailableSecretStore());
    assert.ok(operation.errors?.some(error => error.type === "secret_storage_unavailable"));
    const response = await invokeDeviceRegistration(operation, {
        name: "Encrypted phone",
        provider: "fcm",
        token: "PRIVATE_FCM_TARGET_CANARY_9861",
        pushEncryption: {
            type: FCM_PUSH_ENCRYPTION_TYPE,
            key: Buffer.alloc(32, 7).toString("base64url")
        }
    });

    assert.deepEqual(response, {
        status: 503,
        message: "Service Unavailable",
        error: {
            message: "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator.",
            type: "secret_storage_unavailable",
            retryable: true
        }
    });
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_/);
});

test("FCM V3 registration requires a live scoped principal and acknowledges its exact identity", async () => {
    const serverInstallationId = "10000000-0000-4000-8000-000000000001";
    const deviceId = "20000000-0000-4000-8000-000000000002";
    const credentialId = "30000000-0000-4000-8000-000000000003";
    const secondDeviceId = "50000000-0000-4000-8000-000000000005";
    const secondCredentialId = "60000000-0000-4000-8000-000000000006";
    const pushEncryptionKey = Buffer.alloc(32, 0x33).toString("base64url");
    const store = new TrackingDeviceStore();
    let active = true;
    const operation = buildTestCoreOperations({
        configStore: store,
        version: "9.9.9",
        now: () => 1_000,
        deviceCredentials: {
            serverInstallationId: () => serverInstallationId,
            authorize: identity =>
                active &&
                ((identity.credentialId === credentialId && identity.deviceId === deviceId) ||
                    (identity.credentialId === secondCredentialId && identity.deviceId === secondDeviceId))
                    ? {
                          result: "ok",
                          credential: {
                              credentialId: identity.credentialId,
                              deviceId: identity.deviceId,
                              scopes: ["push:self"] as const
                          }
                      }
                    : { result: "unauthorized" },
            pushDeviceAuthority: () => ({
                managedDeviceIds: new Set([deviceId, secondDeviceId]),
                authorizedDeviceIds: active ? new Set([deviceId, secondDeviceId]) : new Set<string>(),
                authorizedPrincipalIdsByDeviceId: active
                    ? new Map([
                          [deviceId, credentialId],
                          [secondDeviceId, secondCredentialId]
                      ])
                    : new Map<string, string>()
            })
        }
    }).find(candidate => candidate.name === "register-device")!;
    const input = {
        name: "V3 phone",
        provider: "fcm",
        token: "v3-fcm-target",
        pushEncryption: { type: FCM_PUSH_ENCRYPTION_TYPE_V3, key: pushEncryptionKey }
    } as const;

    assert.deepEqual(await invokeDeviceRegistration(operation, input), {
        status: 403,
        message: "Forbidden",
        error: {
            message: "FCM V3 encryption requires an active scoped device credential",
            type: "fcm_v3_scoped_principal_required",
            retryable: false
        }
    });
    assert.equal(store.upsertCalls, 0, "shared-password V3 cannot create a push row");

    const principal: DeviceAuthPrincipal = {
        kind: "device",
        credentialId,
        deviceId,
        scopes: ["push:self"]
    };
    const expectedAcknowledgement = {
        status: 200,
        message: "Success",
        data: {
            id: deviceId,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
            pushEncryptionIdentity: { serverInstallationId, principalId: credentialId, deviceId },
            pushEncryptionKeyVersion: 1
        }
    } as const;
    assert.deepEqual(await invokeScopedDeviceRegistration(operation, input, principal), expectedAcknowledgement);
    assert.deepEqual(await store.listDevices(), [
        {
            id: deviceId,
            name: "V3 phone",
            provider: "fcm",
            token: "v3-fcm-target",
            createdAt: 1_000,
            pushEncryptionKey,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
            pushEncryptionKeyVersion: 1
        }
    ]);
    assert.deepEqual(
        await invokeScopedDeviceRegistration(operation, input, principal),
        expectedAcknowledgement,
        "a token/key refresh keeps the active installation, principal, and device binding exact"
    );
    assert.deepEqual(
        await invokeScopedDeviceRegistration(
            operation,
            { name: input.name, provider: input.provider, token: input.token },
            principal
        ),
        { status: 200, message: "Success", data: { id: deviceId } },
        "an omitted-key compatibility refresh remains available without selecting a weaker key"
    );
    const [afterOmittedKeyRefresh] = await store.listDevices();
    assert.ok(afterOmittedKeyRefresh?.provider === "fcm");
    assert.equal(afterOmittedKeyRefresh.pushEncryptionKey, pushEncryptionKey);
    assert.equal(afterOmittedKeyRefresh.pushEncryptionType, FCM_PUSH_ENCRYPTION_TYPE_V3);
    const v2DowngradeInput = {
        ...input,
        pushEncryption: {
            type: FCM_PUSH_ENCRYPTION_TYPE,
            key: Buffer.alloc(32, 0x55).toString("base64url")
        }
    } as const;
    const v2DowngradeForbidden = {
        status: 409,
        message: "Conflict",
        error: {
            message: "scoped FCM registration cannot select V2 encryption",
            type: "fcm_scoped_v2_downgrade_forbidden",
            retryable: false
        }
    } as const;
    assert.deepEqual(
        await invokeScopedDeviceRegistration(operation, v2DowngradeInput, principal),
        v2DowngradeForbidden,
        "a scoped bearer cannot replace V3 with an attacker-selected V2 key"
    );
    const beforeSharedPasswordDowngrade = structuredClone(await store.listDevices());
    assert.deepEqual(
        await invokeDeviceRegistration(operation, v2DowngradeInput),
        v2DowngradeForbidden,
        "shared-password compatibility cannot replace an already-migrated token with V2"
    );
    assert.deepEqual(
        await store.listDevices(),
        beforeSharedPasswordDowngrade,
        "the rejected compatibility request leaves the exact V3 key generation unchanged"
    );
    assert.equal(store.upsertCalls, 3);

    const rotatedPushEncryptionKey = Buffer.alloc(32, 0x66).toString("base64url");
    const rotationId = "40000000-0000-4000-8000-000000000004";
    const rotationInput = {
        ...input,
        pushEncryption: {
            type: FCM_PUSH_ENCRYPTION_TYPE_V3,
            key: rotatedPushEncryptionKey,
            rotation: { id: rotationId, previousKeyVersion: 1 }
        }
    } as const;
    const rotationAcknowledgement = {
        status: 200,
        message: "Success",
        data: {
            id: deviceId,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
            pushEncryptionIdentity: { serverInstallationId, principalId: credentialId, deviceId },
            pushEncryptionKeyVersion: 2,
            pushEncryptionRotationId: rotationId,
            pushEncryptionPreviousKeyExpiresAt: 1_000 + FCM_PUSH_KEY_ROTATION_OVERLAP_MS
        }
    } as const;
    assert.deepEqual(
        await invokeScopedDeviceRegistration(operation, rotationInput, principal),
        rotationAcknowledgement
    );
    const durableRotation = structuredClone(await store.listDevices());
    assert.deepEqual(
        await invokeScopedDeviceRegistration(
            operation,
            {
                ...rotationInput,
                pushEncryption: {
                    type: FCM_PUSH_ENCRYPTION_TYPE_V3,
                    key: rotatedPushEncryptionKey
                }
            },
            principal
        ),
        {
            status: 200,
            message: "Success",
            data: {
                id: deviceId,
                pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
                pushEncryptionIdentity: { serverInstallationId, principalId: credentialId, deviceId },
                pushEncryptionKeyVersion: 2
            }
        },
        "an ordinary same-key refresh does not impersonate a rotation acknowledgement"
    );
    assert.deepEqual(
        await store.listDevices(),
        durableRotation,
        "the same-key refresh preserves the exact durable rotation id and overlap deadline"
    );
    assert.deepEqual(
        await invokeScopedDeviceRegistration(operation, rotationInput, principal),
        rotationAcknowledgement,
        "the exact lost-ack retry still returns the original pair without extending its overlap"
    );
    assert.deepEqual(
        await invokeScopedDeviceRegistration(
            operation,
            {
                ...rotationInput,
                pushEncryption: {
                    ...rotationInput.pushEncryption,
                    key: Buffer.alloc(32, 0x77).toString("base64url")
                }
            },
            principal
        ),
        {
            status: 409,
            message: "Conflict",
            error: {
                message: "FCM push key rotation conflicts with the active key version",
                type: "fcm_push_key_rotation_conflict",
                retryable: false
            }
        },
        "a stale previous generation cannot replace the active key"
    );
    assert.deepEqual(await store.listDevices(), [
        {
            id: deviceId,
            name: "V3 phone",
            provider: "fcm",
            token: "v3-fcm-target",
            createdAt: 1_000,
            lastActiveAt: 1_000,
            pushEncryptionKey: rotatedPushEncryptionKey,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
            pushEncryptionKeyVersion: 2,
            pushEncryptionRotationId: rotationId,
            pushEncryptionPreviousKeyExpiresAt: 1_000 + FCM_PUSH_KEY_ROTATION_OVERLAP_MS
        }
    ]);
    assert.equal(store.upsertCalls, 6);

    const secondPrincipal: DeviceAuthPrincipal = {
        kind: "device",
        credentialId: secondCredentialId,
        deviceId: secondDeviceId,
        scopes: ["push:self"]
    };
    const secondKey = Buffer.alloc(32, 0x22).toString("base64url");
    const secondInput = {
        name: "Second V3 phone",
        provider: "fcm",
        token: "second-v3-fcm-target",
        pushEncryption: { type: FCM_PUSH_ENCRYPTION_TYPE_V3, key: secondKey }
    } as const;
    const secondInitial = await invokeScopedDeviceRegistration(operation, secondInput, secondPrincipal);
    assert.equal(secondInitial.status, 200);
    assert.equal((secondInitial as { data?: { pushEncryptionKeyVersion?: number } }).data?.pushEncryptionKeyVersion, 1);
    const secondRotationId = "70000000-0000-4000-8000-000000000007";
    const secondRotatedKey = Buffer.alloc(32, 0x23).toString("base64url");
    const secondRotation = await invokeScopedDeviceRegistration(
        operation,
        {
            ...secondInput,
            pushEncryption: {
                type: FCM_PUSH_ENCRYPTION_TYPE_V3,
                key: secondRotatedKey,
                rotation: { id: secondRotationId, previousKeyVersion: 1 }
            }
        },
        secondPrincipal
    );
    assert.equal(secondRotation.status, 200);
    assert.equal(
        (secondRotation as { data?: { pushEncryptionKeyVersion?: number } }).data?.pushEncryptionKeyVersion,
        2
    );
    const afterSecondRotation = await store.listDevices();
    const firstAfterSecondRotation = afterSecondRotation.find(device => device.id === deviceId);
    const secondAfterRotation = afterSecondRotation.find(device => device.id === secondDeviceId);
    assert.ok(firstAfterSecondRotation?.provider === "fcm");
    assert.equal(firstAfterSecondRotation.pushEncryptionKey, rotatedPushEncryptionKey);
    assert.equal(firstAfterSecondRotation.pushEncryptionRotationId, rotationId);
    assert.ok(secondAfterRotation?.provider === "fcm");
    assert.equal(secondAfterRotation.pushEncryptionKey, secondRotatedKey);
    assert.equal(secondAfterRotation.pushEncryptionRotationId, secondRotationId);
    assert.equal(store.upsertCalls, 8, "each device advances only its own durable key generation");

    active = false;
    assert.equal((await invokeScopedDeviceRegistration(operation, input, principal)).status, 403);
    assert.equal(store.upsertCalls, 8, "a revoked durable principal cannot rotate the V3 key");
});

/** One V3 phone with a live scoped credential, set up like the FCM V3 registration test above. */
function v3PhoneRegistration() {
    const serverInstallationId = "10000000-0000-4000-8000-000000000001";
    const deviceId = "20000000-0000-4000-8000-000000000002";
    const credentialId = "30000000-0000-4000-8000-000000000003";
    const store = new TrackingDeviceStore();
    const operation = buildTestCoreOperations({
        configStore: store,
        version: "9.9.9",
        now: () => 1_000,
        deviceCredentials: {
            serverInstallationId: () => serverInstallationId,
            authorize: identity =>
                identity.credentialId === credentialId && identity.deviceId === deviceId
                    ? {
                          result: "ok",
                          credential: { credentialId, deviceId, scopes: ["push:self"] as const }
                      }
                    : { result: "unauthorized" },
            pushDeviceAuthority: () => ({
                managedDeviceIds: new Set([deviceId]),
                authorizedDeviceIds: new Set([deviceId]),
                authorizedPrincipalIdsByDeviceId: new Map([[deviceId, credentialId]])
            })
        }
    }).find(candidate => candidate.name === "register-device")!;
    const principal: DeviceAuthPrincipal = { kind: "device", credentialId, deviceId, scopes: ["push:self"] };
    /** Register `key`, with rotation metadata when the phone is replacing its key. */
    const register = (key: string, rotation?: { id: string; previousKeyVersion: number }) =>
        invokeScopedDeviceRegistration(
            operation,
            {
                name: "V3 phone",
                provider: "fcm",
                token: "v3-fcm-target",
                pushEncryption: { type: FCM_PUSH_ENCRYPTION_TYPE_V3, key, ...(rotation ? { rotation } : {}) }
            },
            principal
        );
    /** The 200 answer for `keyVersion`, echoing the rotation when one was accepted. */
    const acknowledgement = (keyVersion: number, rotationId?: string) => ({
        status: 200,
        message: "Success",
        data: {
            id: deviceId,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
            pushEncryptionIdentity: { serverInstallationId, principalId: credentialId, deviceId },
            pushEncryptionKeyVersion: keyVersion,
            ...(rotationId === undefined
                ? {}
                : {
                      pushEncryptionRotationId: rotationId,
                      pushEncryptionPreviousKeyExpiresAt: 1_000 + FCM_PUSH_KEY_ROTATION_OVERLAP_MS
                  })
        }
    });
    return { store, deviceId, register, acknowledgement };
}

const ROTATION_CONFLICT = {
    status: 409,
    message: "Conflict",
    error: {
        message: "FCM push key rotation conflicts with the active key version",
        type: "fcm_push_key_rotation_conflict",
        retryable: false
    }
} as const;

test("a V3 phone whose push row was removed recovers at its next key rotation", async () => {
    const { store, deviceId, register, acknowledgement } = v3PhoneRegistration();
    const k1 = Buffer.alloc(32, 0x31).toString("base64url");
    const k2 = Buffer.alloc(32, 0x32).toString("base64url");
    const k3 = Buffer.alloc(32, 0x33).toString("base64url");
    const k4 = Buffer.alloc(32, 0x34).toString("base64url");
    const firstRotation = "40000000-0000-4000-8000-000000000004";
    const secondRotation = "50000000-0000-4000-8000-000000000005";

    assert.deepEqual(await register(k1), acknowledgement(1));
    assert.deepEqual(
        await register(k2, { id: firstRotation, previousKeyVersion: 1 }),
        acknowledgement(2, firstRotation)
    );
    // Dashboard Remove, Purge or a dead FCM token deletes the row; the phone keeps counting.
    await store.removeDevice(deviceId);
    assert.deepEqual(await register(k2), acknowledgement(1), "a plain refresh re-enrolls at version 1, as before");

    assert.deepEqual(
        await register(k3, { id: secondRotation, previousKeyVersion: 2 }),
        acknowledgement(3, secondRotation),
        "the next rotation follows the phone's own key numbering"
    );
    const [row] = await store.listDevices();
    assert.ok(row?.provider === "fcm");
    assert.equal(row.pushEncryptionKey, k3);
    assert.equal(row.pushEncryptionKeyVersion, 3);
    assert.equal(row.pushEncryptionRotationId, secondRotation);
    assert.equal(row.pushEncryptionPreviousKeyExpiresAt, 1_000 + FCM_PUSH_KEY_ROTATION_OVERLAP_MS);

    const beforeStaleRetry = structuredClone(await store.listDevices());
    assert.deepEqual(
        await register(k4, { id: "60000000-0000-4000-8000-000000000006", previousKeyVersion: 1 }),
        ROTATION_CONFLICT,
        "a rotation naming an older version than the saved one is a stale retry"
    );
    assert.deepEqual(await store.listDevices(), beforeStaleRetry, "the refused rotation changes nothing");
});

test("a rotation that arrives after the push row was removed creates the row again", async () => {
    const { store, deviceId, register, acknowledgement } = v3PhoneRegistration();
    const k1 = Buffer.alloc(32, 0x41).toString("base64url");
    const k2 = Buffer.alloc(32, 0x42).toString("base64url");
    const k3 = Buffer.alloc(32, 0x43).toString("base64url");
    const firstRotation = "40000000-0000-4000-8000-000000000004";
    const secondRotation = "50000000-0000-4000-8000-000000000005";
    assert.deepEqual(await register(k1), acknowledgement(1));
    assert.deepEqual(
        await register(k2, { id: firstRotation, previousKeyVersion: 1 }),
        acknowledgement(2, firstRotation)
    );
    await store.removeDevice(deviceId);

    assert.deepEqual(
        await register(k3, { id: secondRotation, previousKeyVersion: 2 }),
        acknowledgement(3, secondRotation)
    );
    assert.deepEqual(await store.listDevices(), [
        {
            id: deviceId,
            name: "V3 phone",
            provider: "fcm",
            token: "v3-fcm-target",
            createdAt: 1_000,
            pushEncryptionKey: k3,
            pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3,
            pushEncryptionKeyVersion: 3,
            pushEncryptionRotationId: secondRotation,
            pushEncryptionPreviousKeyExpiresAt: 1_000 + FCM_PUSH_KEY_ROTATION_OVERLAP_MS
        }
    ]);
    assert.deepEqual(
        await register(k3, { id: secondRotation, previousKeyVersion: 2 }),
        acknowledgement(3, secondRotation),
        "a retry after a lost answer gets the same answer"
    );
});

test("list-devices returns safe summaries without push targets or key material", async () => {
    const { store, registry } = setup();
    await store.upsertDevice({
        id: "device-1",
        name: "Browser",
        provider: "webpush",
        createdAt: 100,
        lastActiveAt: 200,
        subscription: {
            endpoint: "https://push.example.test/subscription-secret",
            keys: { p256dh: "public-key-material", auth: "auth-secret" }
        }
    });
    const app = fastifyApp(registry);

    const response = await app.inject({
        method: "GET",
        url: "/api/v1/devices",
        headers: { authorization: `Bearer ${PASSWORD}` }
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().data, {
        devices: [{ id: "device-1", name: "Browser", provider: "webpush", createdAt: 100, lastActiveAt: 200 }]
    });
    const serialized = response.body;
    for (const secret of ["subscription-secret", "public-key-material", "auth-secret", "endpoint", "keys"]) {
        assert.ok(!serialized.includes(secret), `response must not contain ${secret}`);
    }
    await app.close();
});

test("purge-devices requires local trust and reports the confirmed mutation", async () => {
    const { store, registry } = setup();
    await store.upsertDevice({ id: "device-1", name: "Phone", provider: "fcm", createdAt: 100, token: "secret-token" });
    const app = fastifyApp(registry);

    const denied = await app.inject({
        method: "POST",
        url: "/api/v1/admin/devices/purge",
        headers: { authorization: `Bearer ${PASSWORD}` },
        payload: {}
    });
    assert.equal(denied.statusCode, 403);
    assert.equal((await store.listDevices()).length, 1);

    const cleared = await app.inject({
        method: "POST",
        url: "/api/v1/admin/devices/purge",
        headers: { "x-bbd-local-auth": LOCAL_TOKEN },
        payload: {}
    });
    assert.equal(cleared.statusCode, 200);
    assert.deepEqual(cleared.json().data, { removed: 1 });
    assert.equal((await store.listDevices()).length, 0);
    await app.close();
});

test("REST and the shared core produce a byte-identical envelope", async () => {
    const { ops, registry } = setup();
    const app = fastifyApp(registry);
    const direct = await executeOperation(
        ops.find(o => o.name === "ping")!,
        { input: {} },
        { logger: silent },
        { password: PASSWORD }
    );
    const viaRest = (await app.inject({ method: "GET", url: "/api/v1/ping" })).json();
    assert.deepEqual(viaRest, direct);
    await app.close();
});

test("REST rate-limit keys on X-Forwarded-For behind a loopback proxy — one attacker can't lock out everyone (audit S3)", async () => {
    const authedOp = defineOperation({
        name: "s3-probe",
        method: "GET",
        path: "/s3-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => ({ ok: true })
    });
    const registry = new OperationRegistry().registerAll([authedOp]);
    const app = Fastify();
    const limiter = new RateLimiter(2, 60_000); // lock a key after 2 failures
    mountFastify(app, registry, {
        logger: silent,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN, rateLimiter: limiter }
    });

    // An attacker reaching us THROUGH the loopback proxy (so app.inject's default 127.0.0.1 peer,
    // with their real IP in X-Forwarded-For) trips the lockout for their OWN client IP.
    for (let i = 0; i < 2; i++) {
        await app.inject({
            method: "GET",
            url: "/s3-probe",
            headers: { authorization: "Bearer wrong", "x-forwarded-for": "203.0.113.1" }
        });
    }
    const attacker = await app.inject({
        method: "GET",
        url: "/s3-probe",
        headers: { authorization: `Bearer ${PASSWORD}`, "x-forwarded-for": "203.0.113.1" }
    });
    assert.equal(attacker.statusCode, 403, "the attacking client IP is locked out");
    assert.equal(attacker.headers.connection, "close");

    // A DIFFERENT client (same loopback peer, different X-Forwarded-For) is NOT collateral damage —
    // before the S3 fix both collapsed to the 127.0.0.1 key and this would have been 403.
    const other = await app.inject({
        method: "GET",
        url: "/s3-probe",
        headers: { authorization: `Bearer ${PASSWORD}`, "x-forwarded-for": "203.0.113.2" }
    });
    assert.equal(other.statusCode, 200, "a different client is unaffected by the attacker's lockout");
    await app.close();
});

test("REST requests without a credential cannot consume or reveal the password lockout budget", async () => {
    const operation = defineOperation({
        name: "credentialless-rate-probe",
        method: "GET",
        path: "/credentialless-rate-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => ({ ok: true })
    });
    const app = Fastify();
    const limiter = new RateLimiter(1, 60_000);
    mountFastify(app, new OperationRegistry().register(operation), {
        logger: silent,
        auth: { password: PASSWORD, rateLimiter: limiter }
    });
    const sourceHeaders = { "x-forwarded-for": "203.0.113.40" };

    for (let i = 0; i < 3; i++) {
        const anonymous = await app.inject({
            method: "GET",
            url: operation.path,
            headers: sourceHeaders
        });
        assert.equal(anonymous.statusCode, 401);
    }
    const succeedsAfterAnonymousTraffic = await app.inject({
        method: "GET",
        url: operation.path,
        headers: { ...sourceHeaders, authorization: `Bearer ${PASSWORD}` }
    });
    assert.equal(succeedsAfterAnonymousTraffic.statusCode, 200);

    const explicitFailure = await app.inject({
        method: "GET",
        url: operation.path,
        headers: { ...sourceHeaders, authorization: "Bearer wrong" }
    });
    assert.equal(explicitFailure.statusCode, 401, "an explicitly presented wrong password consumes the budget");
    const anonymousWhileLocked = await app.inject({
        method: "GET",
        url: operation.path,
        headers: sourceHeaders
    });
    assert.equal(anonymousWhileLocked.statusCode, 401, "missing credentials do not reveal existing lockout state");
    const locked = await app.inject({
        method: "GET",
        url: operation.path,
        headers: { ...sourceHeaders, authorization: `Bearer ${PASSWORD}` }
    });
    assert.equal(locked.statusCode, 403, "a presented credential still respects the existing lockout");
    await app.close();
});

function fakeSocketIo(handshake: Record<string, unknown>) {
    const handlers: Record<string, (data: unknown, ack?: (r: unknown) => void) => void> = {};
    const emitted: Array<{ event: string; data: unknown }> = [];
    const joinedRooms = new Set<string>();
    let disconnected = false;
    const fakeSocket = {
        id: "sock-1",
        data: {} as Record<string, unknown>,
        conn: { readyState: "open" },
        handshake: { address: "127.0.0.1", query: {}, headers: {}, auth: {}, ...handshake },
        on: (event: string, fn: (data: unknown, ack?: (r: unknown) => void) => void) => {
            handlers[event] = fn;
        },
        join: (room: string) => {
            joinedRooms.add(room);
        },
        emit: (event: string, data: unknown) => emitted.push({ event, data }),
        disconnect: () => {
            disconnected = true;
        }
    };
    let middleware: (socket: unknown, next: (error?: Error & { data?: unknown }) => void) => void;
    const fakeIo = {
        use: (handler: typeof middleware) => { middleware = handler; },
        on: (event: string, fn: (socket: unknown) => void) => {
            if (event === "connection") middleware(fakeSocket, error => {
                if (error) emitted.push({ event: "connect_error", data: error.data });
                else fn(fakeSocket);
            });
        }
    };
    return {
        fakeIo,
        handlers,
        joinedRooms,
        get disconnected() {
            return disconnected;
        },
        emitted
    };
}

/** The handshake decision is awaited inside the middleware; let it settle before asserting. */
async function settle(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
}

test("Socket.IO adapter routes through the same core and acks the envelope", async () => {
    const { registry } = setup();
    const t = fakeSocketIo({ auth: { password: PASSWORD } });
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD } });
    await settle();
    assert.deepEqual([...t.joinedRooms], [AUTHED_ROOM], "a password socket joins only the normal broadcast room");

    const acked = await new Promise<{ status: number; data?: unknown }>(resolve => {
        t.handlers["ping"]!({}, r => resolve(r as { status: number; data?: unknown }));
    });
    assert.equal(acked.status, 200);
    assert.deepEqual(acked.data, { pong: true });
});

test("Socket.IO never reads event payload credential accessors during authentication", async () => {
    const privateCanary = "SOCKET_PAYLOAD_GETTER_PRIVATE_CANARY_367a";
    let handled = 0;
    let credentialReads = 0;
    const operation = defineOperation({
        name: "socket-boundary-probe",
        method: "POST",
        path: "/socket-boundary-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => {
            handled += 1;
            return { ok: true };
        }
    });
    const calls: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        calls.push(message);
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    const t = fakeSocketIo({ auth: { password: PASSWORD } });
    mountSocket(t.fakeIo as never, new OperationRegistry().register(operation), {
        logger,
        auth: { password: PASSWORD, localToken: LOCAL_TOKEN }
    });
    await settle();
    const payload = {};
    Object.defineProperty(payload, "password", {
        get: () => {
            credentialReads += 1;
            throw new Error(privateCanary);
        }
    });

    const acked = await new Promise<Record<string, unknown>>(resolve => {
        t.handlers[operation.name]!(payload, response => resolve(response as Record<string, unknown>));
    });
    assert.equal(acked.status, 200);
    assert.deepEqual(acked.data, { ok: true });
    assert.equal(handled, 1);
    assert.equal(credentialReads, 0);
    assert.deepEqual(calls, []);
    assert.equal(`${JSON.stringify(acked)}\n${calls.join("\n")}`.includes(privateCanary), false);
});

test("Socket.IO connection without a credential is disconnected and never joins the room (audit S6)", async () => {
    const { registry } = setup();
    const t = fakeSocketIo({ query: {} });
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD } });
    await settle();
    assert.equal(t.disconnected, false);
    assert.equal(t.joinedRooms.size, 0, "rejected socket never joins a broadcast room");
    assert.equal(t.handlers["ping"], undefined, "no op handlers registered for a rejected socket");
});

test("Socket.IO handshakes without credentials cannot consume or reveal the password lockout budget", async () => {
    const { registry } = setup();
    const limiter = new RateLimiter(1, 60_000);
    const deps = { logger: silent, auth: { password: PASSWORD, rateLimiter: limiter } };

    for (let i = 0; i < 3; i++) {
        const anonymous = fakeSocketIo({});
        mountSocket(anonymous.fakeIo as never, registry, deps);
        await settle();
        assert.equal(anonymous.disconnected, false);
        assert.deepEqual(anonymous.emitted, [{ event: "connect_error", data: { message: "authentication required", code: "AUTH_REQUIRED" } }]);
    }

    const succeedsAfterAnonymousTraffic = fakeSocketIo({ auth: { password: PASSWORD } });
    mountSocket(succeedsAfterAnonymousTraffic.fakeIo as never, registry, deps);
    await settle();
    assert.equal(succeedsAfterAnonymousTraffic.disconnected, false);
    assert.deepEqual([...succeedsAfterAnonymousTraffic.joinedRooms], [AUTHED_ROOM]);

    const explicitFailure = fakeSocketIo({ auth: { password: "wrong" } });
    mountSocket(explicitFailure.fakeIo as never, registry, deps);
    await settle();
    assert.equal(explicitFailure.disconnected, false);
    assert.deepEqual(explicitFailure.emitted, [
        { event: "connect_error", data: { message: "authentication required", code: "AUTH_REQUIRED" } }
    ]);

    const anonymousWhileLocked = fakeSocketIo({});
    mountSocket(anonymousWhileLocked.fakeIo as never, registry, deps);
    await settle();
    assert.deepEqual(
        anonymousWhileLocked.emitted,
        [{ event: "connect_error", data: { message: "authentication required", code: "AUTH_REQUIRED" } }],
        "missing credentials do not reveal existing lockout state"
    );

    const locked = fakeSocketIo({ auth: { password: PASSWORD } });
    mountSocket(locked.fakeIo as never, registry, deps);
    await settle();
    assert.equal(locked.disconnected, false);
    assert.deepEqual(locked.emitted, [{ event: "connect_error", data: { message: "too many failed attempts", code: "AUTH_RATE_LIMITED", retryAfterMs: 60_000 } }]);
    assert.equal(locked.joinedRooms.size, 0);
});

test("Socket.IO rejects the local-admin token as a credential (audit S1)", async () => {
    const { registry } = setup();
    const t = fakeSocketIo({ auth: { localAuth: LOCAL_TOKEN } });
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    await settle();
    assert.equal(t.disconnected, false);
    assert.deepEqual([...t.joinedRooms], [], "the REST-only admin capability never authenticates a socket");
});

// An adminOnly op + a plain auth op, mounted on their own registry to probe the socket trust gate.
const adminOnlyOp = defineOperation({
    name: "admin-thing",
    method: "POST",
    path: "/admin-thing",
    auth: true,
    adminOnly: true,
    input: z.object({}).passthrough(),
    outputSchema: z.object({ didAdmin: z.boolean() }).strict(),
    handler: () => ({ didAdmin: true })
});
const plainAuthOp = defineOperation({
    name: "user-thing",
    method: "POST",
    path: "/user-thing",
    auth: true,
    input: z.object({}).passthrough(),
    outputSchema: z.object({ didUser: z.boolean() }).strict(),
    handler: () => ({ didUser: true })
});
function callSocket(handlers: Record<string, (d: unknown, ack?: (r: unknown) => void) => void>, event: string) {
    return new Promise<{ status: number; data?: unknown }>(resolve => {
        handlers[event]!({}, r => resolve(r as { status: number; data?: unknown }));
    });
}

test("Socket.IO: a password-only client is REFUSED adminOnly ops (regression: socket forwarded trusted=true, audit F15)", async () => {
    const registry = new OperationRegistry().registerAll([adminOnlyOp, plainAuthOp]);
    // Password in the handshake, but NO local token => the connection is authenticated, NOT trusted.
    const t = fakeSocketIo({ auth: { password: PASSWORD } });
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    await settle();
    assert.deepEqual(
        [...t.joinedRooms],
        [AUTHED_ROOM],
        "a correct shared password authenticates the connection without granting diagnostic access"
    );

    // The bug: this returned 200 (full admin) because the adapter hardcoded trusted:true.
    const admin = await callSocket(t.handlers, "admin-thing");
    assert.equal(admin.status, 403, "adminOnly op over a password-only socket must be 403, exactly like REST");

    // A legitimate (non-admin) authenticated op must still work over the same socket.
    const user = await callSocket(t.handlers, "user-thing");
    assert.equal(user.status, 200, "a password-only client can still call normal auth ops");
    assert.deepEqual(user.data, { didUser: true });
});

test("Socket.IO: the local admin token cannot open adminOnly ops", async () => {
    const registry = new OperationRegistry().registerAll([adminOnlyOp, plainAuthOp]);
    const t = fakeSocketIo({ auth: { localAuth: LOCAL_TOKEN } });
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    await settle();
    assert.equal(t.disconnected, false);
    assert.equal(t.handlers["admin-thing"], undefined);
});

// audit 2026-07-30 #2. The deployed edge proxy blocks `/api/v1/admin/*` with a static 404, but
// forwards `/socket.io/*` — and the adapter used to mount EVERY operation as a socket event, so
// the admin surface stayed fully reachable through the side door. The socket surface must never
// be wider than the REST surface, or the edge filter is cosmetic.
test("Socket.IO: ops under /api/v1/admin/ are not mounted as socket events at all", async () => {
    const realAdminOp = defineOperation({
        name: "admin-update-config",
        method: "POST",
        path: "/api/v1/admin/config",
        auth: true,
        adminOnly: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ wrote: z.boolean() }).strict(),
        handler: () => ({ wrote: true })
    });
    const registry = new OperationRegistry().registerAll([realAdminOp, plainAuthOp]);
    // Even an authenticated password socket gets no admin event — admin is REST-only.
    const t = fakeSocketIo({ auth: { password: PASSWORD } });
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    await settle();
    assert.ok(t.joinedRooms.has(AUTHED_ROOM));
    assert.equal(
        t.handlers["admin-update-config"],
        undefined,
        "an /api/v1/admin/ op must have NO socket handler — the edge can only filter REST paths"
    );
    // Non-admin ops are untouched, so the socket transport still works normally.
    const user = await callSocket(t.handlers, "user-thing");
    assert.equal(user.status, 200);
});

test("server-info returns version aliases and feature/proxy flags", async () => {
    const { registry } = setup();
    const app = fastifyApp(registry);
    const res = await app.inject({
        method: "GET",
        url: "/api/v1/server/info",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(res.statusCode, 200);
    const data = res.json().data;
    assert.equal(data.version, "9.9.9");
    assert.equal(data.server_version, "9.9.9", "app reads server_version");
    assert.equal(data.private_api, false);
    assert.equal(data.proxy_service, null, "tunnelProvider 'none' maps to null");
    assert.equal(data.supports_header_auth, true);
    assert.equal(data.supports_socket_auth, true);
    assert.equal(data.supports_download_grants, true);
    assert.equal(data.supports_repair_snapshot, true);
    assert.equal(data.legacy_query_auth, false, "the retired compatibility transport remains unavailable");
    assert.equal(data.legacy_query_auth_deprecated, true);
    assert.equal(data.legacy_query_auth_removal_date, "2026-09-13");
    assert.equal(data.supports_message_deleted, false, "capability defaults off when the reader isn't enabled (P6)");
    assert.equal(data.supports_message_search, false, "capability defaults off without a live searchable reader");
    assert.equal(data.supports_icloud_account, false, "icloud/account capability off when Private API is disabled");
    await app.close();
});

test("server-info advertises supports_message_deleted when the reader is enabled (P6)", async () => {
    const store = new InMemoryConfigStore();
    const ops = buildTestCoreOperations({
        configStore: store,
        version: "9.9.9",
        now: () => 1000,
        supportsMessageDeleted: true
    });
    const app = fastifyApp(new OperationRegistry().registerAll(ops));
    const res = await app.inject({
        method: "GET",
        url: "/api/v1/server/info",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(res.json().data.supports_message_deleted, true);
    await app.close();
});

test("server-info advertises video previews only when this run has the checked program", async () => {
    const store = new InMemoryConfigStore();
    for (const [supportsVideoPoster, expected] of [
        [true, true],
        [false, false],
        [undefined, false]
    ] as const) {
        const ops = buildTestCoreOperations({ configStore: store, version: "9.9.9", supportsVideoPoster });
        const app = fastifyApp(new OperationRegistry().registerAll(ops));
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/server/info",
            headers: { authorization: `Bearer ${PASSWORD}` }
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().data.supports_video_poster, expected, String(supportsVideoPoster));
        await app.close();
    }
});

test("server-info advertises message search only when the live reader supports it", async () => {
    const store = new InMemoryConfigStore();
    const operation = (supported: boolean) =>
        buildTestCoreOperations({
            configStore: store,
            version: "9.9.9",
            supportsMessageSearch: supported
        });

    for (const [supported, expected] of [
        [true, true],
        [false, false]
    ] as const) {
        const app = fastifyApp(new OperationRegistry().registerAll(operation(supported)));
        const response = await app.inject({
            method: "GET",
            url: "/api/v1/server/info",
            headers: { authorization: `Bearer ${PASSWORD}` }
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().data.supports_message_search, expected);
        await app.close();
    }
});

test("server-info surfaces an active proxy while the retired private API stays unavailable", async () => {
    const store = new InMemoryConfigStore({ enablePrivateApi: true, tunnelProvider: "zrok" });
    const ops = buildTestCoreOperations({
        configStore: store,
        version: "9.9.9",
        now: () => 1000
    });
    const registry = new OperationRegistry().registerAll(ops);
    const app = fastifyApp(registry);
    const res = await app.inject({
        method: "GET",
        url: "/api/v1/server/info",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(res.statusCode, 200);
    const data = res.json().data;
    assert.equal(data.private_api, false);
    assert.equal(data.proxy_service, "zrok");
    assert.equal(data.supports_icloud_account, false, "retired helper capabilities remain unavailable");
    await app.close();
});

test("server-info does not advertise a stored Private API opt-in without a trusted helper", async () => {
    const store = new InMemoryConfigStore({ enablePrivateApi: true });
    const ops = buildTestCoreOperations({ configStore: store, version: "9.9.9", now: () => 1000 });
    const app = fastifyApp(new OperationRegistry().registerAll(ops));
    const res = await app.inject({
        method: "GET",
        url: "/api/v1/server/info",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data.private_api, false);
    assert.equal(res.json().data.supports_icloud_account, false);
    await app.close();
});

test("generatePartialOpenApi keeps legacy registry inspection explicitly marked as incomplete", () => {
    const { registry } = setup();
    const doc = generatePartialOpenApi(registry, { title: "Gator", version: "2.0" }) as Record<string, any>;
    assert.equal(doc.openapi, "3.0.3");
    assert.equal(doc["x-gator-partial-contract"], true);
    assert.ok(doc.paths["/api/v1/ping"].get);
    assert.ok(doc.paths["/api/v1/devices"].post.requestBody, "POST has a request body schema");
    assert.ok(doc.paths["/api/v1/devices/{id}"].delete, "':id' converted to '{id}'");
    assert.deepEqual(doc.paths["/api/v1/config"].get.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(doc.paths["/api/v1/ping"].get.security, []);
});
