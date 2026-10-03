import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createServer, request } from "node:http";
import type { IncomingMessage } from "node:http";
import test from "node:test";
import type { Server as SocketServer } from "socket.io";
import { io as createSocketClient, type Socket as ClientSocket } from "socket.io-client";

import type { Logger } from "../src/core/logger";
import {
    attachSocketPolicyTelemetry,
    createPolicySocketServer,
    createSocketServerOptions,
    SOCKET_POLICY_CAPACITY_MESSAGE,
    SOCKET_POLICY_MAX_CONNECTIONS,
    SOCKET_POLICY_REQUEST_REJECTION_MESSAGE,
    SocketPolicyTelemetry,
    SOCKET_POLICY_TIMEOUTS,
    type SocketListenerName
} from "../src/api/socketPolicy";

function capturingLogger(lines: string[], throwOnReport = false): Logger {
    const noop = (): void => undefined;
    const logger: Logger = {
        trace: noop,
        debug: noop,
        info: message => {
            if (throwOnReport) throw new Error("PRIVATE-logger-prose");
            lines.push(message);
        },
        warn: noop,
        error: noop,
        fatal: noop,
        child: () => logger
    };
    return logger;
}

test("the shared Socket.IO policy requires Engine.IO 4 and pins finite current-default deadlines", () => {
    assert.deepEqual(createSocketServerOptions(1_048_576), {
        allowEIO3: false,
        maxHttpBufferSize: 1_048_576,
        serveClient: false,
        pingTimeout: 20_000,
        pingInterval: 25_000,
        upgradeTimeout: 10_000,
        connectTimeout: 45_000
    });
    assert.deepEqual(SOCKET_POLICY_TIMEOUTS, {
        pingTimeout: 20_000,
        pingInterval: 25_000,
        upgradeTimeout: 10_000,
        connectTimeout: 45_000
    });
    assert.throws(() => createSocketServerOptions(0), /positive safe integer/);
    assert.throws(() => createSocketServerOptions(Number.MAX_SAFE_INTEGER + 1), /positive safe integer/);
});

test("the production creator applies the policy, including disabling the unused client bundle", () => {
    const server = createServer();
    const io = createPolicySocketServer(server, {
        listener: "primary",
        logger: capturingLogger([]),
        maxHttpBufferSize: 1_048_576
    });
    try {
        assert.equal(io.serveClient(), false);
        assert.deepEqual(
            {
                allowEIO3: io._opts.allowEIO3,
                maxHttpBufferSize: io._opts.maxHttpBufferSize,
                pingTimeout: io._opts.pingTimeout,
                pingInterval: io._opts.pingInterval,
                upgradeTimeout: io._opts.upgradeTimeout,
                connectTimeout: io._opts.connectTimeout
            },
            {
                allowEIO3: false,
                maxHttpBufferSize: 1_048_576,
                pingTimeout: 20_000,
                pingInterval: 25_000,
                upgradeTimeout: 10_000,
                connectTimeout: 45_000
            }
        );
    } finally {
        io.close();
    }
});

test("Socket.IO request admission allows native missing Origin and only matching browser origins", () => {
    const privateCanary = "PRIVATE_SOCKET_ORIGIN_CANARY_4ea9";
    const server = createServer();
    const io = createPolicySocketServer(server, {
        listener: "primary",
        logger: capturingLogger([]),
        maxHttpBufferSize: 1_048_576
    });
    const allowRequest = io._opts.allowRequest;
    assert.ok(allowRequest);

    const decide = (request: object): { error: string | null | undefined; allowed: boolean } => {
        let decision: { error: string | null | undefined; allowed: boolean } | undefined;
        allowRequest(request as IncomingMessage, (error, allowed) => {
            decision = { error, allowed };
        });
        assert.ok(decision, "the admission policy decides synchronously");
        return decision;
    };
    const rawRequest = (...rawHeaders: string[]): object => ({ rawHeaders, headers: {} });

    try {
        for (const request of [
            rawRequest("Host", "native.example:1234"),
            rawRequest("Host", "browser.example", "Origin", "http://browser.example"),
            rawRequest("hOsT", "BROWSER.example:8443", "oRiGiN", "https://browser.example:8443/"),
            {
                rawHeaders: [],
                headersDistinct: { host: ["[::1]:1234"], origin: ["http://[::1]:1234"] },
                headers: {}
            }
        ]) {
            assert.deepEqual(decide(request), { error: null, allowed: true });
        }

        for (const request of [
            rawRequest("Connection", "upgrade"),
            rawRequest("Host", "first.example", "Host", "first.example"),
            rawRequest("Host", "malformed host"),
            rawRequest("Host", "first.example", "Origin", "null"),
            rawRequest("Host", "first.example", "Origin", "ftp://first.example"),
            rawRequest("Host", "first.example", "Origin", "https://first.example/path"),
            rawRequest("Host", "first.example", "Origin", `https://${privateCanary}`),
            rawRequest("Host", "first.example:443", "Origin", "https://first.example"),
            rawRequest("Host", "first.example", "Origin", "https://first.example", "Origin", "https://first.example"),
            {
                rawHeaders: [],
                headersDistinct: { host: ["first.example", "first.example"] },
                headers: { host: "first.example" }
            },
            {
                rawHeaders: [],
                headersDistinct: {
                    host: ["first.example"],
                    origin: ["https://first.example", "https://first.example"]
                },
                headers: { host: "first.example", origin: "https://first.example" }
            }
        ]) {
            const decision = decide(request);
            assert.deepEqual(decision, { error: SOCKET_POLICY_REQUEST_REJECTION_MESSAGE, allowed: false });
            assert.equal(decision.error?.includes(privateCanary), false);
        }
    } finally {
        io.close();
    }
});

test("Socket.IO request rejection happens before capacity reservation", () => {
    const server = createServer();
    const io = createPolicySocketServer(server, {
        listener: "primary",
        logger: capturingLogger([]),
        maxHttpBufferSize: 1_048_576,
        maxConnections: 1
    });
    const allowRequest = io._opts.allowRequest;
    assert.ok(allowRequest);

    const decide = (rawHeaders: string[]): { error: string | null | undefined; allowed: boolean } => {
        let decision: { error: string | null | undefined; allowed: boolean } | undefined;
        allowRequest({ rawHeaders, headers: {} } as IncomingMessage, (error, allowed) => {
            decision = { error, allowed };
        });
        assert.ok(decision);
        return decision;
    };

    try {
        assert.deepEqual(decide(["Origin", "https://missing-host.example"]), {
            error: SOCKET_POLICY_REQUEST_REJECTION_MESSAGE,
            allowed: false
        });
        assert.deepEqual(decide(["Host", "native.example"]), { error: null, allowed: true });
        assert.deepEqual(decide(["Host", "native.example"]), {
            error: SOCKET_POLICY_CAPACITY_MESSAGE,
            allowed: false
        });
    } finally {
        io.close();
    }
});

test("shared Socket.IO connection admission caps live clients and releases slots", async () => {
    const privateCanary = "PRIVATE_SOCKET_CAPACITY_CANARY_71c9";
    const lines: string[] = [];
    const server = createServer();
    const io = createPolicySocketServer(server, {
        listener: "primary",
        logger: capturingLogger(lines),
        maxHttpBufferSize: 1_048_576,
        maxConnections: 1
    });
    let first: ClientSocket | undefined;
    let replacement: ClientSocket | undefined;
    let releaseHeldId: (() => void) | undefined;

    const startConnection = (baseUrl: string): { socket: ClientSocket; connected: Promise<void> } => {
        const socket = createSocketClient(baseUrl, {
            autoConnect: false,
            reconnection: false,
            timeout: 2_000,
            transports: ["websocket"]
        });
        const connected = new Promise<void>((resolve, reject) => {
            socket.once("connect", resolve);
            socket.once("connect_error", reject);
            socket.connect();
        });
        return { socket, connected };
    };

    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                server.off("error", reject);
                resolve();
            });
        });
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const baseUrl = `http://127.0.0.1:${address.port}`;

        const originalGenerateId = io.engine.generateId.bind(io.engine);
        let releaseFirstId!: () => void;
        let markFirstIdStarted!: () => void;
        const firstIdStarted = new Promise<void>(resolve => {
            markFirstIdStarted = resolve;
        });
        const holdFirstId = new Promise<void>(resolve => {
            releaseFirstId = resolve;
            releaseHeldId = resolve;
        });
        let shouldHoldId = true;
        io.engine.generateId = async request => {
            const id = await originalGenerateId(request);
            if (shouldHoldId) {
                shouldHoldId = false;
                markFirstIdStarted();
                await holdFirstId;
            }
            return id;
        };

        const firstEngineClose = new Promise<void>(resolve => {
            io.engine.once("connection", socket => socket.once("close", () => resolve()));
        });
        const firstAttempt = startConnection(baseUrl);
        first = firstAttempt.socket;
        await firstIdStarted;
        assert.equal(io.engine.clientsCount, 0, "the first handshake is reserved but not connected yet");

        const rejected = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&canary=${privateCanary}`);
        assert.equal(rejected.status, 403);
        assert.deepEqual(await rejected.json(), { code: 4, message: SOCKET_POLICY_CAPACITY_MESSAGE });
        releaseFirstId();
        await firstAttempt.connected;
        assert.equal(io.engine.clientsCount, 1, "the reserved first handshake becomes the live client");

        first.disconnect();
        await firstEngineClose;
        assert.equal(io.engine.clientsCount, 0, "closing a client releases its live slot");

        const replacementAttempt = startConnection(baseUrl);
        replacement = replacementAttempt.socket;
        await replacementAttempt.connected;
        assert.equal(replacement.connected, true, "a later client can use the released slot");
        assert.equal(JSON.stringify(lines).includes(privateCanary), false);
        assert.equal(SOCKET_POLICY_MAX_CONNECTIONS, 64, "production keeps the reviewed fixed cap");
    } finally {
        releaseHeldId?.();
        first?.disconnect();
        replacement?.disconnect();
        await new Promise<void>(resolve => io.close(() => resolve()));
    }
});

test("all three production listeners go through the shared policy-and-telemetry creator", () => {
    const source = ["composePrimaryHttpListener.ts", "composeTlsApiListener.ts", "composeTunnelApiListener.ts"]
        .map(file => fs.readFileSync(new URL(`../src/api/${file}`, import.meta.url), "utf8"))
        .join("\n");
    assert.equal(source.match(/createPolicySocketServer\(/g)?.length, 3);
    for (const listener of ["primary", "tls", "tunnel"] as const) {
        assert.match(source, new RegExp(`createPolicySocketServer\\([^)]*listener: "${listener}"`, "s"));
    }
    assert.doesNotMatch(source, /new SocketServer\s*\(/, "a listener bypasses the shared creator");
    assert.doesNotMatch(source, /allowEIO3/, "compatibility policy leaked back into the composition root");
});

test("enforced-policy telemetry uses fixed buckets, saturates, and never logs observed values", () => {
    const lines: string[] = [];
    const telemetry = new SocketPolicyTelemetry(
        "PRIVATE-listener-value" as SocketListenerName,
        capturingLogger(lines),
        { reportEvery: 2, countMax: 3 }
    );
    const privateHost = "private-host-canary.example";
    const privateOrigin = `https://${privateHost}/`;
    const privateQuery = "PRIVATE-query-canary";

    telemetry.observeAccepted({ host: privateHost, origin: privateOrigin }, 4);
    telemetry.observeRejected(
        { host: ["first.example", "second.example"], origin: ["https://first.example", "https://second.example"] },
        `/socket.io/?EIO=3&EIO=4&secret=${privateQuery}`
    );
    telemetry.observeAccepted({ host: "malformed host", origin: "null" }, 99);
    for (let index = 0; index < 100; index += 1) {
        telemetry.observeAccepted({ host: `unique-${index}.example`, origin: `https://unique-${index}.example/` }, 4);
    }

    assert.deepEqual(telemetry.snapshot(), {
        total: 3,
        outcomes: { accepted: 2, rejected: 1 },
        hosts: { missing: 0, valid: 1, malformed: 1, multiple: 1 },
        origins: {
            missing: 0,
            "same-host": 1,
            "different-host": 0,
            "host-unavailable": 0,
            malformed: 1,
            multiple: 1
        },
        eio: { "3": 0, "4": 1, missing: 0, other: 2 }
    });
    assert.equal(lines.length, 2, "only the first and each configured aggregate checkpoint are logged");
    for (const line of lines) {
        assert.match(line, /^socket policy observation; listener=unknown; mode=enforced;/);
        assert.equal(line.includes(privateHost), false);
        assert.equal(line.includes(privateOrigin), false);
        assert.equal(line.includes(privateQuery), false);
        assert.equal(line.includes("PRIVATE-listener-value"), false);
    }

    const copy = telemetry.snapshot();
    copy.hosts.valid = 999;
    assert.equal(telemetry.snapshot().hosts.valid, 1, "callers cannot mutate the retained fixed buckets");
});

test("engine hooks observe accepted and rejected handshakes without becoming an access gate", () => {
    const engine = new EventEmitter();
    const fakeIo = { engine } as unknown as SocketServer;
    const lines: string[] = [];
    const telemetry = attachSocketPolicyTelemetry(fakeIo, "tls", capturingLogger(lines, true));

    assert.doesNotThrow(() => {
        engine.emit("connection", {
            protocol: 3,
            request: { headers: { host: "localhost:1234", origin: "http://localhost:1234/" } }
        });
        engine.emit("connection_error", {
            req: {
                headers: { host: "localhost:1234" },
                url: "/socket.io/?EIO=4&transport=polling"
            }
        });
        engine.emit("connection", {
            get request() {
                throw new Error("PRIVATE-hostile-observation");
            }
        });
    }, "telemetry and logger failures must not alter connection handling");

    assert.deepEqual(telemetry.snapshot(), {
        total: 3,
        outcomes: { accepted: 2, rejected: 1 },
        hosts: { missing: 1, valid: 2, malformed: 0, multiple: 0 },
        origins: {
            missing: 2,
            "same-host": 1,
            "different-host": 0,
            "host-unavailable": 0,
            malformed: 0,
            multiple: 0
        },
        eio: { "3": 1, "4": 1, missing: 1, other: 0 }
    });
    assert.deepEqual(lines, [], "a hostile diagnostic logger is fully contained");
});

test("existing Engine.IO sessions reject missing or mismatched protocol revisions before upgrading", async () => {
    const server = createServer();
    const io = createPolicySocketServer(server, {
        listener: "primary",
        logger: capturingLogger([]),
        maxHttpBufferSize: 1_048_576
    });
    const sessions = new Map<string, { protocol: number; close(discard?: boolean): void }>();
    io.engine.on("connection", socket => sessions.set(socket.id, socket));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
        for (const revision of ["", "&EIO=3", "&EIO=invalid"]) {
            const handshake = await fetch(`${baseUrl}/socket.io/?transport=polling&EIO=4`);
            assert.equal(handshake.status, 200);
            const { sid } = JSON.parse((await handshake.text()).slice(1)) as { sid: string };
            const status = await new Promise<number>((resolve, reject) => {
                const req = request(`${baseUrl}/socket.io/?transport=websocket&sid=${sid}${revision}`, {
                    headers: {
                        Connection: "Upgrade",
                        Upgrade: "websocket",
                        "Sec-WebSocket-Version": "13",
                        "Sec-WebSocket-Key": Buffer.from("the sample nonce").toString("base64")
                    }
                });
                req.setTimeout(2_000, () => req.destroy(new Error("upgrade did not settle")));
                req.once("error", reject);
                req.once("response", response => {
                    response.resume();
                    resolve(response.statusCode!);
                });
                req.once("upgrade", (response, socket) => {
                    socket.destroy();
                    resolve(response.statusCode!);
                });
                req.end();
            });
            assert.equal(status, 400, `an EIO4 session must reject upgrade revision ${revision || "missing"}`);
            assert.equal(sessions.get(sid)?.protocol, 4);
            sessions.get(sid)?.close(true);
        }
        const client = createSocketClient(baseUrl, {
            autoConnect: false,
            reconnection: false,
            timeout: 2_000,
            transports: ["polling", "websocket"]
        });
        try {
            const connected = new Promise<void>((resolve, reject) => {
                client.once("connect", resolve);
                client.once("connect_error", reject);
            });
            client.connect();
            const engine = client.io.engine;
            const upgraded = new Promise<void>((resolve, reject) => {
                engine.once("upgrade", () => resolve());
                engine.once("upgradeError", reject);
            });
            await Promise.all([connected, upgraded]);
            assert.equal(engine.transport.name, "websocket", "normal protocol-4 upgrades still work");
        } finally {
            client.disconnect();
        }
    } finally {
        await new Promise<void>(resolve => io.close(() => resolve()));
    }
});
