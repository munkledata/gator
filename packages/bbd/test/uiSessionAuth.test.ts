import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { Server } from "socket.io";
import { z } from "zod";
import { RateLimiter, UI_SESSION_HEADER } from "../src/api/auth";
import { mountFastify } from "../src/api/fastifyAdapter";
import { defineOperation } from "../src/api/Operation";
import { OperationRegistry } from "../src/api/registry";
import { AUTHED_ROOM, DASHBOARD_ROOM, mountSocket } from "../src/api/socketAdapter";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const logger = createConsoleLogger("ui-session-test", { level: "fatal" });
const PASSWORD = "ui-session-password";
const LOCAL_TOKEN = "ui-session-local-admin";
const UI_SESSION = "ui-session-renderer-capability";

const ordinaryOperation = defineOperation({
    name: "ui-session-ordinary",
    method: "POST",
    path: "/api/v1/ui-session/ordinary",
    auth: true,
    input: z.object({}).passthrough(),
    outputSchema: z.object({ trusted: z.boolean() }).strict(),
    handler: context => ({ trusted: context.trusted === true })
});

const adminOperation = defineOperation({
    name: "ui-session-admin",
    method: "POST",
    path: "/api/v1/ui-session/admin-control",
    auth: true,
    adminOnly: true,
    input: z.object({}).passthrough(),
    outputSchema: z.object({ changed: z.boolean() }).strict(),
    handler: () => ({ changed: true })
});

const unlistedOperation = defineOperation({
    name: "ui-session-unlisted",
    method: "POST",
    path: "/api/v1/ui-session/unlisted",
    auth: true,
    input: z.object({}).passthrough(),
    outputSchema: z.object({ ran: z.boolean() }).strict(),
    handler: () => ({ ran: true })
});

const registry = new OperationRegistry().registerAll([ordinaryOperation, adminOperation, unlistedOperation]);

/**
 * Stands in for the dashboard's list (src/api/uiSessionAllowlist.ts). It names the admin operation
 * too, to prove that being listed never gives the session local-admin trust.
 */
const uiSessionAllowlist = {
    operations: new Set([ordinaryOperation.name, adminOperation.name]),
    manualRoutes: new Set<string>()
};

function createHttpApp(options: { allowUiSession: boolean; allowLocalAdmin?: boolean; rateLimiter?: RateLimiter }) {
    const app = Fastify();
    mountFastify(app, registry, {
        logger,
        auth: {
            password: PASSWORD,
            localToken: LOCAL_TOKEN,
            uiSessionToken: UI_SESSION,
            uiSessionAllowlist,
            rateLimiter: options.rateLimiter
        },
        allowUiSession: options.allowUiSession,
        allowLocalAdmin: options.allowLocalAdmin
    });
    return app;
}

test("primary HTTP accepts a raw-loopback UI session as ordinary, never trusted access", async () => {
    const app = createHttpApp({ allowUiSession: true });
    const headers = { [UI_SESSION_HEADER]: UI_SESSION };
    try {
        const ordinary = await app.inject({
            method: "POST",
            url: ordinaryOperation.path,
            headers,
            remoteAddress: "127.0.0.1",
            payload: {}
        });
        assert.equal(ordinary.statusCode, 200);
        assert.deepEqual(ordinary.json().data, { trusted: false });

        const admin = await app.inject({
            method: "POST",
            url: adminOperation.path,
            headers,
            remoteAddress: "::1",
            payload: {}
        });
        assert.equal(admin.statusCode, 403);
        assert.equal(admin.json().error.type, "admin_only", "a listed admin operation still needs local admin");
    } finally {
        await app.close();
    }
});

test("HTTP refuses the UI session any operation off its list, before reading the body", async () => {
    const app = createHttpApp({ allowUiSession: true });
    try {
        for (const [name, payload] of [
            ["a JSON body", {}],
            ["a malformed body the JSON parser would refuse with 400", "{not json"]
        ] as const) {
            const refused = await app.inject({
                method: "POST",
                url: unlistedOperation.path,
                headers: { [UI_SESSION_HEADER]: UI_SESSION, "content-type": "application/json" },
                remoteAddress: "127.0.0.1",
                payload
            });
            assert.equal(refused.statusCode, 403, name);
            assert.deepEqual(
                refused.json(),
                {
                    status: 403,
                    message: "Forbidden",
                    error: {
                        type: "ui_session_forbidden",
                        message: "the dashboard session does not permit this request"
                    }
                },
                name
            );
        }

        const password = await app.inject({
            method: "POST",
            url: unlistedOperation.path,
            headers: { authorization: `Bearer ${PASSWORD}` },
            remoteAddress: "127.0.0.1",
            payload: {}
        });
        assert.equal(password.statusCode, 200, "the list limits only the dashboard's session");
    } finally {
        await app.close();
    }
});

test("HTTP credential precedence keeps local admin strongest and Authorization above UI session", async () => {
    const app = createHttpApp({ allowUiSession: true, allowLocalAdmin: true });
    try {
        const localAdmin = await app.inject({
            method: "POST",
            url: adminOperation.path,
            headers: {
                "x-bbd-local-auth": LOCAL_TOKEN,
                authorization: "Bearer deliberately-wrong",
                [UI_SESSION_HEADER]: "also-wrong"
            },
            remoteAddress: "127.0.0.1",
            payload: {}
        });
        assert.equal(localAdmin.statusCode, 200, "the valid raw admin token remains strongest");

        const authorizationWins = await app.inject({
            method: "POST",
            url: ordinaryOperation.path,
            headers: { authorization: "Bearer deliberately-wrong", [UI_SESSION_HEADER]: UI_SESSION },
            remoteAddress: "127.0.0.1",
            payload: {}
        });
        assert.equal(authorizationWins.statusCode, 401, "a supplied Authorization header cannot fall back");

        const validAuthorization = await app.inject({
            method: "POST",
            url: ordinaryOperation.path,
            headers: { authorization: `Bearer ${PASSWORD}`, [UI_SESSION_HEADER]: "wrong-session" },
            remoteAddress: "127.0.0.1",
            payload: {}
        });
        assert.equal(validAuthorization.statusCode, 200, "Authorization owns the decision before UI session");
    } finally {
        await app.close();
    }
});

test("wrong or duplicate HTTP UI sessions neither fall back nor mutate the password limiter", async () => {
    const cases: Array<[string, string | string[]]> = [
        ["wrong", "wrong-session"],
        ["duplicate", [UI_SESSION, UI_SESSION]]
    ];
    for (const [name, sessionHeader] of cases) {
        const limiter = new RateLimiter(1, 60_000, () => 1_000);
        const app = createHttpApp({ allowUiSession: true, rateLimiter: limiter });
        try {
            const denied = await app.inject({
                method: "POST",
                url: `${ordinaryOperation.path}?password=${encodeURIComponent(PASSWORD)}`,
                headers: { [UI_SESSION_HEADER]: sessionHeader },
                remoteAddress: "127.0.0.1",
                payload: {}
            });
            assert.equal(denied.statusCode, 401, `${name} session cannot fall back to query password`);

            const validPassword = await app.inject({
                method: "POST",
                url: ordinaryOperation.path,
                headers: { authorization: `Bearer ${PASSWORD}` },
                remoteAddress: "127.0.0.1",
                payload: {}
            });
            assert.equal(validPassword.statusCode, 200, `${name} session did not lock the password path`);
        } finally {
            await app.close();
        }
    }
});

test("HTTP UI session rejects a non-loopback raw peer and TLS/tunnel-style disabled listeners", async () => {
    const primary = createHttpApp({ allowUiSession: true, rateLimiter: new RateLimiter(1, 60_000, () => 1_000) });
    try {
        const remote = await primary.inject({
            method: "POST",
            url: ordinaryOperation.path,
            headers: { [UI_SESSION_HEADER]: UI_SESSION, "x-forwarded-for": "127.0.0.1" },
            remoteAddress: "203.0.113.10",
            payload: {}
        });
        assert.equal(remote.statusCode, 401, "forwarded loopback does not replace the raw-peer check");
    } finally {
        await primary.close();
    }

    for (const listener of ["tls", "tunnel"] as const) {
        const app = createHttpApp({ allowUiSession: false });
        try {
            const response = await app.inject({
                method: "POST",
                url: ordinaryOperation.path,
                headers: { [UI_SESSION_HEADER]: UI_SESSION },
                remoteAddress: "127.0.0.1",
                payload: {}
            });
            assert.equal(response.statusCode, 401, `${listener} listener rejects the primary-only session`);
        } finally {
            await app.close();
        }
    }
});

test("HTTP local-admin capability is primary-listener and raw-loopback only", async () => {
    const omitted = createHttpApp({ allowUiSession: true });
    try {
        const deniedByDefault = await omitted.inject({
            method: "POST",
            url: adminOperation.path,
            headers: { "x-bbd-local-auth": LOCAL_TOKEN },
            remoteAddress: "127.0.0.1",
            payload: {}
        });
        assert.equal(deniedByDefault.statusCode, 401, "a forgotten listener opt-in must fail closed");
    } finally {
        await omitted.close();
    }

    const primary = createHttpApp({ allowUiSession: true, allowLocalAdmin: true });
    try {
        const remote = await primary.inject({
            method: "POST",
            url: adminOperation.path,
            headers: { "x-bbd-local-auth": LOCAL_TOKEN, "x-forwarded-for": "127.0.0.1" },
            remoteAddress: "203.0.113.20",
            payload: {}
        });
        assert.equal(remote.statusCode, 401, "forwarded loopback cannot create local-admin trust");
    } finally {
        await primary.close();
    }

    const apiOnly = createHttpApp({ allowUiSession: false, allowLocalAdmin: false });
    try {
        const disabled = await apiOnly.inject({
            method: "POST",
            url: adminOperation.path,
            headers: { "x-bbd-local-auth": LOCAL_TOKEN },
            remoteAddress: "127.0.0.1",
            payload: {}
        });
        assert.equal(disabled.statusCode, 401, "TLS/tunnel-style listeners reject the admin capability");
    } finally {
        await apiOnly.close();
    }
});

type SocketHandler = (data: unknown, ack?: (response: unknown) => void) => unknown;

function fakeSocket(options: {
    address?: string;
    auth?: unknown;
    query?: Record<string, unknown>;
    headers?: Record<string, string | string[] | undefined>;
}) {
    const handlers: Record<string, SocketHandler> = {};
    const emitted: Array<{ event: string; data: unknown }> = [];
    const joinedRooms: string[] = [];
    const disconnects: unknown[] = [];
    const socket = {
        data: {},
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
        emit: (event: string, data: unknown) => emitted.push({ event, data }),
        join: (room: string) => joinedRooms.push(room),
        disconnect: (force?: boolean) => disconnects.push(force)
    };
    return { socket, handlers, emitted, joinedRooms, disconnects };
}

function socketConnector(options: { allowUiSession: boolean; rateLimiter?: RateLimiter; logger?: Logger }) {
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
    mountSocket(io, registry, {
        logger: options.logger ?? logger,
        auth: {
            password: PASSWORD,
            localToken: LOCAL_TOKEN,
            uiSessionToken: UI_SESSION,
            uiSessionAllowlist,
            rateLimiter: options.rateLimiter
        },
        allowUiSession: options.allowUiSession
    });
    return async (peerOptions: Parameters<typeof fakeSocket>[0]) => {
        const peer = fakeSocket(peerOptions);
        assert.ok(connect);
        middleware(peer.socket, error => {
            if (error) peer.emitted.push({ event: "connect_error", data: error.data });
            else connect!(peer.socket);
        });
        // The handshake decision is awaited inside the middleware; let it settle before asserting.
        await new Promise<void>(resolve => setImmediate(resolve));
        return peer;
    };
}

async function callSocket(peer: ReturnType<typeof fakeSocket>, event: string, data: unknown = {}) {
    return await new Promise<{ status: number; data?: unknown; error?: { type?: string } }>(resolve => {
        assert.ok(peer.handlers[event], `missing socket handler ${event}`);
        void peer.handlers[event]!(data, response =>
            resolve(response as { status: number; data?: unknown; error?: { type?: string } })
        );
    });
}

test("primary Socket accepts only the injected loopback header and joins only the dashboard room", async () => {
    const connect = socketConnector({ allowUiSession: true });
    const peer = await connect({ headers: { [UI_SESSION_HEADER]: UI_SESSION } });

    assert.deepEqual(peer.disconnects, []);
    // Not the phones' room: a script in the dashboard's page must not receive new or updated messages.
    assert.deepEqual(peer.joinedRooms, [DASHBOARD_ROOM], "the dashboard session joins its own room and no other");
    // The dashboard only listens on its socket, so its session gets no operation handlers at all,
    // not even for an operation on its list.
    assert.deepEqual(Object.keys(peer.handlers), [], "the dashboard's socket can call no operation");

    const password = await connect({ auth: { password: PASSWORD } });
    assert.deepEqual(Object.keys(password.handlers).sort(), [
        adminOperation.name,
        ordinaryOperation.name,
        unlistedOperation.name
    ]);
    assert.deepEqual(await callSocket(password, unlistedOperation.name), {
        status: 200,
        message: "Success",
        data: { ran: true }
    });

    const javascriptVisibleAttempt = await connect({ auth: { uiSession: UI_SESSION } });
    assert.deepEqual(javascriptVisibleAttempt.joinedRooms, []);
    assert.deepEqual(javascriptVisibleAttempt.disconnects, []);
});

test("Socket auth-object credentials own the decision before the injected UI-session header", async () => {
    const connect = socketConnector({ allowUiSession: true });
    const rejected = await connect({
        auth: { password: "wrong-password" },
        query: { password: PASSWORD },
        headers: { [UI_SESSION_HEADER]: UI_SESSION }
    });
    assert.deepEqual(rejected.joinedRooms, []);
    assert.deepEqual(rejected.disconnects, []);

    const password = await connect({
        auth: { password: PASSWORD },
        headers: { [UI_SESSION_HEADER]: "wrong-session" }
    });
    assert.deepEqual(password.joinedRooms, [AUTHED_ROOM]);

    const localAdminAttempt = await connect({
        auth: { localAuth: LOCAL_TOKEN, password: "wrong-password" },
        headers: { [UI_SESSION_HEADER]: "wrong-session" }
    });
    assert.deepEqual(localAdminAttempt.joinedRooms, []);
    assert.deepEqual(localAdminAttempt.disconnects, []);
});

test("wrong or duplicate Socket UI-session headers do not fall back or touch the password limiter", async () => {
    const sessionHeaders: Array<string | string[]> = ["wrong-session", [UI_SESSION, UI_SESSION]];
    for (const sessionHeader of sessionHeaders) {
        const limiter = new RateLimiter(1, 60_000, () => 1_000);
        const connect = socketConnector({ allowUiSession: true, rateLimiter: limiter });
        const denied = await connect({
            query: { password: PASSWORD },
            headers: { [UI_SESSION_HEADER]: sessionHeader }
        });
        assert.deepEqual(denied.joinedRooms, []);
        assert.deepEqual(denied.disconnects, []);

        const validPassword = await connect({ auth: { password: PASSWORD } });
        assert.deepEqual(validPassword.joinedRooms, [AUTHED_ROOM]);
        assert.deepEqual(validPassword.disconnects, []);
    }
});

test("Socket UI session rejects non-loopback peers and TLS/tunnel-style disabled listeners", async () => {
    const primary = socketConnector({ allowUiSession: true });
    const remote = await primary({
        address: "203.0.113.12",
        headers: { [UI_SESSION_HEADER]: UI_SESSION, "x-forwarded-for": "127.0.0.1" }
    });
    assert.deepEqual(remote.joinedRooms, []);
    assert.deepEqual(remote.disconnects, []);

    for (const listener of ["tls", "tunnel"] as const) {
        const connect = socketConnector({ allowUiSession: false });
        const peer = await connect({ headers: { [UI_SESSION_HEADER]: UI_SESSION } });
        assert.deepEqual(peer.joinedRooms, [], `${listener} listener rejects the primary-only session`);
        assert.deepEqual(peer.disconnects, []);
    }
});
