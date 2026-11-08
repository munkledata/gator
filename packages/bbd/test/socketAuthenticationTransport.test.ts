import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { io, type Socket as ClientSocket } from "socket.io-client";
import { z } from "zod";
import { composePrimaryHttpListener } from "../src/api/composePrimaryHttpListener";
import { composeTlsApiListener } from "../src/api/composeTlsApiListener";
import { composeTunnelApiListener } from "../src/api/composeTunnelApiListener";
import { composeApiAuth } from "../src/api/composeApiAuth";
import {
    composeAuthenticatedSocketHub,
    type AuthenticatedSocketListener
} from "../src/api/composeAuthenticatedSocketHub";
import { createSafeFastifyFrameworkErrors } from "../src/api/frameworkErrors";
import { defineOperation } from "../src/api/Operation";
import { OperationRegistry } from "../src/api/registry";
import { AUTHED_ROOM, DASHBOARD_ROOM, deviceCredentialScopeRoom } from "../src/api/socketAdapter";
import { SharedPasswordAuthority, createSharedPasswordVerifier } from "../src/api/sharedPasswordAuthority";
import type { AuthConfig } from "../src/api/execute";
import { RateLimiter, UI_SESSION_HEADER } from "../src/api/auth";
import { createConsoleLogger } from "../src/core/logger";
import { CertificateService } from "../src/networking/CertificateService";

const logger = createConsoleLogger("socket-admission-test", { level: "fatal" });
const password = "synthetic cold scrypt password";
const deviceToken = `bbd_device_v1_${"A".repeat(43)}`;

async function harness(auth: AuthConfig, listener: AuthenticatedSocketListener = "primary") {
    let handlerCalls = 0;
    const registry = new OperationRegistry().register(
        defineOperation({
            name: "admission-probe",
            method: "POST",
            path: "/admission-probe",
            auth: true,
            deviceScopes: ["messages:read"],
            input: z.object({}).strict(),
            outputSchema: z.object({ ok: z.boolean() }).strict(),
            handler: () => {
                handlerCalls += 1;
                return { ok: true };
            }
        })
    );
    const sockets = composeAuthenticatedSocketHub();
    const options = {
        bodyLimit: 1_048_576,
        connectionTimeout: 2_000,
        requestTimeout: 3_000,
        keepAliveTimeout: 1_000,
        frameworkErrors: createSafeFastifyFrameworkErrors(logger),
        routes: { mount: () => undefined },
        registry,
        auth,
        logger,
        sockets
    };
    let base: string;
    let stop: () => Promise<void>;
    if (listener === "primary") {
        const composed = composePrimaryHttpListener({ ...options, port: 0, host: "127.0.0.1" });
        await composed.service.start();
        base = `http://127.0.0.1:${composed.readPort()}`;
        stop = async () => {
            await composed.service.stop?.();
        };
    } else if (listener === "tls") {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-socket-admission-"));
        const certificates = new CertificateService(path.join(dir, "certs"), logger, {
            privateTemporaryDirectory: path.join(dir, "scratch")
        });
        try {
            const material = await certificates.ensureSelfSigned("localhost", ["127.0.0.1"]);
            const handle = composeTlsApiListener(options).createListener(material);
            base = `https://127.0.0.1:${await handle.listen({ port: 0, host: "127.0.0.1" })}`;
            stop = async () => {
                try {
                    await handle.close();
                } finally {
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            };
        } catch (error) {
            fs.rmSync(dir, { recursive: true, force: true });
            throw error;
        }
    } else {
        const composed = composeTunnelApiListener(options);
        composed.attachRoutes(options.routes);
        await composed.service.start();
        base = `http://${composed.backendTarget()!}`;
        stop = async () => {
            await composed.service.stop?.();
        };
    }
    const clients: ClientSocket[] = [];
    return {
        sockets,
        server: sockets.current(listener)!,
        handlerCalls: () => handlerCalls,
        client(options: Parameters<typeof io>[1] = {}) {
            const client = io(base, {
                autoConnect: false,
                reconnection: false,
                transports: ["websocket"],
                timeout: 2_000,
                ...(listener === "tls" ? { rejectUnauthorized: false } : {}),
                ...options
            });
            clients.push(client);
            return client;
        },
        async close() {
            for (const client of clients) client.close();
            await stop();
        }
    };
}

async function connect(client: ClientSocket): Promise<void> {
    const ready = new Promise<void>((resolve, reject) => {
        client.once("connect", resolve);
        client.once("connect_error", reject);
    });
    client.connect();
    await ready;
}

async function reject(client: ClientSocket): Promise<Error & { data?: unknown }> {
    let connected = false;
    client.once("connect", () => {
        connected = true;
    });
    const denied = new Promise<Error & { data?: unknown }>(resolve => client.once("connect_error", resolve));
    client.connect();
    const error = await denied;
    assert.equal(connected, false);
    assert.equal(client.connected, false);
    return error;
}

for (const listener of ["primary", "tls", "tunnel"] as const) {
    test(
        `${listener} exposes stable admission errors and permits explicit recovery without dispatching rejected work`,
        { timeout: 10_000 },
        async () => {
            let mode: "unauthorized" | "busy" | "throws" | "ok" = "unauthorized";
            let verifications = 0;
            const rateLimiter = new RateLimiter(1);
            const runtime = await harness(
                {
                    password: "",
                    rateLimiter,
                    verifySharedPassword: async () => {
                        verifications += 1;
                        if (mode === "throws") throw new Error("PRIVATE_AUTHORITY_ERROR_CANARY");
                        return mode;
                    }
                },
                listener
            );
            try {
                const denied = runtime.client({ auth: { password } });
                const invalid = await reject(denied);
                assert.equal((invalid.data as { code?: string }).code, "AUTH_REQUIRED");
                assert.equal(denied.active, false);
                const badCredential = await reject(runtime.client({ auth: {} }));
                assert.equal((badCredential.data as { code?: string }).code, "AUTH_REQUIRED");
                const locked = await reject(runtime.client({ auth: { password } }));
                assert.equal((locked.data as { code?: string }).code, "AUTH_RATE_LIMITED");
                assert.equal((locked.data as { retryAfterMs?: number }).retryAfterMs, 60_000);
                assert.equal(verifications, 1, "lockout does not admit another password calculation");

                rateLimiter.reset("127.0.0.1");
                mode = "busy";
                const busy = await reject(runtime.client({ auth: { password } }));
                assert.equal((busy.data as { code?: string }).code, "AUTH_UNAVAILABLE");
                assert.equal(
                    rateLimiter.isLocked("127.0.0.1"),
                    false,
                    "a busy authority never checked this candidate, so it costs no guess"
                );

                rateLimiter.reset("127.0.0.1");
                mode = "throws";
                const recovering = runtime.client({ auth: { password } });
                const unavailable = await reject(recovering);
                assert.equal((unavailable.data as { code?: string }).code, "AUTH_UNAVAILABLE");
                assert.equal(JSON.stringify(unavailable.data).includes("PRIVATE_AUTHORITY_ERROR_CANARY"), false);
                assert.equal(recovering.active, false, "namespace rejection requires an explicit client retry");
                assert.equal(runtime.handlerCalls(), 0);
                mode = "ok";
                await connect(recovering);
                assert.equal(recovering.connected, true);
                const acknowledgement = await new Promise<unknown>((resolve, rejectAck) => {
                    recovering.timeout(1_000).emit("admission-probe", {}, (error: Error | null, result: unknown) => {
                        if (error) rejectAck(error);
                        else resolve(result);
                    });
                });
                assert.deepEqual(acknowledgement, { status: 200, message: "Success", data: { ok: true } });
                assert.equal(runtime.handlerCalls(), 1, "only explicitly submitted post-recovery work ran");
            } finally {
                await runtime.close();
            }
        }
    );
}

test(
    "cold scrypt authentication completes before connect and the first operation gets exactly one acknowledgement",
    { timeout: 5_000 },
    async () => {
        const authority = new SharedPasswordAuthority(await createSharedPasswordVerifier(password));
        let verified = false;
        const runtime = await harness({
            password: "",
            verifySharedPassword: async candidate => {
                const result = await authority.verify(candidate);
                verified = result === "ok";
                return result;
            }
        });
        try {
            const client = runtime.client({ auth: { password } });
            const ack = new Promise<unknown>((resolve, rejectAck) => {
                client.once("connect_error", rejectAck);
                client.once("connect", () => {
                    try {
                        assert.equal(verified, true, "the namespace must not announce connection before verification");
                    } catch (error) {
                        rejectAck(error);
                        return;
                    }
                    client.timeout(1_000).emit("admission-probe", {}, (error: Error | null, result: unknown) => {
                        if (error) rejectAck(error);
                        else resolve(result);
                    });
                });
            });
            client.connect();
            assert.deepEqual(await ack, { status: 200, message: "Success", data: { ok: true } });
            assert.equal(runtime.handlerCalls(), 1);
            assert.equal(runtime.sockets.current("primary")!.sockets.adapter.rooms.get(AUTHED_ROOM)?.size, 1);
            for (const auth of [{}, { password: "wrong" }, { token: deviceToken }]) {
                const error = await reject(runtime.client({ auth }));
                assert.equal(error.message, "authentication required");
                assert.deepEqual(error.data, { message: "authentication required", code: "AUTH_REQUIRED" });
            }
            assert.equal(runtime.handlerCalls(), 1);
            assert.equal(runtime.sockets.current("primary")!.sockets.sockets.size, 1);
        } finally {
            await runtime.close();
            authority.clear();
        }
    }
);

test(
    "disconnect during verification never publishes a late principal, room, or operation handler",
    { timeout: 5_000 },
    async () => {
        let release!: () => void;
        let entered!: () => void;
        const pending = new Promise<void>(resolve => {
            release = resolve;
        });
        const started = new Promise<void>(resolve => {
            entered = resolve;
        });
        const runtime = await harness({
            password: "",
            verifySharedPassword: async () => {
                entered();
                await pending;
                return "ok";
            }
        });
        try {
            const client = runtime.client({ auth: { password } });
            const server = runtime.sockets.current("primary")!;
            const closed = new Promise<void>(resolve =>
                server.engine.once("connection", socket => socket.once("close", resolve))
            );
            client.connect();
            await started;
            assert.equal(server.sockets.sockets.size, 0);
            assert.equal(server.sockets.adapter.rooms.has(AUTHED_ROOM), false);
            client.close();
            await closed;
            release();
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(server.sockets.sockets.size, 0);
            assert.equal(server.sockets.adapter.rooms.has(AUTHED_ROOM), false);
            assert.equal(runtime.handlerCalls(), 0);
        } finally {
            release();
            await runtime.close();
        }
    }
);

for (const listener of ["primary", "tls", "tunnel"] as const) {
    test(
        `${listener} sends dashboard-only events to the renderer session and never to a shared-password socket`,
        { timeout: 10_000 },
        async () => {
            const rendererSession = "synthetic-renderer-session";
            const runtime = await harness({ password, uiSessionToken: rendererSession }, listener);
            try {
                const passwordSocket = runtime.client({ auth: { password } });
                await connect(passwordSocket);
                const passwordSocketEvents: unknown[] = [];
                passwordSocket.on("config-snapshot", data => passwordSocketEvents.push(data));
                // Only the primary listener admits the renderer session (see uiSessionAuth.test.ts).
                const renderer =
                    listener === "primary"
                        ? runtime.client({ extraHeaders: { [UI_SESSION_HEADER]: rendererSession } })
                        : null;
                if (renderer) await connect(renderer);
                const rendererEvent = renderer
                    ? new Promise<unknown>(resolve => renderer.once("config-snapshot", resolve))
                    : null;
                assert.equal(
                    runtime.server.sockets.adapter.rooms.get(DASHBOARD_ROOM)?.size ?? 0,
                    renderer ? 1 : 0,
                    "only the renderer session joins the dashboard room"
                );

                runtime.sockets.emitToDashboard("config-snapshot", { marker: "dashboard-only" });
                // Each connection keeps its order: a dashboard event sent to the password socket
                // would arrive before this ordinary broadcast does.
                const ordinary = new Promise<unknown>(resolve => passwordSocket.once("ordinary-probe", resolve));
                runtime.sockets.emitToDeviceScopes([], "ordinary-probe", { marker: "ordinary" });
                assert.deepEqual(await ordinary, { marker: "ordinary" }, "the ordinary room still works");
                assert.deepEqual(passwordSocketEvents, [], "a shared-password socket receives no dashboard-only event");
                if (rendererEvent) {
                    assert.deepEqual(await rendererEvent, { marker: "dashboard-only" }, "the renderer receives it");
                }
            } finally {
                await runtime.close();
            }
        }
    );
}

test(
    "the dashboard's socket gets no phone event: new and updated messages reach only the phones",
    { timeout: 10_000 },
    async () => {
        const rendererSession = "synthetic-renderer-session";
        const runtime = await harness({
            password,
            uiSessionToken: rendererSession,
            deviceCredentials: {
                authenticate: token =>
                    token === deviceToken
                        ? { credentialId: "device-credential", deviceId: "device", scopes: ["messages:read"] }
                        : null,
                authorize: () => ({ result: "ok" })
            }
        });
        try {
            const passwordSocket = runtime.client({ auth: { password } });
            const device = runtime.client({ auth: { token: deviceToken } });
            const renderer = runtime.client({ extraHeaders: { [UI_SESSION_HEADER]: rendererSession } });
            for (const client of [passwordSocket, device, renderer]) await connect(client);
            const rooms = runtime.server.sockets.adapter.rooms;
            assert.equal(rooms.get(AUTHED_ROOM)?.size, 1, "only the shared-password socket is in the phones' room");
            assert.equal(rooms.get(DASHBOARD_ROOM)?.size, 1, "only the dashboard's socket is in its room");
            assert.equal(rooms.get(deviceCredentialScopeRoom("messages:read"))?.size, 1);

            const rendererEvents: string[] = [];
            renderer.onAny(event => rendererEvents.push(event));
            const phoneEvents = (client: ClientSocket): Promise<unknown[]> =>
                Promise.all(
                    ["new-message", "updated-message"].map(
                        event => new Promise<unknown>(resolve => client.once(event, resolve))
                    )
                );
            const passwordReceived = phoneEvents(passwordSocket);
            const deviceReceived = phoneEvents(device);
            // How the message fanout sends them (composeBackendDomainWorkflows.ts, emitMessagesRead).
            runtime.sockets.emitToDeviceScopes(["messages:read"], "new-message", { guid: "new-message-guid" });
            runtime.sockets.emitToDeviceScopes(["messages:read"], "updated-message", { guid: "updated-message-guid" });
            // Each connection keeps its order: a phone event sent to the dashboard's socket would
            // arrive before this dashboard event does.
            const rendererDashboardEvent = new Promise<unknown>(resolve => renderer.once("config-snapshot", resolve));
            runtime.sockets.emitToDashboard("config-snapshot", { marker: "dashboard-only" });

            const expected = [{ guid: "new-message-guid" }, { guid: "updated-message-guid" }];
            assert.deepEqual(await passwordReceived, expected, "the shared-password socket still gets both");
            assert.deepEqual(await deviceReceived, expected, "the messages:read device still gets both");
            assert.deepEqual(await rendererDashboardEvent, { marker: "dashboard-only" });
            assert.deepEqual(rendererEvents, ["config-snapshot"], "the dashboard's socket got no phone event");
        } finally {
            await runtime.close();
        }
    }
);

test(
    "renderer and scoped-device admission preserve separate rooms and revoked-device rejection",
    { timeout: 5_000 },
    async () => {
        let revoked = false;
        let passwordCalls = 0;
        const runtime = await harness({
            password: "",
            uiSessionToken: "synthetic-renderer-session",
            verifySharedPassword: async () => {
                passwordCalls += 1;
                return "unauthorized";
            },
            deviceCredentials: {
                authenticate: token =>
                    token === deviceToken && !revoked
                        ? { credentialId: "device-credential", deviceId: "device", scopes: ["messages:read"] }
                        : null,
                authorize: () => ({ result: revoked ? "unauthorized" : "ok" })
            }
        });
        try {
            const device = runtime.client({ auth: { token: deviceToken } });
            await connect(device);
            assert.equal((await device.timeout(1_000).emitWithAck("admission-probe", {})).status, 200);
            const renderer = runtime.client({ extraHeaders: { [UI_SESSION_HEADER]: "synthetic-renderer-session" } });
            await connect(renderer);
            const server = runtime.sockets.current("primary")!;
            // Neither the device nor the dashboard's socket is in the shared-password room.
            assert.equal(server.sockets.adapter.rooms.has(AUTHED_ROOM), false);
            assert.equal(server.sockets.adapter.rooms.get(DASHBOARD_ROOM)?.size, 1);
            assert.equal(server.sockets.adapter.rooms.get(deviceCredentialScopeRoom("messages:read"))?.size, 1);
            assert.equal(passwordCalls, 0);
            revoked = true;
            assert.equal((await device.timeout(1_000).emitWithAck("admission-probe", {})).status, 401);
            assert.equal(runtime.handlerCalls(), 1, "revocation is rechecked before operation execution");
            const disconnected = new Promise<void>(resolve => device.once("disconnect", () => resolve()));
            assert.equal(runtime.sockets.disconnectDeviceCredential("device-credential"), 1);
            await disconnected;
            assert.equal(
                (await reject(runtime.client({ auth: { token: deviceToken } }))).message,
                "authentication required"
            );
            assert.equal(passwordCalls, 0, "revoked device tokens cannot fall through to password authority");
            assert.equal(server.sockets.adapter.rooms.has(deviceCredentialScopeRoom("messages:read")), false);
        } finally {
            await runtime.close();
        }
    }
);

test(
    "password rotation rejects a pending old verification and reconnect admits only the new password",
    { timeout: 5_000 },
    async () => {
        const derive = async (candidate: string, salt: Uint8Array) =>
            createHash("sha256").update(candidate).update(salt).digest();
        const original = await createSharedPasswordVerifier(password, { derive });
        const replacementPassword = "synthetic replacement password";
        const replacement = await createSharedPasswordVerifier(replacementPassword, { derive });
        let release!: () => void;
        let entered!: () => void;
        const pending = new Promise<void>(resolve => {
            release = resolve;
        });
        const started = new Promise<void>(resolve => {
            entered = resolve;
        });
        let first = true;
        const authority = new SharedPasswordAuthority(original, {
            derive: async (candidate, salt) => {
                if (first) {
                    first = false;
                    entered();
                    await pending;
                }
                return derive(candidate, salt);
            }
        });
        const runtime = await harness({
            password: "",
            verifySharedPassword: candidate => authority.verify(candidate),
            get sharedPasswordGeneration() {
                return authority.generation;
            }
        });
        try {
            const oldClient = runtime.client({ auth: { password } });
            const denied = reject(oldClient);
            await started;
            authority.rotate(replacement);
            assert.equal(
                runtime.sockets.disconnectSharedPasswordSockets(),
                0,
                "pending authentication has no published socket"
            );
            release();
            assert.equal((await denied).message, "authentication required");
            assert.equal(runtime.sockets.current("primary")!.sockets.adapter.rooms.has(AUTHED_ROOM), false);
            oldClient.auth = { password: replacementPassword };
            await connect(oldClient);
            assert.equal((await oldClient.timeout(1_000).emitWithAck("admission-probe", {})).status, 200);
            assert.equal(runtime.handlerCalls(), 1);
            assert.equal((await reject(runtime.client({ auth: { password } }))).message, "authentication required");
        } finally {
            release();
            await runtime.close();
            authority.clear();
        }
    }
);

async function admissionBroadcast(runtime: Awaited<ReturnType<typeof harness>>, client: ClientSocket) {
    let connected = false;
    let received = false;
    client.on("connect", () => {
        connected = true;
    });
    client.on("revocation-probe", () => {
        received = true;
    });
    const admitted = new Promise<void>(resolve => {
        client.once("connect", resolve);
        client.once("connect_error", () => resolve());
    });
    client.connect();
    await admitted;
    await new Promise<void>(resolve => setImmediate(resolve));
    runtime.sockets.emitToDeviceScopes(["messages:read"], "revocation-probe", { synthetic: true });
    await new Promise(resolve => setTimeout(resolve, 25));
    return { connected, received };
}

test(
    "a device revoked between synchronous authentication and async admission receives no fanout",
    { timeout: 5_000 },
    async () => {
        let revoked = false;
        let runtime!: Awaited<ReturnType<typeof harness>>;
        runtime = await harness({
            password: "",
            verifySharedPassword: async () => "unauthorized",
            deviceCredentials: {
                authenticate: () => {
                    queueMicrotask(() => {
                        revoked = true;
                        assert.equal(runtime.sockets.disconnectDeviceCredential("late-device"), 0);
                    });
                    return { credentialId: "late-device", deviceId: "device", scopes: ["messages:read"] };
                },
                authorize: () => ({ result: revoked ? "unauthorized" : "ok" })
            }
        });
        try {
            const observed = await admissionBroadcast(runtime, runtime.client({ auth: { token: deviceToken } }));
            assert.equal(observed.received, false, "a revoked pending device must never receive scoped fanout");
            assert.equal(observed.connected, false);
            assert.equal(
                runtime.sockets
                    .current("primary")!
                    .sockets.adapter.rooms.has(deviceCredentialScopeRoom("messages:read")),
                false
            );
            assert.equal(runtime.handlerCalls(), 0);
        } finally {
            await runtime.close();
        }
    }
);

test(
    "revocation after namespace middleware cannot publish a device principal or private room",
    { timeout: 5_000 },
    async () => {
        let revoked = false;
        const runtime = await harness({
            password: "",
            verifySharedPassword: async () => "unauthorized",
            deviceCredentials: {
                authenticate: () => ({ credentialId: "late-device", deviceId: "device", scopes: ["messages:read"] }),
                authorize: () => ({ result: revoked ? "unauthorized" : "ok" })
            }
        });
        runtime.sockets.current("primary")!.use((_socket, next) => {
            revoked = true;
            assert.equal(runtime.sockets.disconnectDeviceCredential("late-device"), 0);
            next();
        });
        try {
            const client = runtime.client({ auth: { token: deviceToken } });
            const observed = await admissionBroadcast(runtime, client);
            assert.equal(observed.received, false, "a revoked late connection must never receive scoped fanout");
            assert.equal(client.connected, false);
            assert.equal(
                runtime.sockets
                    .current("primary")!
                    .sockets.adapter.rooms.has(deviceCredentialScopeRoom("messages:read")),
                false
            );
            assert.equal(runtime.handlerCalls(), 0);
        } finally {
            await runtime.close();
        }
    }
);

test("password rotation after verification cannot publish a late compatibility room", { timeout: 5_000 }, async () => {
    const derive = async (candidate: string, salt: Uint8Array) =>
        createHash("sha256").update(candidate).update(salt).digest();
    const authority = new SharedPasswordAuthority(await createSharedPasswordVerifier(password, { derive }), { derive });
    const replacement = await createSharedPasswordVerifier("synthetic new password", { derive });
    const runtime = await harness({
        password: "",
        verifySharedPassword: candidate => authority.verify(candidate),
        get sharedPasswordGeneration() {
            return authority.generation;
        }
    });
    runtime.sockets.current("primary")!.use((_socket, next) => {
        authority.rotate(replacement);
        assert.equal(runtime.sockets.disconnectSharedPasswordSockets(), 0);
        next();
    });
    try {
        const client = runtime.client({ auth: { password } });
        const observed = await admissionBroadcast(runtime, client);
        assert.equal(observed.received, false, "a rotated password must never restore the compatibility room");
        assert.equal(client.connected, false);
        assert.equal(runtime.sockets.current("primary")!.sockets.adapter.rooms.has(AUTHED_ROOM), false);
        assert.equal(runtime.handlerCalls(), 0);
    } finally {
        await runtime.close();
        authority.clear();
    }
});

test(
    "every listener fences late revocation and cold-password rotation through the live authority view",
    { timeout: 15_000 },
    async t => {
        for (const listener of ["primary", "tls", "tunnel"] as const) {
            await t.test(listener, async () => {
                const authority = new SharedPasswordAuthority(await createSharedPasswordVerifier(password));
                const replacementPassword = "synthetic replacement after admission";
                const replacement = await createSharedPasswordVerifier(replacementPassword);
                let revoked = false;
                let rotated = false;
                const auth = composeApiAuth({
                    readPassword: () => "",
                    verifySharedPassword: candidate => authority.verify(candidate),
                    readSharedPasswordGeneration: () => authority.generation,
                    deviceCredentials: {
                        authenticate: () =>
                            revoked
                                ? null
                                : { credentialId: "late-device", deviceId: "device", scopes: ["messages:read"] },
                        authorize: () => ({ result: revoked ? "unauthorized" : "ok" })
                    }
                });
                const runtime = await harness(auth, listener);
                runtime.server.use((socket, next) => {
                    if (socket.handshake.auth.token === deviceToken) {
                        revoked = true;
                        assert.equal(runtime.sockets.disconnectDeviceCredential("late-device"), 0);
                    } else if (!rotated) {
                        rotated = true;
                        authority.rotate(replacement);
                        assert.equal(runtime.sockets.disconnectSharedPasswordSockets(), 0);
                    }
                    next();
                });
                try {
                    for (const presented of [{ token: deviceToken }, { password }]) {
                        const client = runtime.client({ auth: presented });
                        assert.equal((await admissionBroadcast(runtime, client)).received, false);
                        assert.equal(client.connected, false);
                        assert.equal(runtime.server.sockets.adapter.rooms.has(AUTHED_ROOM), false);
                        assert.equal(
                            runtime.server.sockets.adapter.rooms.has(deviceCredentialScopeRoom("messages:read")),
                            false
                        );
                    }
                    const replacementClient = runtime.client({ auth: { password: replacementPassword } });
                    await connect(replacementClient);
                    assert.equal(
                        (await replacementClient.timeout(1_000).emitWithAck("admission-probe", {})).status,
                        200
                    );
                    assert.equal(runtime.handlerCalls(), 1);
                } finally {
                    await runtime.close();
                    authority.clear();
                }
            });
        }
    }
);

test("explicit plaintext test/headless authority rotation also fences late admission", { timeout: 5_000 }, async () => {
    const auth = { password };
    const runtime = await harness(auth);
    let rotated = false;
    runtime.server.use((_socket, next) => {
        if (!rotated) {
            rotated = true;
            auth.password = "synthetic plaintext replacement";
            assert.equal(runtime.sockets.disconnectSharedPasswordSockets(), 0);
        }
        next();
    });
    try {
        const oldClient = runtime.client({ auth: { password } });
        assert.equal((await admissionBroadcast(runtime, oldClient)).received, false);
        assert.equal(oldClient.connected, false);
        assert.equal(runtime.server.sockets.adapter.rooms.has(AUTHED_ROOM), false);
        const currentClient = runtime.client({ auth: { password: auth.password } });
        await connect(currentClient);
        assert.equal((await currentClient.timeout(1_000).emitWithAck("admission-probe", {})).status, 200);
        assert.equal(runtime.handlerCalls(), 1);
    } finally {
        await runtime.close();
    }
});
