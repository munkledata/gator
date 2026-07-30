import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { z } from "zod";
import { OperationRegistry } from "../src/api/registry";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { defineOperation } from "../src/api/Operation";
import { mountFastify } from "../src/api/fastifyAdapter";
import { mountSocket } from "../src/api/socketAdapter";
import { executeOperation } from "../src/api/execute";
import { RateLimiter } from "../src/api/auth";
import { generateOpenApi } from "../src/api/openapi";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const PASSWORD = "secret";
const LOCAL_TOKEN = "local-trust-token-xyz";

function setup() {
    const store = new InMemoryConfigStore();
    const ops = buildCoreOperations({ configStore: store, version: "9.9.9", now: () => 1000 });
    const registry = new OperationRegistry().registerAll(ops);
    return { store, ops, registry };
}

function fastifyApp(registry: OperationRegistry) {
    const app = Fastify();
    mountFastify(app, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    return app;
}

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

test("auth-gated route: 401 without password, 200 with; config strips secrets", async () => {
    const { registry } = setup();
    const app = fastifyApp(registry);
    // A remote caller needs the password.
    assert.equal(
        (await app.inject({ method: "GET", url: "/api/v1/config", remoteAddress: "203.0.113.5" })).statusCode,
        401
    );
    const ok = await app.inject({
        method: "GET",
        url: "/api/v1/config",
        headers: { authorization: `Bearer ${PASSWORD}` },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().data.password, undefined, "password not leaked");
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
        (await app.inject({
            method: "GET",
            url: "/api/v1/config",
            headers: { authorization: "Bearer " },
            remoteAddress: "203.0.113.5"
        })).statusCode,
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

test("trust is by local token, not source IP: a loopback caller without the token is rejected (audit S1)", async () => {
    const { registry } = setup();
    const app = fastifyApp(registry);
    // Loopback IP alone is NOT trusted (a same-host reverse proxy would forge it).
    assert.equal(
        (await app.inject({ method: "GET", url: "/api/v1/config", remoteAddress: "127.0.0.1" })).statusCode,
        401
    );
    // Presenting the per-boot local token is trusted without a password.
    const trusted = await app.inject({
        method: "GET",
        url: "/api/v1/config",
        headers: { "x-bbd-local-auth": LOCAL_TOKEN },
        remoteAddress: "203.0.113.5"
    });
    assert.equal(trusted.statusCode, 200);
    // A wrong token is not trusted.
    assert.equal(
        (await app.inject({ method: "GET", url: "/api/v1/config", headers: { "x-bbd-local-auth": "nope" } })).statusCode,
        401
    );
    await app.close();
});

test("register-device validates the provider discriminated union and persists", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    const bad = await app.inject({
        method: "POST",
        url: `/api/v1/devices?password=${PASSWORD}`,
        payload: { name: "P", provider: "fcm" } // missing token
    });
    assert.equal(bad.statusCode, 400);
    const ok = await app.inject({
        method: "POST",
        url: `/api/v1/devices?password=${PASSWORD}`,
        payload: { name: "Phone", provider: "fcm", token: "fcm-token-abc" }
    });
    assert.equal(ok.statusCode, 200);
    assert.equal((await store.listDevices()).length, 1);
    await app.close();
});

test("register-device rejects a webpush endpoint pointed at an internal host (SSRF guard, audit F16)", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    // The endpoint is fetched server-side on every push, so an internal/metadata URL is an SSRF sink.
    for (const endpoint of ["http://169.254.169.254/push", "http://localhost/push", "http://127.0.0.1/push"]) {
        const bad = await app.inject({
            method: "POST",
            url: `/api/v1/devices?password=${PASSWORD}`,
            payload: { name: "W", provider: "webpush", subscription: { endpoint, keys: { p256dh: "p", auth: "a" } } }
        });
        assert.equal(bad.statusCode, 400, `${endpoint} must be refused`);
    }
    assert.equal((await store.listDevices()).length, 0, "no internal-endpoint device is persisted");
    await app.close();
});

test("register-device accepts a webpush endpoint on a public https host", async () => {
    const { store, registry } = setup();
    const app = fastifyApp(registry);
    const ok = await app.inject({
        method: "POST",
        url: `/api/v1/devices?password=${PASSWORD}`,
        payload: {
            name: "W",
            provider: "webpush",
            subscription: { endpoint: "https://fcm.googleapis.com/wp/abc", keys: { p256dh: "p", auth: "a" } }
        }
    });
    assert.equal(ok.statusCode, 200);
    const devices = await store.listDevices();
    assert.equal(devices.length, 1);
    assert.equal(devices[0]!.provider, "webpush");
    await app.close();
});

test("REST and the shared core produce a byte-identical envelope", async () => {
    const { ops, registry } = setup();
    const app = fastifyApp(registry);
    const direct = await executeOperation(ops.find(o => o.name === "ping")!, { input: {} }, { logger: silent }, { password: PASSWORD });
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
        handler: () => ({ ok: true })
    });
    const registry = new OperationRegistry().registerAll([authedOp]);
    const app = Fastify();
    const limiter = new RateLimiter(2, 60_000); // lock a key after 2 failures
    mountFastify(app, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN, rateLimiter: limiter } });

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

function fakeSocketIo(handshake: Record<string, unknown>) {
    const handlers: Record<string, (data: unknown, ack?: (r: unknown) => void) => void> = {};
    const emitted: Array<{ event: string; data: unknown }> = [];
    let joined: string | null = null;
    let disconnected = false;
    const fakeSocket = {
        id: "sock-1",
        handshake: { address: "127.0.0.1", query: {}, headers: {}, auth: {}, ...handshake },
        on: (event: string, fn: (data: unknown, ack?: (r: unknown) => void) => void) => {
            handlers[event] = fn;
        },
        join: (room: string) => {
            joined = room;
        },
        emit: (event: string, data: unknown) => emitted.push({ event, data }),
        disconnect: () => {
            disconnected = true;
        }
    };
    const fakeIo = {
        on: (event: string, fn: (socket: unknown) => void) => {
            if (event === "connection") fn(fakeSocket);
        }
    };
    return { fakeIo, handlers, get joined() { return joined; }, get disconnected() { return disconnected; }, emitted };
}

test("Socket.IO adapter routes through the same core and acks the envelope", async () => {
    const { registry } = setup();
    const t = fakeSocketIo({ query: { password: PASSWORD } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD } });
    assert.equal(t.joined, "authed", "authenticated socket joins the broadcast room");

    const acked = await new Promise<{ status: number; data?: unknown }>(resolve => {
        t.handlers["ping"]!({}, r => resolve(r as { status: number; data?: unknown }));
    });
    assert.equal(acked.status, 200);
    assert.deepEqual(acked.data, { pong: true });
});

test("Socket.IO connection without a credential is disconnected and never joins the room (audit S6)", () => {
    const { registry } = setup();
    const t = fakeSocketIo({ query: {} });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD } });
    assert.equal(t.disconnected, true);
    assert.equal(t.joined, null, "rejected socket never joins the broadcast room");
    assert.equal(t.handlers["ping"], undefined, "no op handlers registered for a rejected socket");
});

test("Socket.IO connection with the local token is trusted (audit S1)", () => {
    const { registry } = setup();
    const t = fakeSocketIo({ auth: { localAuth: LOCAL_TOKEN } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    assert.equal(t.disconnected, false);
    assert.equal(t.joined, "authed");
});

// An adminOnly op + a plain auth op, mounted on their own registry to probe the socket trust gate.
const adminOnlyOp = defineOperation({
    name: "admin-thing",
    method: "POST",
    path: "/admin-thing",
    auth: true,
    adminOnly: true,
    input: z.object({}).passthrough(),
    handler: () => ({ didAdmin: true })
});
const plainAuthOp = defineOperation({
    name: "user-thing",
    method: "POST",
    path: "/user-thing",
    auth: true,
    input: z.object({}).passthrough(),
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
    const t = fakeSocketIo({ query: { password: PASSWORD } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    assert.equal(t.joined, "authed", "correct password still authenticates the connection");

    // The bug: this returned 200 (full admin) because the adapter hardcoded trusted:true.
    const admin = await callSocket(t.handlers, "admin-thing");
    assert.equal(admin.status, 403, "adminOnly op over a password-only socket must be 403, exactly like REST");

    // A legitimate (non-admin) authenticated op must still work over the same socket.
    const user = await callSocket(t.handlers, "user-thing");
    assert.equal(user.status, 200, "a password-only client can still call normal auth ops");
    assert.deepEqual(user.data, { didUser: true });
});

test("Socket.IO: the local admin UI (valid token) CAN call adminOnly ops", async () => {
    const registry = new OperationRegistry().registerAll([adminOnlyOp, plainAuthOp]);
    const t = fakeSocketIo({ auth: { localAuth: LOCAL_TOKEN } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    const admin = await callSocket(t.handlers, "admin-thing");
    assert.equal(admin.status, 200, "the trusted local channel keeps admin access");
    assert.deepEqual(admin.data, { didAdmin: true });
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
        handler: () => ({ wrote: true })
    });
    const registry = new OperationRegistry().registerAll([realAdminOp, plainAuthOp]);
    // Even the fully-trusted local channel gets no admin socket event — admin is REST-only.
    const t = fakeSocketIo({ auth: { localAuth: LOCAL_TOKEN } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mountSocket(t.fakeIo as any, registry, { logger: silent, auth: { password: PASSWORD, localToken: LOCAL_TOKEN } });
    assert.equal(t.joined, "authed");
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
    assert.equal(data.supports_message_deleted, false, "capability defaults off when the reader isn't enabled (P6)");
    assert.equal(data.supports_icloud_account, false, "icloud/account capability off when Private API is disabled");
    await app.close();
});

test("server-info advertises supports_message_deleted when the reader is enabled (P6)", async () => {
    const store = new InMemoryConfigStore();
    const ops = buildCoreOperations({ configStore: store, version: "9.9.9", now: () => 1000, supportsMessageDeleted: true });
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

test("server-info surfaces an active proxy + enabled private API", async () => {
    const store = new InMemoryConfigStore({ enablePrivateApi: true, tunnelProvider: "zrok" });
    const ops = buildCoreOperations({ configStore: store, version: "9.9.9", now: () => 1000 });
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
    assert.equal(data.private_api, true);
    assert.equal(data.proxy_service, "zrok");
    assert.equal(data.supports_icloud_account, true, "icloud/account capability tracks Private API being on");
    await app.close();
});

test("generateOpenApi derives paths, params, and security from the registry", () => {
    const { registry } = setup();
    const doc = generateOpenApi(registry, { title: "Gator", version: "2.0" }) as Record<string, any>;
    assert.equal(doc.openapi, "3.1.0");
    assert.ok(doc.paths["/api/v1/ping"].get);
    assert.ok(doc.paths["/api/v1/devices"].post.requestBody, "POST has a request body schema");
    assert.ok(doc.paths["/api/v1/devices/{id}"].delete, "':id' converted to '{id}'");
    assert.deepEqual(doc.paths["/api/v1/config"].get.security, [{ apiKey: [] }]);
    assert.deepEqual(doc.paths["/api/v1/ping"].get.security, []);
});
