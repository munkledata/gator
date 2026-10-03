import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { io } from "socket.io-client";
import { z } from "zod";
import { composePrimaryHttpListener } from "../src/api/composePrimaryHttpListener";
import { composeTlsApiListener } from "../src/api/composeTlsApiListener";
import { composeTunnelApiListener } from "../src/api/composeTunnelApiListener";
import {
    composeAuthenticatedSocketHub,
    type AuthenticatedSocketListener
} from "../src/api/composeAuthenticatedSocketHub";
import { createSafeFastifyFrameworkErrors } from "../src/api/frameworkErrors";
import { OperationRegistry } from "../src/api/registry";
import { defineOperation } from "../src/api/Operation";
import { CertificateService, type TlsMaterial } from "../src/networking/CertificateService";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("listener-shutdown-test", { level: "fatal" });
let directory: string;
let material: TlsMaterial;
before(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-listener-shutdown-"));
    material = await new CertificateService(path.join(directory, "certs"), logger, {
        privateTemporaryDirectory: path.join(directory, "scratch")
    }).ensureSelfSigned("localhost", ["127.0.0.1"]);
});
after(() => fs.rmSync(directory, { recursive: true, force: true }));

async function harness(listener: AuthenticatedSocketListener, registry = new OperationRegistry()) {
    let app!: FastifyInstance;
    const sockets = composeAuthenticatedSocketHub();
    const routes = {
        mount(value: FastifyInstance) {
            app = value;
        }
    };
    const options = {
        bodyLimit: 1_048_576,
        connectionTimeout: 2_000,
        requestTimeout: 3_000,
        keepAliveTimeout: 1_000,
        frameworkErrors: createSafeFastifyFrameworkErrors(logger),
        routes,
        registry,
        auth: { password: "synthetic shutdown fixture" },
        sockets,
        logger
    };
    let stop: () => Promise<void>;
    if (listener === "primary") {
        const composed = composePrimaryHttpListener({ ...options, port: 0, host: "127.0.0.1" });
        await composed.service.start();
        stop = () => Promise.resolve(composed.service.stop?.());
    } else if (listener === "tunnel") {
        const composed = composeTunnelApiListener(options);
        composed.attachRoutes(routes);
        await composed.service.start();
        stop = () => Promise.resolve(composed.service.stop?.());
    } else {
        const composed = composeTlsApiListener(options).createListener(material);
        await composed.listen({ port: 0, host: "127.0.0.1" });
        stop = () => Promise.resolve(composed.close());
    }
    return { app, sockets, socket: sockets.current(listener)!, stop };
}

// A signal/I/O callback runs before the next microtask continuation. Calling stop directly after
// an await masks the race because Socket.IO wins the shared HTTP server close in that phase.
function stopFromIoCallback(stop: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
        setImmediate(() => {
            void stop().then(resolve, reject);
        });
    });
}

for (const listener of ["primary", "tls", "tunnel"] as const) {
    test(`${listener} idle shutdown from an I/O callback tolerates the shared HTTP server already closing`, async () => {
        const runtime = await harness(listener);
        try {
            await stopFromIoCallback(runtime.stop);
            assert.equal(runtime.app.server.listening, false);
            assert.equal(runtime.sockets.current(listener), null);
            await runtime.stop();
        } finally {
            await runtime.app.close();
        }
    });

    test(`${listener} shutdown preserves genuine Socket.IO close callback failures`, async () => {
        const runtime = await harness(listener);
        const close = runtime.socket.close.bind(runtime.socket);
        const privateError = Object.assign(new Error("PRIVATE_SHUTDOWN_CANARY"), { code: "EIO" });
        runtime.socket.close = callback => close(() => callback?.(privateError));
        try {
            await assert.rejects(stopFromIoCallback(runtime.stop), error => {
                assert.match((error as Error).message, /shutdown did not complete/);
                assert.doesNotMatch((error as Error).message, /PRIVATE_SHUTDOWN_CANARY/);
                return true;
            });
            assert.equal(runtime.app.server.listening, false);
            assert.equal(runtime.sockets.current(listener), null);
        } finally {
            await runtime.app.close();
        }
    });

    test(`${listener} shutdown observes a rejected Socket.IO promise after its callback succeeds`, async () => {
        const runtime = await harness(listener);
        const close = runtime.socket.close.bind(runtime.socket);
        runtime.socket.close = async callback => {
            await close(callback);
            throw Object.assign(new Error("PRIVATE_SHUTDOWN_CANARY"), { code: "EIO" });
        };
        try {
            await assert.rejects(stopFromIoCallback(runtime.stop), /shutdown did not complete/);
            assert.equal(runtime.app.server.listening, false);
        } finally {
            await runtime.app.close();
        }
    });

    test(`${listener} shutdown waits for its close promise even after a callback failure`, async () => {
        const runtime = await harness(listener);
        const close = runtime.socket.close.bind(runtime.socket);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        runtime.socket.close = async callback => {
            await close(() => callback?.(Object.assign(new Error("close failed"), { code: "EIO" })));
            await gate;
        };
        let settled = false;
        const stopping = stopFromIoCallback(runtime.stop);
        const outcome = stopping.then(
            () => {
                settled = true;
            },
            error => {
                settled = true;
                throw error;
            }
        );
        const rejection = assert.rejects(outcome, /shutdown did not complete/);
        try {
            await new Promise<void>(resolve => setTimeout(resolve, 20));
            assert.equal(settled, false, "a callback failure cannot release the unfinished transport owner");
            release();
            await rejection;
        } finally {
            release();
            await rejection;
            await runtime.app.close();
        }
    });

    test(`${listener} shutdown does not forgive an already-closed error while its server is listening`, async () => {
        const runtime = await harness(listener);
        const close = runtime.socket.close.bind(runtime.socket);
        runtime.socket.close = callback => {
            assert.equal(runtime.app.server.listening, true);
            callback?.(Object.assign(new Error("unexpected close failure"), { code: "ERR_SERVER_NOT_RUNNING" }));
            return close();
        };
        try {
            await assert.rejects(runtime.stop(), /shutdown did not complete/);
            assert.equal(runtime.app.server.listening, false);
        } finally {
            await runtime.app.close();
        }
    });
}

test("closing the shared HTTP server still waits for an admitted socket operation", { timeout: 5_000 }, async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const admission = new Promise<void>(resolve => {
        entered = resolve;
    });
    let completed = false;
    const registry = new OperationRegistry().register(
        defineOperation({
            name: "shutdown-probe",
            method: "POST",
            path: "/shutdown-probe",
            auth: true,
            input: z.object({}),
            outputSchema: z.object({ ok: z.boolean() }),
            handler: async () => {
                entered();
                await gate;
                completed = true;
                return { ok: true };
            }
        })
    );
    const runtime = await harness("primary", registry);
    const address = runtime.app.server.address();
    assert.ok(address && typeof address === "object");
    const client = io(`http://127.0.0.1:${address.port}`, {
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"],
        auth: { password: "synthetic shutdown fixture" }
    });
    try {
        await new Promise<void>((resolve, reject) => {
            client.once("connect", resolve);
            client.once("connect_error", reject);
            client.connect();
        });
        client.emit("shutdown-probe", {});
        await admission;
        let settled = false;
        const stopping = stopFromIoCallback(runtime.stop).finally(() => {
            settled = true;
        });
        await new Promise<void>(resolve => setTimeout(resolve, 20));
        assert.equal(settled, false, "resource close must not skip admitted operation ownership");
        assert.equal(completed, false);
        release();
        await stopping;
        assert.equal(completed, true);
        assert.equal(runtime.app.server.listening, false);
    } finally {
        release();
        client.close();
        await runtime.stop();
    }
});

test("successful resource close cannot hide an incomplete socket-operation drain", { timeout: 10_000 }, async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const admission = new Promise<void>(resolve => {
        entered = resolve;
    });
    const registry = new OperationRegistry().register(
        defineOperation({
            name: "blocked-shutdown-probe",
            method: "POST",
            path: "/blocked-shutdown-probe",
            auth: true,
            input: z.object({}),
            outputSchema: z.object({ ok: z.boolean() }),
            handler: async () => {
                entered();
                await gate;
                return { ok: true };
            }
        })
    );
    const runtime = await harness("primary", registry);
    const address = runtime.app.server.address();
    assert.ok(address && typeof address === "object");
    const client = io(`http://127.0.0.1:${address.port}`, {
        autoConnect: false,
        reconnection: false,
        transports: ["websocket"],
        auth: { password: "synthetic shutdown fixture" }
    });
    try {
        await new Promise<void>((resolve, reject) => {
            client.once("connect", resolve);
            client.once("connect_error", reject);
            client.connect();
        });
        client.emit("blocked-shutdown-probe", {});
        await admission;
        await assert.rejects(stopFromIoCallback(runtime.stop), /primary HTTP listener shutdown did not complete/);
        assert.equal(runtime.app.server.listening, false, "closed HTTP resources do not prove operations drained");
        assert.equal(runtime.sockets.current("primary"), null);
    } finally {
        release();
        client.close();
        await runtime.stop().catch(() => undefined);
    }
});
