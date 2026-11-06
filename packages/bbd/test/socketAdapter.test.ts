import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "socket.io";
import { z } from "zod";
import { RateLimiter } from "../src/api/auth";
import { defineOperation } from "../src/api/Operation";
import { OperationRegistry } from "../src/api/registry";
import { AUTHED_ROOM, mountSocket } from "../src/api/socketAdapter";
import type { Logger } from "../src/core/logger";

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

class CapturingLogger implements Logger {
    readonly calls: { level: string; message: string; args: unknown[] }[] = [];

    #record(level: string, message: string, args: unknown[]): void {
        this.calls.push({ level, message, args });
    }

    trace(message: string, ...args: unknown[]): void {
        this.#record("trace", message, args);
    }
    debug(message: string, ...args: unknown[]): void {
        this.#record("debug", message, args);
    }
    info(message: string, ...args: unknown[]): void {
        this.#record("info", message, args);
    }
    warn(message: string, ...args: unknown[]): void {
        this.#record("warn", message, args);
    }
    error(message: string, ...args: unknown[]): void {
        this.#record("error", message, args);
    }
    fatal(message: string, ...args: unknown[]): void {
        this.#record("fatal", message, args);
    }
    child(_bindings: Record<string, unknown>): Logger {
        return this;
    }
}

type SocketHandler = (data: unknown, ack?: (response: unknown) => void) => unknown;

function fakeSocketIo(options: {
    id: string;
    address?: string;
    auth?: unknown;
    query?: Record<string, unknown>;
    headers?: Record<string, string | string[] | undefined>;
}) {
    const handlers: Record<string, SocketHandler> = {};
    const emitted: Array<{ event: string; data: unknown }> = [];
    const joinedRooms: string[] = [];
    const disconnectCalls: unknown[] = [];
    const socket = {
        id: options.id,
        data: {} as Record<string, unknown>,
        conn: { readyState: "open" },
        handshake: {
            address: options.address ?? "127.0.0.1",
            auth: options.auth ?? {},
            query: options.query ?? {},
            headers: options.headers ?? {}
        },
        on: (event: string, handler: SocketHandler) => {
            handlers[event] = handler;
        },
        emit: (event: string, data: unknown) => {
            emitted.push({ event, data });
        },
        join: (room: string) => {
            joinedRooms.push(room);
        },
        disconnect: (force?: boolean) => {
            disconnectCalls.push(force);
        }
    };
    let middleware: (socket: unknown, next: (error?: Error & { data?: unknown }) => void) => void;
    const io = {
        use: (handler: typeof middleware) => {
            middleware = handler;
        },
        on: (event: string, handler: (connected: unknown) => void) => {
            if (event === "connection")
                middleware(socket, error => {
                    if (error) emitted.push({ event: "connect_error", data: error.data });
                    else handler(socket);
                });
        }
    };
    return { io: io as unknown as Server, socket, handlers, emitted, joinedRooms, disconnectCalls };
}

const authProbe = defineOperation({
    name: "socket-auth-probe",
    method: "POST",
    path: "/socket-auth-probe",
    auth: true,
    input: z.object({}).passthrough(),
    outputSchema: z.object({ ok: z.boolean() }).strict(),
    handler: () => ({ ok: true })
});

function mountedSocketConnections(
    logger: Logger,
    auth: { password: string; localToken?: string; rateLimiter?: RateLimiter },
    registry: OperationRegistry = new OperationRegistry().register(authProbe)
): (options: Parameters<typeof fakeSocketIo>[0]) => Promise<ReturnType<typeof fakeSocketIo>> {
    let connect: ((socket: unknown) => void) | undefined;
    let middleware: (socket: unknown, next: (error?: Error & { data?: unknown }) => void) => void;
    const io = {
        use: (handler: typeof middleware) => {
            middleware = handler;
        },
        on: (event: string, handler: (socket: unknown) => void) => {
            if (event === "connection") connect = handler;
        }
    } as unknown as Server;
    mountSocket(io, registry, { logger, auth });
    return async options => {
        assert.ok(connect, "Socket.IO connection handler must be mounted");
        const peer = fakeSocketIo(options);
        middleware(peer.socket, error => {
            if (error) peer.emitted.push({ event: "connect_error", data: error.data });
            else connect!(peer.socket);
        });
        await settle();
        return peer;
    };
}

/** The handshake decision is awaited inside the middleware; let it settle before asserting. */
async function settle(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
}

async function callSocket(
    peer: ReturnType<typeof fakeSocketIo>,
    event: string,
    data: unknown = {}
): Promise<{ status: number; data?: unknown; error?: { type?: string } }> {
    return await new Promise(resolve => {
        assert.ok(peer.handlers[event], `missing socket handler: ${event}`);
        void peer.handlers[event]!(data, response =>
            resolve(response as { status: number; data?: unknown; error?: { type?: string } })
        );
    });
}

function assertReviewedLogs(logger: CapturingLogger, privateCanaries: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the hostile path must reach a retained diagnostic");
    for (const call of logger.calls) {
        assert.equal(call.args.length, 0, `${call.level} must receive exactly one reviewed string`);
    }
    const text = logger.calls.map(call => call.message).join("\n");
    for (const canary of privateCanaries) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
    return text;
}

test("auth.password is the normal socket credential and emits no deprecation warning", async () => {
    const logger = new CapturingLogger();
    const password = "SOCKET_SUPPORTED_AUTH_PASSWORD_CANARY_30b1";
    const peer = fakeSocketIo({ id: "supported-auth", auth: { password } });

    mountSocket(peer.io, new OperationRegistry().register(authProbe), { logger, auth: { password } });
    await settle();

    assert.deepEqual(peer.joinedRooms, [AUTHED_ROOM]);
    assert.deepEqual(peer.disconnectCalls, []);
    assert.deepEqual(await callSocket(peer, authProbe.name), { status: 200, message: "Success", data: { ok: true } });
    assert.deepEqual(logger.calls, [], "the supported auth.password transport is not deprecated");
});

test("deprecated socket query and shared-password auth aliases are permanently rejected with safe warnings", async () => {
    const logger = new CapturingLogger();
    const password = "SOCKET_DEPRECATED_SOURCE_PASSWORD_CANARY_5f4a";
    const connect = mountedSocketConnections(logger, {
        password,
        rateLimiter: new RateLimiter(1, 60_000, () => 1_000)
    });
    const sources = [
        { expected: "auth_token", auth: { token: password } },
        { expected: "auth_guid", auth: { guid: password } },
        { expected: "query_password", query: { password } },
        { expected: "query_token", query: { token: password } },
        { expected: "query_guid", query: { guid: password } }
    ] as const;
    const privateIds: string[] = [];

    for (const source of sources) {
        for (let repetition = 0; repetition < 3; repetition += 1) {
            const id = `SOCKET_DEPRECATED_ID_CANARY_${source.expected}_${repetition}`;
            privateIds.push(id);
            const peer = await connect({
                id,
                auth: "auth" in source ? source.auth : undefined,
                query: "query" in source ? source.query : undefined
            });
            assert.deepEqual(peer.joinedRooms, [], source.expected);
            assert.deepEqual(peer.disconnectCalls, [], source.expected);
        }
    }

    const warnings = logger.calls.filter(call => call.level === "warn").map(call => call.message);
    assert.deepEqual(
        warnings,
        sources.map(source => `socket authentication used deprecated credential transport; source=${source.expected}`),
        "each closed source class warns once even when many connections repeat it"
    );
    assert.equal(
        logger.calls.every(call => call.args.length === 0),
        true
    );
    const retained = logger.calls.map(call => call.message).join("\n");
    for (const canary of [password, ...privateIds]) {
        assert.equal(retained.includes(canary), false, `deprecation telemetry leaked ${canary}`);
    }

    const supported = await connect({ id: "supported-after-retired-attempts", auth: { password } });
    assert.deepEqual(supported.joinedRooms, [AUTHED_ROOM], "retired aliases cannot spend the password budget");
    assert.deepEqual(supported.disconnectCalls, []);
});

test("auth.password keeps precedence while retired Socket.IO query aliases are observed and ignored", async () => {
    const password = "SOCKET_QUERY_DISABLED_PASSWORD_CANARY_c653";
    const logger = new CapturingLogger();
    const connect = mountedSocketConnections(logger, { password });
    const privateIds: string[] = [];

    for (const key of ["password", "token", "guid"] as const) {
        const id = `SOCKET_QUERY_IGNORED_ID_CANARY_${key}`;
        privateIds.push(id);
        const peer = await connect({ id, auth: { password }, query: { [key]: `retired-${password}` } });
        assert.deepEqual(peer.joinedRooms, [AUTHED_ROOM], key);
        assert.deepEqual(peer.disconnectCalls, [], key);
    }

    assert.deepEqual(
        logger.calls.filter(call => call.level === "warn").map(call => call.message),
        ["query_password", "query_token", "query_guid"].map(
            source => `socket authentication used deprecated credential transport; source=${source}`
        ),
        "each ignored URL alias remains visible through one fixed redacted warning"
    );
    assertReviewedLogs(logger, [password, ...privateIds]);
});

test("an invalid auth-object credential cannot downgrade to a correct query credential", async () => {
    const logger = new CapturingLogger();
    const password = "SOCKET_NO_DOWNGRADE_PASSWORD_CANARY_75c9";
    const connect = mountedSocketConnections(logger, { password });

    const malformed = await connect({
        id: "invalid-auth-object",
        auth: { password: 42 },
        query: { password }
    });
    const wrong = await connect({
        id: "wrong-auth-object",
        auth: { password: "wrong-password" },
        query: { password }
    });

    for (const peer of [malformed, wrong]) {
        assert.deepEqual(peer.joinedRooms, []);
        assert.deepEqual(peer.disconnectCalls, []);
    }
    assert.equal(
        logger.calls.filter(call => call.level === "warn" && call.message.includes("source=query_password")).length,
        1,
        "the ignored lower-priority URL alias is observed once without becoming credential authority"
    );
});

test("an authenticated socket reuses its handshake decision and ignores event payload credentials", async () => {
    const logger = new CapturingLogger();
    const oldPassword = "SOCKET_CAPTURED_OLD_PASSWORD_CANARY_8cc5";
    const newPassword = "SOCKET_PAYLOAD_NEW_PASSWORD_CANARY_eb1d";
    let configuredPassword = oldPassword;
    let handled = 0;
    const operation = defineOperation({
        name: "socket-captured-auth-probe",
        method: "POST",
        path: "/socket-captured-auth-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.object({ ok: z.boolean() }).strict(),
        handler: () => {
            handled += 1;
            return { ok: true };
        }
    });
    const auth = {
        get password(): string {
            return configuredPassword;
        }
    };
    const peer = fakeSocketIo({ id: "captured-credential", auth: { password: oldPassword } });
    mountSocket(peer.io, new OperationRegistry().register(operation), { logger, auth });
    await settle();
    assert.deepEqual(peer.joinedRooms, [AUTHED_ROOM]);

    configuredPassword = newPassword;
    const afterRotation = await callSocket(peer, operation.name, {
        password: newPassword,
        token: newPassword,
        guid: newPassword
    });
    assert.equal(afterRotation.status, 200, "operation auth is not rerun with event payload data");
    assert.equal(handled, 1);

    configuredPassword = oldPassword;
    const accepted = await callSocket(peer, operation.name, {
        password: "deliberately-wrong-payload-password"
    });
    assert.equal(accepted.status, 200, "payload credential fields cannot override a valid captured handshake");
    assert.equal(handled, 2);
});

test("local admin capability is rejected by every Socket.IO transport", async () => {
    const logger = new CapturingLogger();
    const password = "SOCKET_LOCAL_AUTH_PASSWORD_CANARY_899a";
    const localToken = "SOCKET_LOCAL_AUTH_TOKEN_CANARY_6243";
    const connect = mountedSocketConnections(logger, { password, localToken });

    const authOnly = await connect({ id: "local-auth-object", auth: { localAuth: localToken } });

    const queryOnly = await connect({ id: "local-auth-query", query: { localAuth: localToken } });
    const headerOnly = await connect({
        id: "local-auth-header",
        headers: { "x-bbd-local-auth": localToken }
    });
    for (const peer of [authOnly, queryOnly, headerOnly]) {
        assert.deepEqual(peer.joinedRooms, []);
        assert.deepEqual(peer.disconnectCalls, []);
    }

    const passwordWithQueryToken = await connect({
        id: "local-auth-query-with-password",
        auth: { password },
        query: { localAuth: localToken }
    });
    assert.deepEqual(
        passwordWithQueryToken.joinedRooms,
        [AUTHED_ROOM],
        "a query localAuth value never upgrades a password socket to local admin"
    );
});

test("socket authentication rejection retains only its closed result", async () => {
    const logger = new CapturingLogger();
    const configuredPassword = "SOCKET_CONFIGURED_PASSWORD_CANARY_4f9d";
    const presentedCredential = "SOCKET_PRESENTED_CREDENTIAL_CANARY_d21b";
    const rateKey = "socket-rate-key-canary-794e.internal/private?token=rate-secret";
    const privateHeaderPath = "/Users/private/SOCKET_HEADER_PATH_CANARY_19c0/session";
    const limiter = new RateLimiter(1, 60_000, () => 1_000);
    const auth = { password: configuredPassword, rateLimiter: limiter };

    const unauthorized = fakeSocketIo({
        id: "SOCKET_ID_UNAUTHORIZED_CANARY_a8d3",
        auth: { password: presentedCredential },
        headers: { "x-forwarded-for": rateKey, "x-private-path": privateHeaderPath }
    });
    mountSocket(unauthorized.io, new OperationRegistry(), { logger, auth });
    await settle();

    const locked = fakeSocketIo({
        id: "SOCKET_ID_LOCKED_CANARY_70ab",
        auth: { password: presentedCredential },
        headers: { "x-forwarded-for": rateKey, "x-private-path": privateHeaderPath }
    });
    mountSocket(locked.io, new OperationRegistry(), { logger, auth });
    await settle();

    assert.deepEqual(unauthorized.emitted, [
        { event: "connect_error", data: { message: "authentication required", code: "AUTH_REQUIRED" } }
    ]);
    assert.deepEqual(locked.emitted, [
        {
            event: "connect_error",
            data: { message: "too many failed attempts", code: "AUTH_RATE_LIMITED", retryAfterMs: 60_000 }
        }
    ]);
    assert.deepEqual(unauthorized.disconnectCalls, []);
    assert.deepEqual(locked.disconnectCalls, []);
    assert.deepEqual(unauthorized.joinedRooms, []);
    assert.deepEqual(locked.joinedRooms, []);
    assert.deepEqual(Object.keys(unauthorized.handlers), []);
    assert.deepEqual(Object.keys(locked.handlers), []);
    assert.deepEqual(
        logger.calls.map(call => ({ level: call.level, message: call.message, argumentCount: call.args.length })),
        [
            {
                level: "debug",
                message: "socket authentication rejected; result=unauthorized",
                argumentCount: 0
            },
            {
                level: "debug",
                message: "socket authentication rejected; result=locked",
                argumentCount: 0
            }
        ]
    );
    assertReviewedLogs(logger, [
        configuredPassword,
        presentedCredential,
        rateKey,
        privateHeaderPath,
        "SOCKET_ID_UNAUTHORIZED_CANARY_a8d3",
        "SOCKET_ID_LOCKED_CANARY_70ab"
    ]);
});

test("socket credential authority failures return a generic correlated error and disconnect", async () => {
    const logger = new CapturingLogger();
    const token = `bbd_device_v1_${"A".repeat(43)}`;
    const privatePath = "/Users/private/SOCKET_AUTH_STORE_PATH_CANARY_9ff2/config.db";
    const privateSql = "SELECT verifier FROM device_credentials WHERE token = 'SOCKET_AUTH_SQL_CANARY_76a1'";
    const privateErrorProse = "SOCKET_AUTH_STORE_ERROR_CANARY_e120";
    const authorityError = Object.assign(new Error(privateErrorProse), {
        code: "EIO",
        errno: -5,
        path: privatePath,
        sql: privateSql
    });
    const transport = fakeSocketIo({
        id: "SOCKET_AUTH_STORE_ID_CANARY_4b8a",
        auth: { token }
    });

    assert.doesNotThrow(() =>
        mountSocket(transport.io, new OperationRegistry().register(authProbe), {
            logger,
            auth: {
                password: "SOCKET_AUTH_CONFIGURED_PASSWORD_CANARY_39b8",
                deviceCredentials: {
                    authenticate: () => {
                        throw authorityError;
                    },
                    authorize: () => ({ result: "unauthorized" })
                }
            }
        })
    );
    await settle();

    assert.deepEqual(transport.joinedRooms, []);
    assert.deepEqual(Object.keys(transport.handlers), []);
    assert.deepEqual(transport.disconnectCalls, []);
    assert.equal(transport.emitted.length, 1);
    assert.equal(transport.emitted[0]?.event, "connect_error");
    type FailureEnvelope = {
        status: number;
        message: string;
        error?: { type?: string; message?: string; retryable?: boolean; requestId?: string };
    };
    const envelope = transport.emitted[0]?.data as FailureEnvelope & { code: string };
    assert.equal(envelope.code, "AUTH_UNAVAILABLE");
    const requestId = envelope.error?.requestId;
    assert.equal(envelope.status, 500);
    assert.equal(envelope.message, "Server Error");
    assert.match(requestId ?? "", REQUEST_ID_RE);
    assert.deepEqual(envelope.error, {
        type: "internal_error",
        message: "an internal server error occurred",
        retryable: false,
        requestId
    });

    const privateCanaries = [
        token,
        privatePath,
        privateSql,
        "SOCKET_AUTH_SQL_CANARY_76a1",
        privateErrorProse,
        "SOCKET_AUTH_STORE_ID_CANARY_4b8a",
        "SOCKET_AUTH_CONFIGURED_PASSWORD_CANARY_39b8"
    ];
    const responseText = JSON.stringify(envelope);
    for (const canary of privateCanaries) {
        assert.equal(responseText.includes(canary), false, `socket response leaked ${canary}`);
    }
    assert.equal(
        assertReviewedLogs(logger, privateCanaries),
        `socket operation failed; requestId=${requestId}; code=EIO errno=-5`
    );
});

test("socket handler failures return a generic correlated error without retaining private input", async () => {
    const logger = new CapturingLogger();
    const password = "SOCKET_ACCEPTED_PASSWORD_CANARY_a5be";
    const socketId = "SOCKET_ACCEPTED_ID_CANARY_180f";
    // The forwarded source must be a syntactically valid IP. Malformed/private prose is
    // covered by clientIp.test.ts and deliberately falls back to the loopback peer.
    const rateKey = "203.0.113.247";
    const event = "SOCKET_EVENT_CANARY_64e1/private?token=event-secret";
    const privateUrl = "https://socket.invalid/private?token=SOCKET_ERROR_QUERY_TOKEN_CANARY_b01a";
    const privatePath = "/Users/private/SOCKET_ERROR_PATH_CANARY_04d8/messages.db";
    const privateCommand = "socket-handler --credential SOCKET_COMMAND_TOKEN_CANARY_014f";
    const privateSql = "SELECT text FROM message WHERE token = 'SOCKET_SQL_TOKEN_CANARY_9f91'";
    const privateErrorProse = "SOCKET_HANDLER_ERROR_PROSE_CANARY_0f65";
    const privateStack = `Error: ${privateErrorProse}\n    at ${privatePath}:4:2`;
    const handlerError = Object.assign(new Error(`${privateErrorProse} ${privateUrl}`), {
        code: "EIO",
        errno: -5,
        path: privatePath,
        command: privateCommand,
        sql: privateSql
    });
    handlerError.stack = privateStack;
    const payload = {
        text: "SOCKET_PAYLOAD_PRIVATE_PROSE_CANARY_1b36",
        token: "SOCKET_PAYLOAD_TOKEN_CANARY_3fc0",
        path: "/private/SOCKET_PAYLOAD_PATH_CANARY_65b7/attachment"
    };
    let receivedPayload: unknown;
    let receivedRateKey: string | undefined;
    const operation = defineOperation({
        name: "socket-failure-probe",
        socketEvent: event,
        method: "POST",
        path: "/socket-failure-probe",
        auth: true,
        input: z.object({}).passthrough(),
        outputSchema: z.never(),
        handler: (context, input) => {
            receivedPayload = input;
            receivedRateKey = context.rateLimitKey;
            throw handlerError;
        }
    });
    const transport = fakeSocketIo({
        id: socketId,
        auth: { password },
        headers: { "x-forwarded-for": rateKey }
    });
    mountSocket(transport.io, new OperationRegistry().register(operation), {
        logger,
        auth: { password }
    });
    await settle();

    assert.deepEqual(transport.joinedRooms, [AUTHED_ROOM]);
    assert.ok(transport.handlers[event], "the exact code-owned event remains mounted");
    type FailureAcknowledgement = {
        status: number;
        error?: { type?: string; message?: string; retryable?: boolean; requestId?: string };
    };
    const acknowledgement = await new Promise<FailureAcknowledgement>(resolve => {
        void transport.handlers[event]!(payload, response => resolve(response as FailureAcknowledgement));
    });

    assert.deepEqual(receivedPayload, payload, "the private payload still reaches the operation handler");
    assert.equal(receivedRateKey, rateKey, "the resolved source key still reaches the operation context");
    assert.equal(acknowledgement.status, 500);
    const requestId = acknowledgement.error?.requestId;
    assert.match(requestId ?? "", REQUEST_ID_RE);
    assert.deepEqual(acknowledgement.error, {
        type: "internal_error",
        message: "an internal server error occurred",
        retryable: false,
        requestId
    });
    const privateCanaries = [
        password,
        socketId,
        rateKey,
        event,
        privateUrl,
        "SOCKET_ERROR_QUERY_TOKEN_CANARY_b01a",
        privatePath,
        privateCommand,
        "SOCKET_COMMAND_TOKEN_CANARY_014f",
        privateSql,
        "SOCKET_SQL_TOKEN_CANARY_9f91",
        privateErrorProse,
        privateStack,
        payload.text,
        payload.token,
        payload.path
    ];
    const responseText = JSON.stringify(acknowledgement);
    for (const canary of privateCanaries) {
        assert.equal(responseText.includes(canary), false, `socket response leaked ${canary}`);
    }
    assert.equal(
        assertReviewedLogs(logger, privateCanaries),
        `operation "socket-failure-probe" failed; requestId=${requestId}; code=EIO errno=-5`
    );
});
