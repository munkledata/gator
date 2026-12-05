import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
    FramedUdsTransport,
    HELPER_ACTIONS_BY_ROLE,
    PRIVATE_API_HANDSHAKE_TIMEOUT_MS,
    PrivateApiTransportError,
    type FramedUdsTransportOptions
} from "../src/private-api/PrivateApiTransport";
import { PrivateApiArtifactOwnership } from "../src/private-api/PrivateApiArtifactOwnership";
import { encodeFrame, FrameDecoder } from "../src/private-api/framing";
import { HELPER_PROTOCOL_VERSION, type HelperHandshake } from "@bluebubbles/protocol";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const canonicalTemporaryRoot = await fs.realpath(os.tmpdir());
const tick = (ms = 15) => new Promise(r => setTimeout(r, ms));
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>(resolvePromise => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

type CapturedLogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

class CapturingLogger implements Logger {
    readonly calls: { level: CapturedLogLevel; args: unknown[] }[] = [];

    constructor(private readonly throwingLevels: ReadonlySet<CapturedLogLevel> = new Set()) {}

    #record(level: CapturedLogLevel, msg: string, args: unknown[]): void {
        if (this.throwingLevels.has(level)) throw new Error("PRIVATE_THROWING_LOGGER_CANARY");
        this.calls.push({ level, args: [msg, ...args] });
    }

    trace(msg: string, ...args: unknown[]): void {
        this.#record("trace", msg, args);
    }
    debug(msg: string, ...args: unknown[]): void {
        this.#record("debug", msg, args);
    }
    info(msg: string, ...args: unknown[]): void {
        this.#record("info", msg, args);
    }
    warn(msg: string, ...args: unknown[]): void {
        this.#record("warn", msg, args);
    }
    error(msg: string, ...args: unknown[]): void {
        this.#record("error", msg, args);
    }
    fatal(msg: string, ...args: unknown[]): void {
        this.#record("fatal", msg, args);
    }
    child(_bindings: Record<string, unknown>): Logger {
        return this;
    }
}

function assertSafeLogCalls(logger: CapturingLogger, privateCanaries: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the canary must traverse at least one retained log path");
    for (const call of logger.calls) {
        assert.equal(call.args.length, 1, `${call.level} must receive exactly one reviewed argument`);
        assert.equal(typeof call.args[0], "string", `${call.level} must receive a reviewed string`);
    }
    const text = logger.calls.map(call => String(call.args[0])).join("\n");
    for (const canary of privateCanaries) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
    return text;
}

function sockPath(): string {
    return path.join(
        canonicalTemporaryRoot,
        `bbd-uds-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.sock`
    );
}

function temporaryFixtureDirectory(): Promise<string> {
    // Keep Unix-domain socket paths below macOS's small sockaddr_un limit.
    return fs.mkdtemp(path.join(canonicalTemporaryRoot, "bt-"));
}

type ArtifactOwnershipCall = "prepareForStart" | "publishSocketOwnership" | "removeOwnedArtifacts";

type TransportFixtureOptions = Omit<FramedUdsTransportOptions, "artifactOwnership" | "expectedProcess"> & {
    expectedProcess?: HelperHandshake["process"];
    handshakeFilePath?: string;
    onArtifactOwnershipCall?: (call: ArtifactOwnershipCall) => void;
    /** Keep the production helper action list instead of admitting every action. */
    useProductionActionList?: boolean;
};

const fixtureOwnershipRoots = new Set<string>();

class ObservedArtifactOwnership extends PrivateApiArtifactOwnership {
    constructor(
        options: ConstructorParameters<typeof PrivateApiArtifactOwnership>[0],
        private readonly onCall: ((call: ArtifactOwnershipCall) => void) | undefined
    ) {
        super(options);
    }

    override prepareForStart(): Promise<void> {
        this.onCall?.("prepareForStart");
        return super.prepareForStart();
    }

    override publishSocketOwnership(): void {
        this.onCall?.("publishSocketOwnership");
        super.publishSocketOwnership();
    }

    override removeOwnedArtifacts(): void {
        this.onCall?.("removeOwnedArtifacts");
        super.removeOwnedArtifacts();
    }
}

function createTransportFixture(options: TransportFixtureOptions): FramedUdsTransport {
    const ownershipRoot = `${options.socketPath}.ownership`;
    fixtureOwnershipRoots.add(ownershipRoot);
    const {
        expectedProcess = "messages",
        handshakeFilePath = path.join(ownershipRoot, "handshake.json"),
        onArtifactOwnershipCall,
        useProductionActionList = false,
        ...transportOptions
    } = options;
    return new FramedUdsTransport({
        ...transportOptions,
        // Most tests here exercise the transport itself with made-up action names, so they admit
        // every action. The tests of the helper action list keep the production list.
        isActionAllowed: useProductionActionList ? undefined : () => true,
        expectedProcess,
        artifactOwnership: new ObservedArtifactOwnership(
            {
                receiptRoot: ownershipRoot,
                role: "messages",
                socketPath: options.socketPath,
                handshakeFilePath
            },
            onArtifactOwnershipCall
        )
    });
}

after(async () => {
    for (const ownershipRoot of fixtureOwnershipRoots) {
        await fs.rm(ownershipRoot, { recursive: true, force: true });
    }
});

/** A fake injected dylib: connects, handshakes, and lets the test script its replies. */
function fakeDylib(
    socketPath: string,
    secret: string,
    onRequest: (msg: Record<string, unknown>, reply: (resp: unknown) => void) => void,
    process: HelperHandshake["process"] = "messages"
): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const sock = net.connect(socketPath, () => {
            sock.write(encodeFrame({ protocolVersion: HELPER_PROTOCOL_VERSION, secret, process }));
        });
        const decoder = new FrameDecoder();
        sock.on("data", chunk => {
            for (const m of decoder.push(chunk)) {
                const msg = m as Record<string, unknown>;
                if (msg["event"] === "handshake-ok") {
                    resolve(sock);
                    continue;
                }
                onRequest(msg, resp => sock.write(encodeFrame(resp)));
            }
        });
        sock.on("error", reject);
    });
}

function connectRawClient(socketPath: string): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.connect(socketPath);
        const onError = (error: Error): void => reject(error);
        socket.once("error", onError);
        socket.once("connect", () => {
            socket.off("error", onError);
            socket.on("error", () => undefined);
            resolve(socket);
        });
    });
}

test("start is single-flight while starting and ready, then permits a same-instance restart after stop", async () => {
    const tempDir = await temporaryFixtureDirectory();
    const socketPath = path.join(tempDir, "private-api.sock");
    const handshakeFilePath = path.join(tempDir, "handshake.json");
    const logger = new CapturingLogger();
    const mutableFs = fs as { chmod: typeof fs.chmod };
    const originalChmod = mutableFs.chmod;
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    const ownershipCalls: ArtifactOwnershipCall[] = [];
    let socketChmods = 0;
    let serverCreations = 0;

    mutableFs.chmod = (async (...args: Parameters<typeof fs.chmod>) => {
        if (args[0] === socketPath) socketChmods++;
        return originalChmod(...args);
    }) as typeof fs.chmod;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) => {
        serverCreations++;
        return originalCreateServer(listener);
    }) as typeof net.createServer;

    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        handshakeFilePath,
        logger,
        onArtifactOwnershipCall: call => ownershipCalls.push(call)
    });
    let admitted: Promise<void> | undefined;

    try {
        admitted = transport.start();
        assert.equal(transport.start(), admitted, "an overlapping start joins the published lease");
        await admitted;
        assert.equal(transport.start(), admitted, "a ready transport keeps the same successful lease");
        assert.equal(serverCreations, 1);
        assert.equal(socketChmods, 1);
        assert.deepEqual(ownershipCalls, ["prepareForStart", "publishSocketOwnership"]);
        assert.deepEqual(
            logger.calls.map(call => call.args[0]),
            ["private-api transport listening"]
        );
        await assert.rejects(
            fs.stat(handshakeFilePath),
            error => (error as NodeJS.ErrnoException).code === "ENOENT",
            "no rendezvous file is published"
        );

        await transport.stop();
        await assert.rejects(
            fs.stat(socketPath),
            error => (error as NodeJS.ErrnoException).code === "ENOENT",
            "the stop removes Gator's own socket"
        );
        assert.deepEqual(ownershipCalls, ["prepareForStart", "publishSocketOwnership", "removeOwnedArtifacts"]);
        admitted = transport.start();
        assert.equal(transport.start(), admitted, "the restarted physical attempt is also single-flight");
        await admitted;
        assert.equal(serverCreations, 2);
        assert.equal(socketChmods, 2);
        assert.deepEqual(ownershipCalls, [
            "prepareForStart",
            "publishSocketOwnership",
            "removeOwnedArtifacts",
            "prepareForStart",
            "publishSocketOwnership"
        ]);
        assert.deepEqual(
            logger.calls.map(call => call.args[0]),
            ["private-api transport listening", "private-api transport listening"]
        );
    } finally {
        await admitted?.catch(() => undefined);
        await transport.stop().catch(() => undefined);
        mutableFs.chmod = originalChmod;
        mutableNet.createServer = originalCreateServer;
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("a failed pre-ownership start closes its server and permits one clean retry", async () => {
    const tempDir = await temporaryFixtureDirectory();
    const socketPath = path.join(tempDir, "private-api.sock");
    const chmodFailure = new Error("PRIVATE_START_CHMOD_FAILURE_CANARY");
    const mutableFs = fs as { chmod: typeof fs.chmod };
    const originalChmod = mutableFs.chmod;
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    const servers: net.Server[] = [];
    let rejectFirstChmod = true;

    mutableFs.chmod = (async (...args: Parameters<typeof fs.chmod>) => {
        if (args[0] === socketPath && rejectFirstChmod) {
            rejectFirstChmod = false;
            throw chmodFailure;
        }
        return originalChmod(...args);
    }) as typeof fs.chmod;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) => {
        const server = originalCreateServer(listener);
        servers.push(server);
        return server;
    }) as typeof net.createServer;

    const transport = createTransportFixture({ socketPath, secret: "s", logger: silent });
    let admitted: Promise<void> | undefined;

    try {
        admitted = transport.start();
        await assert.rejects(admitted, error => error === chmodFailure);
        assert.equal(servers.length, 1);
        assert.equal(servers[0]!.listening, false, "the failed candidate server is closed");
        await assert.rejects(fs.stat(socketPath), error => (error as NodeJS.ErrnoException).code === "ENOENT");

        admitted = transport.start();
        assert.equal(transport.start(), admitted, "retry publishes one replacement lease");
        await admitted;
        assert.equal(servers.length, 2);
        assert.equal(servers[1]!.listening, true);
        assert.equal((await fs.stat(socketPath)).mode & 0o777, 0o600);
    } finally {
        await admitted?.catch(() => undefined);
        await transport.stop().catch(() => undefined);
        mutableFs.chmod = originalChmod;
        mutableNet.createServer = originalCreateServer;
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("stop cancels a start during pre-bind ownership preparation and permits one fresh start", async () => {
    const tempDir = await temporaryFixtureDirectory();
    const socketPath = path.join(tempDir, "private-api.sock");
    const handshakeFilePath = path.join(tempDir, "handshake.json");
    const enteredPreparation = deferredVoid();
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    let cancelFirstPreparation = true;
    let serverCreations = 0;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) => {
        serverCreations++;
        return originalCreateServer(listener);
    }) as typeof net.createServer;

    let stopping: Promise<void> | undefined;
    let transport!: FramedUdsTransport;
    transport = createTransportFixture({
        socketPath,
        secret: "s",
        handshakeFilePath,
        logger: silent,
        onArtifactOwnershipCall: call => {
            if (call !== "prepareForStart" || !cancelFirstPreparation) return;
            cancelFirstPreparation = false;
            stopping = transport.stop();
            enteredPreparation.resolve();
        }
    });
    let starting: Promise<void> | undefined;
    let restarted: Promise<void> | undefined;

    try {
        starting = transport.start();
        await enteredPreparation.promise;
        assert.ok(stopping, "the ownership seam requested stop during preparation");
        assert.equal(transport.stop(), stopping, "consecutive stop calls share one cleanup lease");
        await assert.rejects(
            starting,
            error =>
                error instanceof Error &&
                error.message === "private-api transport startup was cancelled because the transport is stopping"
        );
        await stopping;
        assert.equal(serverCreations, 0, "cancelled pre-bind startup never creates a server");
        for (const target of [socketPath, handshakeFilePath]) {
            await assert.rejects(fs.stat(target), error => (error as NodeJS.ErrnoException).code === "ENOENT");
        }
        await nextTurn();
        assert.equal(serverCreations, 0, "no stale startup can publish after stop settles");

        restarted = transport.start();
        assert.equal(transport.start(), restarted, "the post-stop generation remains single-flight");
        await restarted;
        assert.equal(serverCreations, 1);
        assert.equal((await fs.stat(socketPath)).mode & 0o777, 0o600);
        await assert.rejects(fs.stat(handshakeFilePath), error => (error as NodeJS.ErrnoException).code === "ENOENT");
    } finally {
        await starting?.catch(() => undefined);
        await stopping?.catch(() => undefined);
        await restarted?.catch(() => undefined);
        await transport.stop().catch(() => undefined);
        mutableNet.createServer = originalCreateServer;
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("a start requested during exact stop cleanup queues once and owns the replacement socket", async () => {
    const tempDir = await temporaryFixtureDirectory();
    const socketPath = path.join(tempDir, "private-api.sock");
    const handshakeFilePath = path.join(tempDir, "handshake.json");
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    let serverCreations = 0;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) => {
        serverCreations++;
        return originalCreateServer(listener);
    }) as typeof net.createServer;

    const enteredStopRemoval = deferredVoid();
    let queueFirstRestart = true;
    let stopping: Promise<void> | undefined;
    let restarted: Promise<void> | undefined;
    let duplicateRestart: Promise<void> | undefined;
    let serverCreationsWhenRestartQueued: number | undefined;
    let transport!: FramedUdsTransport;
    transport = createTransportFixture({
        socketPath,
        secret: "s",
        handshakeFilePath,
        logger: silent,
        onArtifactOwnershipCall: call => {
            if (call !== "removeOwnedArtifacts" || !queueFirstRestart) return;
            queueFirstRestart = false;
            restarted = transport.start();
            duplicateRestart = transport.start();
            serverCreationsWhenRestartQueued = serverCreations;
            enteredStopRemoval.resolve();
        }
    });

    try {
        await transport.start();
        assert.equal(serverCreations, 1);
        stopping = transport.stop();
        await enteredStopRemoval.promise;
        assert.ok(restarted, "the ownership seam requested a restart during exact cleanup");
        assert.equal(duplicateRestart, restarted, "starts requested behind one stop share one lease");
        assert.equal(
            serverCreationsWhenRestartQueued,
            1,
            "the queued restart cannot bind from inside the old generation's exact cleanup"
        );

        await stopping;
        await restarted;
        assert.equal(serverCreations, 2, "exactly one replacement server is created");
        assert.equal((await fs.stat(socketPath)).mode & 0o777, 0o600);
        await assert.rejects(fs.stat(handshakeFilePath), error => (error as NodeJS.ErrnoException).code === "ENOENT");
        await nextTurn();
        assert.equal((await fs.stat(socketPath)).isSocket(), true, "stale cleanup cannot unlink the replacement");

        const finalStop = transport.stop();
        assert.equal(transport.stop(), finalStop, "final cleanup is also single-flight");
        await finalStop;
        for (const target of [socketPath, handshakeFilePath]) {
            await assert.rejects(fs.stat(target), error => (error as NodeJS.ErrnoException).code === "ENOENT");
        }
    } finally {
        await stopping?.catch(() => undefined);
        await restarted?.catch(() => undefined);
        await transport.stop().catch(() => undefined);
        mutableNet.createServer = originalCreateServer;
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("post-bind start-stop-start-stop cancels both starts and leaves one clean restart generation", async () => {
    const tempDir = await temporaryFixtureDirectory();
    const socketPath = path.join(tempDir, "private-api.sock");
    const handshakeFilePath = path.join(tempDir, "handshake.json");
    const enteredChmod = deferredVoid();
    const releaseChmod = deferredVoid();
    const mutableFs = fs as { chmod: typeof fs.chmod };
    const originalChmod = mutableFs.chmod;
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    const logger = new CapturingLogger();
    let holdFirstChmod = true;
    let serverCreations = 0;

    mutableFs.chmod = (async (...args: Parameters<typeof fs.chmod>) => {
        if (args[0] === socketPath && holdFirstChmod) {
            holdFirstChmod = false;
            enteredChmod.resolve();
            await releaseChmod.promise;
        }
        return originalChmod(...args);
    }) as typeof fs.chmod;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) => {
        serverCreations++;
        return originalCreateServer(listener);
    }) as typeof net.createServer;

    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        handshakeFilePath,
        logger
    });
    let startA: Promise<void> | undefined;
    let stopB: Promise<void> | undefined;
    let startC: Promise<void> | undefined;
    let stopD: Promise<void> | undefined;
    let finalStart: Promise<void> | undefined;
    let finalClient: net.Socket | undefined;

    try {
        startA = transport.start();
        await enteredChmod.promise;

        stopB = transport.stop();
        assert.equal(transport.stop(), stopB, "the first stop publishes before synchronous client cleanup");
        startC = transport.start();
        assert.equal(transport.start(), startC, "the queued replacement start is exact");
        stopD = transport.stop();
        assert.equal(transport.stop(), stopD, "the final stop coalesces after cancelling the queued start");

        assert.equal(serverCreations, 1, "the queued cancelled start cannot create another server");

        releaseChmod.resolve();
        const cancelled = (error: unknown): boolean =>
            error instanceof Error &&
            error.message === "private-api transport startup was cancelled because the transport is stopping";
        await assert.rejects(startA, cancelled);
        await stopB;
        await assert.rejects(startC, cancelled);
        await stopD;
        assert.equal(serverCreations, 1);
        assert.deepEqual(logger.calls, [], "cancelled generations do not publish success logs");
        for (const target of [socketPath, handshakeFilePath]) {
            await assert.rejects(fs.stat(target), error => (error as NodeJS.ErrnoException).code === "ENOENT");
        }
        await nextTurn();
        assert.equal(serverCreations, 1, "no cancelled generation publishes after final stop");

        finalStart = transport.start();
        assert.equal(transport.start(), finalStart);
        await finalStart;
        assert.equal(serverCreations, 2, "a fresh explicit generation remains usable");
        assert.equal((await fs.stat(socketPath)).isSocket(), true);
        await assert.rejects(fs.stat(handshakeFilePath), error => (error as NodeJS.ErrnoException).code === "ENOENT");
        finalClient = await fakeDylib(socketPath, "s", (message, reply) => {
            reply({ transactionId: message["transactionId"], identifier: "fresh-generation-ok" });
        });
        assert.equal((await transport.send({ action: "fresh-generation" })).identifier, "fresh-generation-ok");
    } finally {
        releaseChmod.resolve();
        finalClient?.destroy();
        await startA?.catch(() => undefined);
        await stopB?.catch(() => undefined);
        await startC?.catch(() => undefined);
        await stopD?.catch(() => undefined);
        await finalStart?.catch(() => undefined);
        await transport.stop().catch(() => undefined);
        mutableFs.chmod = originalChmod;
        mutableNet.createServer = originalCreateServer;
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("transport success logs exclude socket, handshake, request, response, and credential canaries", async () => {
    const privateCanary = "PRIVATE_TRANSPORT_SUCCESS_42f9";
    const tempDir = await temporaryFixtureDirectory();
    const socketPath = sockPath();
    const handshakeFilePath = path.join(tempDir, `handshake-${privateCanary}.json`);
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: privateCanary,
        handshakeFilePath,
        logger
    });
    let client: net.Socket | undefined;
    let stopped = false;
    let receivedRequest: Record<string, unknown> | undefined;

    try {
        await transport.start();
        // The secret is never written to disk: the launcher hands it to the helper directly.
        await assert.rejects(fs.stat(handshakeFilePath), error => (error as NodeJS.ErrnoException).code === "ENOENT");
        assert.equal((await fs.stat(tempDir)).mode & 0o777, 0o700);

        client = await fakeDylib(socketPath, privateCanary, (message, reply) => {
            receivedRequest = message;
            reply({ transactionId: message["transactionId"], identifier: privateCanary });
        });
        const response = await transport.send({
            action: `private-action-${privateCanary}`,
            data: { recipient: privateCanary, message: privateCanary }
        });
        assert.equal(response.identifier, privateCanary);
        assert.match(JSON.stringify(receivedRequest), new RegExp(privateCanary));

        const logs = assertSafeLogCalls(logger, [privateCanary, socketPath, handshakeFilePath]);
        assert.deepEqual(logs.split("\n"), ["private-api transport listening", "private-api helper authenticated"]);

        client.destroy();
        await transport.stop();
        stopped = true;
    } finally {
        client?.destroy();
        if (!stopped) await transport.stop().catch(() => undefined);
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("no rendezvous file is written and in-memory handshake auth still holds", async () => {
    const tempDir = await temporaryFixtureDirectory();
    const socketPath = path.join(tempDir, "private-api.sock");
    const handshakeFilePath = path.join(tempDir, "handshake.json");
    const secret = "PRIVATE_IN_MEMORY_HANDSHAKE_SECRET";
    const transport = createTransportFixture({
        socketPath,
        secret,
        handshakeFilePath,
        logger: silent
    });
    let rejected: net.Socket | undefined;
    let admitted: net.Socket | undefined;

    try {
        await transport.start();
        await assert.rejects(fs.stat(handshakeFilePath), error => (error as NodeJS.ErrnoException).code === "ENOENT");

        rejected = await connectRawClient(socketPath);
        const rejectedClosed = new Promise<void>(resolve => rejected!.once("close", () => resolve()));
        rejected.write(encodeFrame({ protocolVersion: HELPER_PROTOCOL_VERSION, secret: "wrong", process: "messages" }));
        await rejectedClosed;
        assert.equal(transport.isConnected(), false);

        admitted = await fakeDylib(socketPath, secret, () => undefined);
        assert.equal(transport.isConnected(), true);
    } finally {
        rejected?.destroy();
        admitted?.destroy();
        await transport.stop().catch(() => undefined);
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("transport runtime failure logs omit handshake, framing, socket-error, and path prose", async () => {
    const privateCanary = "PRIVATE_TRANSPORT_FAILURE_93ce";
    const tempDir = await temporaryFixtureDirectory();
    const handshakeFilePath = path.join(tempDir, `handshake-${privateCanary}.json`);

    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const acceptedSockets: net.Socket[] = [];
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) =>
        originalCreateServer(socket => {
            acceptedSockets.push(socket);
            listener(socket);
        })) as typeof net.createServer;

    const transport = createTransportFixture({
        socketPath,
        secret: `correct-${privateCanary}`,
        handshakeFilePath,
        logger
    });
    const clients: net.Socket[] = [];
    let stopped = false;

    try {
        try {
            await transport.start();
        } finally {
            mutableNet.createServer = originalCreateServer;
        }

        const badHandshake = net.connect(socketPath);
        clients.push(badHandshake);
        badHandshake.on("error", () => undefined);
        await new Promise<void>(resolve => badHandshake.once("connect", resolve));
        badHandshake.write(
            encodeFrame({
                protocolVersion: HELPER_PROTOCOL_VERSION,
                secret: `wrong-${privateCanary}`,
                process: privateCanary
            })
        );
        await new Promise<void>(resolve => badHandshake.once("close", () => resolve()));

        const socketFaultClient = net.connect(socketPath);
        clients.push(socketFaultClient);
        socketFaultClient.on("error", () => undefined);
        await new Promise<void>(resolve => socketFaultClient.once("connect", resolve));
        await tick();
        const serverSocket = acceptedSockets.at(-1);
        assert.ok(serverSocket, "the real accepted socket must reach the registered error handler");
        const socketError = new Error(privateCanary) as Error & { code: string; endpoint: string };
        socketError.code = "ECONNRESET";
        socketError.endpoint = privateCanary;
        serverSocket.emit("error", socketError);
        await tick();
        socketFaultClient.destroy();
        await tick();

        const framingClient = net.connect(socketPath);
        clients.push(framingClient);
        framingClient.on("error", () => undefined);
        await new Promise<void>(resolve => framingClient.once("connect", resolve));
        const oversizedHeader = Buffer.alloc(4);
        oversizedHeader.writeUInt32LE(0xffff_ffff, 0);
        framingClient.write(Buffer.concat([oversizedHeader, Buffer.from(privateCanary)]));
        await new Promise<void>(resolve => framingClient.once("close", () => resolve()));

        const logs = assertSafeLogCalls(logger, [privateCanary, socketPath, handshakeFilePath, tempDir]);
        assert.equal(logger.calls.length, 4, "every retained failure-family log must be exercised exactly once");
        assert.match(logs, /^private-api transport listening/m);
        assert.match(logs, /private-api helper handshake rejected/);
        assert.match(logs, /private-api client socket error; code=ECONNRESET/);
        assert.match(logs, /private-api client framing rejected; details=omitted/);

        await transport.stop();
        stopped = true;
    } finally {
        mutableNet.createServer = originalCreateServer;
        for (const client of clients) client.destroy();
        if (!stopped) {
            await transport.stop().catch(() => undefined);
        }
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("a planted handshake-file symlink is never followed, written, or removed", async () => {
    const tempDir = await temporaryFixtureDirectory();
    const outside = path.join(tempDir, "outside-canary.json");
    const handshakeFilePath = path.join(tempDir, "handshake.json");
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: "PRIVATE_HANDSHAKE_SECRET_CANARY",
        handshakeFilePath,
        logger
    });
    try {
        await fs.writeFile(outside, "DO-NOT-OVERWRITE");
        await fs.symlink(outside, handshakeFilePath);

        // Gator no longer writes or reads this file, so the transport starts normally and leaves
        // both the link and its target untouched.
        await transport.start();
        await transport.stop();

        assert.equal(await fs.readFile(outside, "utf8"), "DO-NOT-OVERWRITE");
        assert.equal((await fs.lstat(handshakeFilePath)).isSymbolicLink(), true);
        assertSafeLogCalls(logger, ["PRIVATE_HANDSHAKE_SECRET_CANARY", socketPath, handshakeFilePath]);
    } finally {
        await transport.stop().catch(() => undefined);
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test("handshake + send + real GUID ack over a Unix-domain socket", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({ socketPath, secret: "s3cr3t", logger: silent });
    await transport.start();
    const client = await fakeDylib(socketPath, "s3cr3t", (msg, reply) => {
        if (msg["action"] === "send-message") reply({ transactionId: msg["transactionId"], identifier: "GUID-123" });
    });
    await tick();
    assert.equal(transport.isConnected(), true);
    const res = await transport.send({ action: "send-message", data: { chatGuid: "c", message: "hi" } });
    assert.equal(res.identifier, "GUID-123");
    client.destroy();
    await transport.stop();
});

test("send rejects malformed transport envelopes before dispatch", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({ socketPath, secret: "s", logger: silent });
    const receivedActions: string[] = [];
    let client: net.Socket | undefined;

    try {
        await transport.start();
        client = await fakeDylib(socketPath, "s", (message, reply) => {
            receivedActions.push(String(message["action"]));
            reply({ transactionId: message["transactionId"], identifier: "valid-after-malformed" });
        });

        const malformedRequests: unknown[] = [
            null,
            {},
            { action: "" },
            { action: " leading-space" },
            { action: "x".repeat(129) },
            { action: "array-data", data: [] },
            { action: "null-data", data: null }
        ];
        for (const request of malformedRequests) {
            const error = await transport.send(request as Parameters<FramedUdsTransport["send"]>[0]).then(
                () => undefined,
                reason => reason
            );
            assert.ok(error instanceof PrivateApiTransportError);
            assert.equal(error.dispatchState, "not_dispatched");
            assert.equal(error.message, "the private API request was not dispatched because its envelope is invalid");
        }
        assert.deepEqual(receivedActions, [], "invalid envelopes never reach the helper");

        assert.equal((await transport.send({ action: "valid-after-malformed" })).identifier, "valid-after-malformed");
        assert.deepEqual(receivedActions, ["valid-after-malformed"]);
    } finally {
        client?.destroy();
        await transport.stop().catch(() => undefined);
    }
});

const ACTION_REFUSED_MESSAGE =
    "the private API request was not dispatched because this helper does not accept that action";

test("the Messages helper socket never writes a broad action, even to an authenticated helper", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger: silent,
        useProductionActionList: true
    });
    const receivedActions: string[] = [];
    let client: net.Socket | undefined;

    try {
        await transport.start();
        client = await fakeDylib(socketPath, "s", (message, reply) => {
            receivedActions.push(String(message["action"]));
            reply({ transactionId: message["transactionId"], identifier: "ok" });
        });

        // The pinned helper still runs these older broad actions. None of them may be sent.
        for (const action of [
            "send-message",
            "send-multipart",
            "delete-chat",
            "delete-message",
            "edit-message",
            "unsend-message",
            "set-display-name",
            "search-messages",
            "refresh-findmy-friends"
        ]) {
            const error = await transport.send({ action, data: {} }).then(
                () => undefined,
                reason => reason
            );
            assert.ok(error instanceof PrivateApiTransportError, `${action} must be refused`);
            assert.equal(error.dispatchState, "not_dispatched");
            assert.equal(error.message, ACTION_REFUSED_MESSAGE);
        }

        assert.equal((await transport.send({ action: "check-imessage-availability" })).identifier, "ok");
        assert.deepEqual(receivedActions, ["check-imessage-availability"], "only the narrow action reached the helper");
    } finally {
        client?.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("the FaceTime helper socket refuses actions that are not on the FaceTime list", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        expectedProcess: "facetime",
        logger: silent,
        useProductionActionList: true
    });
    const receivedActions: string[] = [];
    let client: net.Socket | undefined;

    try {
        await transport.start();
        client = await fakeDylib(
            socketPath,
            "s",
            (message, reply) => {
                receivedActions.push(String(message["action"]));
                reply({ transactionId: message["transactionId"], identifier: "ok" });
            },
            "facetime"
        );

        const error = await transport.send({ action: "send-narrow-plain-message" }).then(
            () => undefined,
            reason => reason
        );
        assert.ok(error instanceof PrivateApiTransportError, "a Messages action must be refused");
        assert.equal(error.dispatchState, "not_dispatched");
        assert.equal(error.message, ACTION_REFUSED_MESSAGE);

        assert.equal((await transport.send({ action: "create-narrow-facetime-link" })).identifier, "ok");
        assert.deepEqual(receivedActions, ["create-narrow-facetime-link"]);
    } finally {
        client?.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("the helper allowlist matches the narrow senders", async () => {
    const sorted = (actions: Iterable<string>): string[] => [...actions].sort();
    assert.deepEqual(
        sorted(HELPER_ACTIONS_BY_ROLE.messages),
        sorted([
            "check-imessage-availability",
            "get-account-info",
            "modify-active-alias",
            "mark-chat-read",
            "mark-chat-unread",
            "start-typing",
            "stop-typing",
            "send-narrow-plain-message",
            "send-narrow-formatted-message",
            "send-narrow-effect",
            "send-narrow-mention",
            "send-narrow-reply",
            "send-narrow-reaction",
            "send-narrow-contact",
            "send-narrow-location",
            "send-attachment",
            "create-chat",
            "edit-narrow-message",
            "unsend-narrow-message",
            "delete-narrow-whole-message",
            "rename-narrow-group",
            "set-narrow-group-photo",
            "remove-narrow-group-photo",
            "add-narrow-group-participant",
            "remove-narrow-group-participant",
            "leave-narrow-group",
            // FP-006, each sent only while its server switch is on.
            "send-narrow-tapback",
            "send-narrow-part-reply",
            "edit-narrow-group-message",
            "unsend-narrow-group-message",
            "send-narrow-group-effect",
            "send-narrow-group-formatted-message",
            "mark-narrow-group-read",
            "mark-narrow-group-unread",
            "send-narrow-group-contact",
            "send-narrow-group-location",
            "send-narrow-attachments",
            "send-narrow-subject-message",
            "clear-narrow-group-name",
            "create-narrow-imessage-group"
        ])
    );
    assert.deepEqual(
        sorted(HELPER_ACTIONS_BY_ROLE.facetime),
        sorted([
            "create-narrow-facetime-link",
            "start-narrow-facetime-call",
            "answer-narrow-facetime-call",
            "leave-narrow-facetime-call"
        ])
    );

    // Read every action name the narrow senders can send straight from their source files. If a
    // real sender is missing from the list, the list is wrong: fix the list, never the sender.
    const senderDirectory = new URL("../src/private-api/", import.meta.url);
    const actionsSentBy = async (filePrefix: string): Promise<Set<string>> => {
        const actions = new Set<string>();
        for (const file of await fs.readdir(senderDirectory)) {
            if (!file.startsWith(filePrefix) || !file.endsWith(".ts")) continue;
            const source = await fs.readFile(new URL(file, senderDirectory), "utf8");
            for (const pattern of [
                /action:\s*"([^"]+)"/g, // action: "send-narrow-reply"
                /const\s+\w+_ACTION\s*=\s*"([^"]+)"/g, // const ALIAS_ACTION = "modify-active-alias"
                /"([^"]*-narrow-[^"]*)"/g, // action: set ? "set-narrow-group-photo" : "remove-narrow-group-photo"
                /"(start-typing|stop-typing|mark-chat-read|mark-chat-unread)"/g
            ]) {
                for (const match of source.matchAll(pattern)) actions.add(match[1]!);
            }
        }
        return actions;
    };
    // Exactly equal: a missing action would break its sender, and an extra one would let through an
    // action that nothing in Gator needs.
    assert.deepEqual(sorted(await actionsSentBy("IMessage")), sorted(HELPER_ACTIONS_BY_ROLE.messages));
    assert.deepEqual(sorted(await actionsSentBy("FaceTime")), sorted(HELPER_ACTIONS_BY_ROLE.facetime));

    // No production file may switch the allowlist off; only PrivateApiTransport.ts names the option.
    const sourceDirectory = new URL("../src/", import.meta.url);
    for (const file of await fs.readdir(sourceDirectory, { recursive: true })) {
        if (!file.endsWith(".ts") || file === path.join("private-api", "PrivateApiTransport.ts")) continue;
        const source = await fs.readFile(new URL(file, sourceDirectory), "utf8");
        assert.equal(source.includes("isActionAllowed"), false, `${file} must not change the helper allowlist`);
    }
});

test("surfaces top-level reply siblings via `extra` (helper replies like { transactionId, available })", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({ socketPath, secret: "s3cr3t", logger: silent });
    await transport.start();
    const client = await fakeDylib(socketPath, "s3cr3t", (msg, reply) => {
        if (msg["action"] === "check-imessage-availability")
            reply({ transactionId: msg["transactionId"], available: true });
    });
    await tick();
    const res = await transport.send({
        action: "check-imessage-availability",
        data: { address: "user@example.com", aliasType: "email" }
    });
    assert.deepEqual(res.extra, { available: true });
    assert.equal(res.error, undefined);
    client.destroy();
    await transport.stop();
});

test("malformed helper replies fail closed and release pending capacity", async () => {
    const privateCanary = "PRIVATE_MALFORMED_REPLY_CANARY_8a4e";
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger,
        defaultTimeoutMs: 1_000,
        maxPendingTransactions: 1
    });
    const malformedReplies = new Map<string, Record<string, unknown>>([
        ["malformed-data-array", { data: [privateCanary] }],
        ["malformed-data-null", { data: null }],
        ["malformed-error-object", { error: { detail: privateCanary } }],
        ["malformed-identifier-number", { identifier: 17, detail: privateCanary }]
    ]);
    let client: net.Socket | undefined;

    try {
        await transport.start();
        client = await fakeDylib(socketPath, "s", (message, reply) => {
            const action = String(message["action"]);
            const transactionId = message["transactionId"];
            const malformed = malformedReplies.get(action);
            if (malformed) {
                reply({ transactionId, ...malformed });
                return;
            }
            if (action === "valid-guid") {
                reply({ transactionId, identifier: "GUID-AFTER-MALFORMED" });
                return;
            }
            if (action === "valid-extra") reply({ transactionId, available: true });
        });

        for (const action of malformedReplies.keys()) {
            const replyError = await transport.send({ action }).then(
                () => undefined,
                error => error
            );
            assert.ok(replyError instanceof PrivateApiTransportError, `${action} must reject its request`);
            assert.equal(replyError.dispatchState, "outcome_unknown");
            assert.equal(replyError.message, "helper returned an invalid reply; request outcome is unknown");
            assert.equal(replyError.cause, undefined);
            assert.equal(String(replyError).includes(privateCanary), false);
            assert.equal(transport.isConnected(), true, `${action} must not disconnect the authenticated helper`);
        }

        const guid = await transport.send({ action: "valid-guid" });
        assert.equal(guid.identifier, "GUID-AFTER-MALFORMED");
        const availability = await transport.send({ action: "valid-extra" });
        assert.deepEqual(availability.extra, { available: true });

        const logs = assertSafeLogCalls(logger, [privateCanary, socketPath]);
        assert.deepEqual(logs.split("\n"), ["private-api transport listening", "private-api helper authenticated"]);
    } finally {
        client?.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("classifies pushed-event envelopes before invoking handlers", async () => {
    const privateCanary = "PRIVATE_EVENT_DATA_CANARY_591c";
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger,
        defaultTimeoutMs: 1_000
    });
    const delivered = deferredVoid();
    const requestReceived = deferredVoid();
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    let acknowledge: (() => void) | undefined;
    let client: net.Socket | undefined;
    let pending: Promise<{ identifier?: string }> | undefined;

    transport.onEvent((event, data) => {
        events.push({ event, data });
        if (event === "valid-after-malformed") delivered.resolve();
    });

    try {
        await transport.start();
        client = await fakeDylib(socketPath, "s", (message, reply) => {
            if (message["action"] !== "held-during-events") return;
            acknowledge = () => reply({ transactionId: message["transactionId"], identifier: "event-safe" });
            requestReceived.resolve();
        });
        pending = transport.send({ action: "held-during-events" });
        await requestReceived.promise;

        for (const data of [null, privateCanary, [privateCanary], 7, false]) {
            client.write(encodeFrame({ event: "malformed-event", data }));
        }
        client.write(encodeFrame({ event: "", data: { privateCanary } }));
        client.write(encodeFrame({ event: "missing-data" }));
        client.write(
            encodeFrame({
                event: "valid-after-malformed",
                data: { futureField: privateCanary }
            })
        );
        await delivered.promise;

        assert.deepEqual(events, [
            { event: "missing-data", data: {} },
            { event: "valid-after-malformed", data: { futureField: privateCanary } }
        ]);
        assert.equal(transport.isConnected(), true);
        assert.ok(acknowledge, "the pending request remains admitted across malformed events");
        acknowledge();
        assert.equal((await pending).identifier, "event-safe");

        const retainedLogs = logger.calls.map(call => String(call.args[0]));
        assert.deepEqual(retainedLogs, [
            "private-api transport listening",
            "private-api helper authenticated",
            ...Array.from({ length: 6 }, () => "private-api event envelope rejected")
        ]);
        assert.equal(JSON.stringify(logger.calls).includes(privateCanary), false);
    } finally {
        client?.destroy();
        await pending?.catch(() => undefined);
        await transport.stop().catch(() => undefined);
    }
});

test("rejects a client presenting the wrong secret", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({ socketPath, secret: "right", logger: silent });
    await transport.start();
    let closedByServer = false;
    const sock = net.connect(socketPath, () =>
        sock.write(encodeFrame({ protocolVersion: HELPER_PROTOCOL_VERSION, secret: "wrong", process: "messages" }))
    );
    sock.on("close", () => (closedByServer = true));
    await tick(40);
    assert.equal(transport.isConnected(), false);
    // The rejection path must have actively dropped the socket, not merely
    // failed to authenticate it — confirm the server closed our connection.
    assert.equal(closedByServer, true);
    sock.destroy();
    await transport.stop();
});

test("handshake requires the exact helper process role before acknowledgement", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "right",
        expectedProcess: "facetime",
        logger: silent
    });
    const clients: net.Socket[] = [];
    let admitted: net.Socket | undefined;

    try {
        await transport.start();
        const rejectedHandshakes: Record<string, unknown>[] = [
            { protocolVersion: HELPER_PROTOCOL_VERSION, secret: "right" },
            { protocolVersion: HELPER_PROTOCOL_VERSION, secret: "right", process: "messages" },
            { protocolVersion: HELPER_PROTOCOL_VERSION, secret: "right", process: "com.apple.FaceTime" },
            { protocolVersion: HELPER_PROTOCOL_VERSION, secret: "right", process: null }
        ];

        for (const handshake of rejectedHandshakes) {
            const candidate = await connectRawClient(socketPath);
            clients.push(candidate);
            const decoder = new FrameDecoder();
            let acknowledged = false;
            candidate.on("data", chunk => {
                for (const message of decoder.push(chunk)) {
                    if (
                        message !== null &&
                        typeof message === "object" &&
                        !Array.isArray(message) &&
                        (message as Record<string, unknown>)["event"] === "handshake-ok"
                    ) {
                        acknowledged = true;
                    }
                }
            });
            const closed = new Promise<void>(resolve => candidate.once("close", () => resolve()));
            candidate.write(encodeFrame(handshake));
            await closed;
            assert.equal(acknowledged, false, "a rejected role must not receive handshake-ok");
            assert.equal(transport.isConnected(), false);
        }

        admitted = await fakeDylib(socketPath, "right", () => undefined, "facetime");
        assert.equal(transport.isConnected(), true, "the exact configured FaceTime role is admitted");
    } finally {
        admitted?.destroy();
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("accepts only the exact numeric helper protocol version", async () => {
    const privateCanary = "PRIVATE_PROTOCOL_VERSION_CANARY_61be";
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: "right",
        logger,
        defaultTimeoutMs: 1_000
    });
    const clients: net.Socket[] = [];
    const requestReceived = deferredVoid();
    let acknowledge: (() => void) | undefined;
    let pending: Promise<{ identifier?: string }> | undefined;

    try {
        await transport.start();
        const active = await fakeDylib(socketPath, "right", (message, reply) => {
            if (message["action"] !== "held-by-exact-version") return;
            acknowledge = () => reply({ transactionId: message["transactionId"], identifier: "exact-ok" });
            requestReceived.resolve();
        });
        clients.push(active);
        pending = transport.send({ action: "held-by-exact-version" });
        void pending.catch(() => undefined);
        await requestReceived.promise;

        for (const protocolVersion of [
            HELPER_PROTOCOL_VERSION - 1,
            HELPER_PROTOCOL_VERSION + 1,
            HELPER_PROTOCOL_VERSION + 0.5,
            String(HELPER_PROTOCOL_VERSION),
            [HELPER_PROTOCOL_VERSION],
            null,
            true
        ]) {
            const candidate = await connectRawClient(socketPath);
            clients.push(candidate);
            const closed = new Promise<void>(resolve => candidate.once("close", () => resolve()));
            candidate.write(
                encodeFrame({
                    protocolVersion,
                    secret: "right",
                    process: "messages",
                    metadata: privateCanary
                })
            );
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    closed,
                    new Promise<never>((_, reject) => {
                        timeout = setTimeout(() => reject(new Error("invalid protocol candidate stayed open")), 250);
                    })
                ]);
            } finally {
                if (timeout) clearTimeout(timeout);
            }
            assert.equal(transport.isConnected(), true, `active helper lost for ${JSON.stringify(protocolVersion)}`);
        }

        assert.ok(acknowledge, "the exact-version helper keeps its admitted request");
        acknowledge();
        assert.equal((await pending).identifier, "exact-ok");
        assert.deepEqual(
            logger.calls.map(call => String(call.args[0])),
            [
                "private-api transport listening",
                "private-api helper authenticated",
                ...Array.from({ length: 7 }, () => "private-api helper handshake rejected")
            ]
        );
        assert.equal(JSON.stringify(logger.calls).includes(privateCanary), false);
    } finally {
        for (const client of clients) client.destroy();
        await pending?.catch(() => undefined);
        await transport.stop().catch(() => undefined);
    }
});

test("idle and invalid candidates cannot evict authenticated A or lose A's acknowledgement", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "right",
        logger: silent,
        defaultTimeoutMs: 1_000
    });
    const clients: net.Socket[] = [];
    let held: Promise<{ identifier?: string }> | undefined;
    let acknowledgeA: (() => void) | undefined;
    let markAReceived!: () => void;
    const aReceived = new Promise<void>(resolve => {
        markAReceived = resolve;
    });

    try {
        await transport.start();
        const clientA = await fakeDylib(socketPath, "right", (message, reply) => {
            if (message["action"] !== "held-by-a") return;
            acknowledgeA = () => reply({ transactionId: message["transactionId"], identifier: "a-ok" });
            markAReceived();
        });
        clients.push(clientA);
        held = transport.send({ action: "held-by-a" });
        void held.catch(() => undefined);
        await aReceived;

        const idleCandidate = await connectRawClient(socketPath);
        clients.push(idleCandidate);
        assert.equal(transport.isConnected(), true, "an idle candidate cannot evict authenticated A");

        const idleClosed = new Promise<void>(resolve => idleCandidate.once("close", () => resolve()));
        const invalidCandidate = await connectRawClient(socketPath);
        clients.push(invalidCandidate);
        const invalidClosed = new Promise<void>(resolve => invalidCandidate.once("close", () => resolve()));
        invalidCandidate.write(
            encodeFrame({
                protocolVersion: HELPER_PROTOCOL_VERSION,
                secret: "wrong-candidate-secret",
                process: "messages"
            })
        );
        await Promise.all([idleClosed, invalidClosed]);

        assert.equal(transport.isConnected(), true, "a rejected candidate destroys only itself");
        assert.ok(acknowledgeA);
        acknowledgeA();
        assert.equal((await held).identifier, "a-ok", "A remains able to acknowledge its admitted request");
    } finally {
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
        await held?.catch(() => undefined);
    }
});

test("the total handshake deadline expires a trickling candidate without disturbing authenticated A", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const privateCanary = "PRIVATE_HANDSHAKE_TIMEOUT_CANARY";
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: privateCanary,
        logger,
        defaultTimeoutMs: PRIVATE_API_HANDSHAKE_TIMEOUT_MS * 2
    });
    const clients: net.Socket[] = [];
    let held: Promise<{ identifier?: string }> | undefined;
    let acknowledgeA: (() => void) | undefined;
    let markAReceived!: () => void;
    const aReceived = new Promise<void>(resolve => {
        markAReceived = resolve;
    });

    try {
        await transport.start();
        const clientA = await fakeDylib(socketPath, privateCanary, (message, reply) => {
            if (message["action"] !== privateCanary) return;
            acknowledgeA = () => reply({ transactionId: message["transactionId"], identifier: "a-ok" });
            markAReceived();
        });
        clients.push(clientA);
        held = transport.send({ action: privateCanary });
        void held.catch(() => undefined);
        await aReceived;

        const candidate = await connectRawClient(socketPath);
        clients.push(candidate);
        let candidateClosed = false;
        const closed = new Promise<void>(resolve =>
            candidate.once("close", () => {
                candidateClosed = true;
                resolve();
            })
        );
        const handshake = encodeFrame({
            protocolVersion: HELPER_PROTOCOL_VERSION,
            secret: privateCanary,
            process: "messages"
        });
        candidate.write(handshake.subarray(0, 1));
        await nextTurn();

        t.mock.timers.tick(PRIVATE_API_HANDSHAKE_TIMEOUT_MS - 1);
        await nextTurn();
        assert.equal(candidateClosed, false, "the candidate remains admitted before the total deadline");
        candidate.write(handshake.subarray(1, 2));
        await nextTurn();

        t.mock.timers.tick(1);
        await closed;
        assert.equal(transport.isConnected(), true, "candidate expiry cannot evict authenticated A");
        assert.ok(acknowledgeA);
        acknowledgeA();
        assert.equal((await held).identifier, "a-ok", "A can still acknowledge its admitted request");

        const logs = assertSafeLogCalls(logger, [privateCanary, socketPath]);
        assert.equal(logs.split("\n").filter(line => line === "private-api helper handshake timed out").length, 1);
    } finally {
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
        await held?.catch(() => undefined);
    }
});

test("candidate rejection physically closes sockets even when warning diagnostics throw", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "right",
        logger: new CapturingLogger(new Set(["warn"]))
    });
    const clients: net.Socket[] = [];

    try {
        await transport.start();

        const timedOut = await connectRawClient(socketPath);
        clients.push(timedOut);
        const timedOutClosed = new Promise<void>(resolve => timedOut.once("close", () => resolve()));
        await nextTurn();
        t.mock.timers.tick(PRIVATE_API_HANDSHAKE_TIMEOUT_MS);
        await timedOutClosed;

        const rejected = await connectRawClient(socketPath);
        clients.push(rejected);
        const rejectedClosed = new Promise<void>(resolve => rejected.once("close", () => resolve()));
        rejected.write(
            encodeFrame({
                protocolVersion: HELPER_PROTOCOL_VERSION,
                secret: "wrong",
                process: "messages"
            })
        );
        await rejectedClosed;

        const malformed = await connectRawClient(socketPath);
        clients.push(malformed);
        const malformedClosed = new Promise<void>(resolve => malformed.once("close", () => resolve()));
        const oversizedHeader = Buffer.alloc(4);
        oversizedHeader.writeUInt32LE(0xffff_ffff, 0);
        malformed.write(oversizedHeader);
        await malformedClosed;

        assert.equal(transport.isConnected(), false);
        await transport.stop();
    } finally {
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("throwing diagnostics cannot undo a successful handshake or request", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "right",
        logger: new CapturingLogger(new Set(["debug", "info", "warn"]))
    });
    let client: net.Socket | undefined;

    try {
        await transport.start();
        client = await fakeDylib(socketPath, "right", (message, reply) => {
            if (message["action"] === "logger-independent-request") {
                reply({ transactionId: message["transactionId"], identifier: "logger-independent-ok" });
            }
        });
        assert.equal(transport.isConnected(), true);
        assert.equal(
            (await transport.send({ action: "logger-independent-request" })).identifier,
            "logger-independent-ok"
        );
    } finally {
        client?.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("an idle replacement receives its own fresh total handshake deadline", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({ socketPath, secret: "s", logger });
    const clients: net.Socket[] = [];

    try {
        await transport.start();
        const first = await connectRawClient(socketPath);
        clients.push(first);
        const firstClosed = new Promise<void>(resolve => first.once("close", () => resolve()));
        await nextTurn();
        t.mock.timers.tick(20_000);

        const replacement = await connectRawClient(socketPath);
        clients.push(replacement);
        let replacementClosed = false;
        const replacementClose = new Promise<void>(resolve =>
            replacement.once("close", () => {
                replacementClosed = true;
                resolve();
            })
        );
        await firstClosed;
        await nextTurn();

        t.mock.timers.tick(10_000);
        await nextTurn();
        assert.equal(replacementClosed, false, "the first candidate's old deadline cannot close its replacement");
        assert.equal(
            logger.calls.some(call => call.args[0] === "private-api helper handshake timed out"),
            false
        );

        t.mock.timers.tick(PRIVATE_API_HANDSHAKE_TIMEOUT_MS - 10_001);
        await nextTurn();
        assert.equal(replacementClosed, false, "the replacement remains admitted before its own deadline");
        t.mock.timers.tick(1);
        await replacementClose;
        assert.equal(
            logger.calls.filter(call => call.args[0] === "private-api helper handshake timed out").length,
            1,
            "only the replacement's own deadline publishes a warning"
        );
    } finally {
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("replacement and promotion cancel stale candidate deadlines", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({ socketPath, secret: "s", logger });
    const clients: net.Socket[] = [];

    try {
        await transport.start();
        const idleCandidate = await connectRawClient(socketPath);
        clients.push(idleCandidate);
        const idleClosed = new Promise<void>(resolve => idleCandidate.once("close", () => resolve()));
        await nextTurn();
        t.mock.timers.tick(10_000);

        const promoted = await fakeDylib(socketPath, "s", (message, reply) => {
            if (message["action"] === "after-old-deadlines") {
                reply({ transactionId: message["transactionId"], identifier: "promoted-ok" });
            }
        });
        clients.push(promoted);
        await idleClosed;

        t.mock.timers.tick(PRIVATE_API_HANDSHAKE_TIMEOUT_MS);
        await nextTurn();
        assert.equal(
            transport.isConnected(),
            true,
            "stale or promoted-candidate timers cannot close the active helper"
        );
        assert.equal((await transport.send({ action: "after-old-deadlines" })).identifier, "promoted-ok");
        assert.equal(
            logger.calls.some(call => call.args[0] === "private-api helper handshake timed out"),
            false,
            "cleared deadlines do not publish a stale timeout warning"
        );
    } finally {
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("valid B promotion rejects A's unknown outcome once and immediately frees pending capacity", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger: silent,
        defaultTimeoutMs: 1_000,
        maxPendingTransactions: 1
    });
    const clients: net.Socket[] = [];
    let heldError: unknown;
    let markAReceived!: () => void;
    const aReceived = new Promise<void>(resolve => {
        markAReceived = resolve;
    });

    try {
        await transport.start();
        const clientA = await fakeDylib(socketPath, "s", message => {
            if (message["action"] === "held-by-a") markAReceived();
        });
        clients.push(clientA);
        const held = transport.send({ action: "held-by-a" });
        void held.then(
            () => undefined,
            error => {
                heldError = error;
            }
        );
        await aReceived;

        const clientB = await fakeDylib(socketPath, "s", (message, reply) => {
            if (message["action"] === "sent-by-b") {
                reply({ transactionId: message["transactionId"], identifier: "b-ok" });
            }
        });
        clients.push(clientB);
        await Promise.resolve();
        await Promise.resolve();

        assert.ok(heldError instanceof PrivateApiTransportError, "B promotion promptly settles A's request");
        assert.equal(heldError.dispatchState, "outcome_unknown");

        const responseB = await transport.send({ action: "sent-by-b" });
        assert.equal(responseB.identifier, "b-ok", "A's released slot is immediately available to B");
    } finally {
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("a synchronous B handshake acknowledgement failure preserves authenticated A and its transaction", async () => {
    const socketPath = sockPath();
    const acceptedSockets: net.Socket[] = [];
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) =>
        originalCreateServer(socket => {
            acceptedSockets.push(socket);
            listener(socket);
        })) as typeof net.createServer;

    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger: silent,
        defaultTimeoutMs: 1_000
    });
    const clients: net.Socket[] = [];
    let held: Promise<{ identifier?: string }> | undefined;
    let heldError: unknown;
    let acknowledgeA: (() => void) | undefined;
    let markAReceived!: () => void;
    const aReceived = new Promise<void>(resolve => {
        markAReceived = resolve;
    });

    try {
        try {
            await transport.start();
        } finally {
            mutableNet.createServer = originalCreateServer;
        }
        const clientA = await fakeDylib(socketPath, "s", (message, reply) => {
            if (message["action"] !== "held-by-a") return;
            acknowledgeA = () => reply({ transactionId: message["transactionId"], identifier: "a-survived" });
            markAReceived();
        });
        clients.push(clientA);
        let aClosed = false;
        clientA.on("close", () => {
            aClosed = true;
        });
        held = transport.send({ action: "held-by-a" });
        void held.then(
            () => undefined,
            error => {
                heldError = error;
            }
        );
        await aReceived;

        const clientB = await connectRawClient(socketPath);
        clients.push(clientB);
        assert.equal(acceptedSockets.length, 2);
        const serverB = acceptedSockets[1]!;
        const originalWrite = serverB.write;
        let handshakeWriteAttempts = 0;
        serverB.write = ((..._args: Parameters<typeof serverB.write>) => {
            handshakeWriteAttempts += 1;
            throw new Error("PRIVATE_B_HANDSHAKE_WRITE_CANARY");
        }) as typeof serverB.write;
        const bClosed = new Promise<void>(resolve => clientB.once("close", () => resolve()));

        clientB.write(encodeFrame({ protocolVersion: HELPER_PROTOCOL_VERSION, secret: "s", process: "messages" }));
        await bClosed;
        serverB.write = originalWrite;
        await Promise.resolve();
        await Promise.resolve();

        assert.equal(handshakeWriteAttempts, 1, "the exact B acknowledgement reached the failing write seam");
        assert.equal(transport.isConnected(), true, "failed candidate B cannot displace authenticated A");
        assert.equal(aClosed, false, "only B is destroyed when its acceptance cannot be delivered");
        assert.equal(heldError, undefined, "A's pending transaction is not rejected by a failed candidate");
        assert.ok(acknowledgeA);
        acknowledgeA();
        assert.equal((await held).identifier, "a-survived");
    } finally {
        mutableNet.createServer = originalCreateServer;
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
        await held?.catch(() => undefined);
    }
});

test("manually emitted stale A replies and events cannot enter promoted B's connection", async () => {
    const socketPath = sockPath();
    const acceptedSockets: net.Socket[] = [];
    const mutableNet = net as typeof net & { createServer: typeof net.createServer };
    const originalCreateServer = mutableNet.createServer;
    mutableNet.createServer = ((listener: (socket: net.Socket) => void) =>
        originalCreateServer(socket => {
            acceptedSockets.push(socket);
            listener(socket);
        })) as typeof net.createServer;

    const transport = createTransportFixture({ socketPath, secret: "s", logger: silent });
    const clients: net.Socket[] = [];
    const events: string[] = [];
    let replyB: (() => void) | undefined;
    let transactionB = "";
    let markBReceived!: () => void;
    const bReceived = new Promise<void>(resolve => {
        markBReceived = resolve;
    });

    try {
        try {
            await transport.start();
        } finally {
            mutableNet.createServer = originalCreateServer;
        }
        transport.onEvent(event => events.push(event));
        const clientA = await fakeDylib(socketPath, "s", () => undefined);
        clients.push(clientA);
        const clientB = await fakeDylib(socketPath, "s", (message, reply) => {
            if (message["action"] !== "b-held") return;
            transactionB = String(message["transactionId"]);
            replyB = () => reply({ transactionId: transactionB, identifier: "b-wins" });
            markBReceived();
        });
        clients.push(clientB);
        assert.equal(acceptedSockets.length, 2);

        let bSettled = false;
        const pendingB = transport.send({ action: "b-held" });
        void pendingB.then(
            () => {
                bSettled = true;
            },
            () => {
                bSettled = true;
            }
        );
        await bReceived;

        const staleServerA = acceptedSockets[0]!;
        staleServerA.emit("data", encodeFrame({ transactionId: transactionB, identifier: "stale-a" }));
        staleServerA.emit("data", encodeFrame({ event: "stale-a-event", data: { source: "a" } }));
        await Promise.resolve();
        await Promise.resolve();

        assert.equal(bSettled, false, "stale A cannot settle a transaction owned by B");
        assert.deepEqual(events, [], "stale A cannot publish events after B promotion");
        assert.ok(replyB);
        replyB();
        assert.equal((await pendingB).identifier, "b-wins", "the exact B reply remains authoritative");
    } finally {
        mutableNet.createServer = originalCreateServer;
        for (const client of clients) client.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("stop destroys an unauthenticated candidate and closes the server without waiting for a handshake", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({ socketPath, secret: "s", logger: silent });
    let candidate: net.Socket | undefined;

    try {
        await transport.start();
        candidate = await connectRawClient(socketPath);
        const candidateClosed = new Promise<void>(resolve => candidate!.once("close", () => resolve()));
        const stopping = transport.stop();
        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });

        await candidateClosed;
        await tick();
        assert.equal(stopSettled, true, "the unauthenticated candidate cannot hold server.close open");
        await stopping;
    } finally {
        candidate?.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("delivers pushed events to registered handlers", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({ socketPath, secret: "s", logger: silent });
    await transport.start();
    const events: { event: string; data: unknown }[] = [];
    transport.onEvent((event, data) => events.push({ event, data }));
    const client = await fakeDylib(socketPath, "s", () => {});
    await tick();
    client.write(encodeFrame({ event: "typing-indicator", data: { chatGuid: "c" } }));
    await tick();
    assert.equal(events.length, 1);
    assert.equal(events[0]!.event, "typing-indicator");
    client.destroy();
    await transport.stop();
});

test("pushed-event handler failures are observed without disconnecting the helper or blocking later handlers", async () => {
    const privateCanary = "PRIVATE_EVENT_HANDLER_CANARY_6ad2";
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger,
        defaultTimeoutMs: 1_000
    });
    const delivered: string[] = [];
    let markSyncDelivered!: () => void;
    let markAsyncDelivered!: () => void;
    const syncDelivered = new Promise<void>(resolve => {
        markSyncDelivered = resolve;
    });
    const asyncDelivered = new Promise<void>(resolve => {
        markAsyncDelivered = resolve;
    });
    let acknowledgeHeld: (() => void) | undefined;
    let markHeldReceived!: () => void;
    const heldReceived = new Promise<void>(resolve => {
        markHeldReceived = resolve;
    });
    let client: net.Socket | undefined;
    let held: Promise<{ identifier?: string }> | undefined;
    let heldSettled = false;

    transport.onEvent(event => {
        if (event === `sync-${privateCanary}`) throw new Error(privateCanary);
        if (event === `async-${privateCanary}`) return Promise.reject(new Error(privateCanary));
    });
    transport.onEvent(event => {
        delivered.push(event);
        if (event === `sync-${privateCanary}`) markSyncDelivered();
        if (event === `async-${privateCanary}`) markAsyncDelivered();
    });

    try {
        await transport.start();
        client = await fakeDylib(socketPath, "s", (message, reply) => {
            if (message["action"] === "held-during-events") {
                acknowledgeHeld = () => reply({ transactionId: message["transactionId"], identifier: "held-ok" });
                markHeldReceived();
            } else if (message["action"] === "after-handler-failures") {
                reply({ transactionId: message["transactionId"], identifier: "after-ok" });
            }
        });
        held = transport.send({ action: "held-during-events" });
        void held.then(
            () => {
                heldSettled = true;
            },
            () => {
                heldSettled = true;
            }
        );
        await heldReceived;

        client.write(
            encodeFrame({
                event: `sync-${privateCanary}`,
                data: { privateCanary }
            })
        );
        await syncDelivered;
        await nextTurn();
        assert.equal(transport.isConnected(), true, "a synchronous callback throw cannot close the helper");
        assert.equal(heldSettled, false, "the admitted helper transaction remains pending");

        client.write(
            encodeFrame({
                event: `async-${privateCanary}`,
                data: { privateCanary }
            })
        );
        await asyncDelivered;
        await nextTurn();
        assert.equal(transport.isConnected(), true, "an asynchronous callback rejection cannot close the helper");
        assert.equal(heldSettled, false, "async callback rejection cannot reject helper transactions");

        assert.ok(acknowledgeHeld);
        acknowledgeHeld();
        assert.equal((await held).identifier, "held-ok");
        assert.equal((await transport.send({ action: "after-handler-failures" })).identifier, "after-ok");
        assert.deepEqual(delivered, [`sync-${privateCanary}`, `async-${privateCanary}`]);

        const logs = assertSafeLogCalls(logger, [privateCanary, socketPath]);
        assert.deepEqual(logs.split("\n"), [
            "private-api transport listening",
            "private-api helper authenticated",
            "private-api event handler failed",
            "private-api event handler failed"
        ]);
    } finally {
        client?.destroy();
        await transport.stop().catch(() => undefined);
        await held?.catch(() => undefined);
    }
});

// This integration scenario performs several bounded native volume lookups. The stop deadline
// is asserted separately below; do not confuse it with the total start/stop/restart budget.
test("pushed-event work is bounded and fenced across stop and restart", { timeout: 10_000 }, async () => {
    const privateCanary = "PRIVATE_EVENT_LIFECYCLE_CANARY_839e";
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger,
        defaultTimeoutMs: 1_000,
        eventDrainTimeoutMs: 25
    });
    const oldAdmitted = deferredVoid();
    const releaseHeldOldWork = deferredVoid();
    const newDelivered = deferredVoid();
    const delivered: string[] = [];
    let rejectLate!: (reason?: unknown) => void;
    const rejectsLate = new Promise<void>((_resolve, reject) => {
        rejectLate = reject;
    });
    let lateRejected = false;
    let oldCount = 0;
    let abortCount = 0;
    let oldSignal: AbortSignal | undefined;
    let newSignal: AbortSignal | undefined;
    let clientA: net.Socket | undefined;
    let clientB: net.Socket | undefined;

    transport.onEvent((event, _data, signal) => {
        if (event.startsWith("old-")) {
            oldSignal ??= signal;
            oldCount += 1;
            if (oldCount === 3) oldAdmitted.resolve();
        } else if (event === "new-reject") {
            newSignal = signal;
        }

        if (event === "old-abort") {
            return new Promise<void>(resolve => {
                const finish = (): void => {
                    abortCount += 1;
                    resolve();
                };
                if (signal.aborted) finish();
                else signal.addEventListener("abort", finish, { once: true });
            });
        }
        if (event === "old-never") return releaseHeldOldWork.promise;
        if (event === "old-late") return rejectsLate;
        if (event === "new-reject") return Promise.reject(new Error(privateCanary));
    });
    transport.onEvent(event => {
        delivered.push(event);
        if (event === "new-reject") newDelivered.resolve();
    });

    try {
        await transport.start();
        clientA = await fakeDylib(socketPath, "s", () => undefined);
        for (const event of ["old-abort", "old-never", "old-late"]) {
            clientA.write(encodeFrame({ event, data: { privateCanary } }));
        }
        await oldAdmitted.promise;

        const stopStarted = Date.now();
        await assert.rejects(transport.stop(), /private-api event handler shutdown did not complete/);
        assert.ok(Date.now() - stopStarted < 1_000, "an abort-ignoring callback cannot hang transport stop");
        assert.equal(oldSignal?.aborted, true);
        assert.equal(abortCount, 1, "the accepted generation receives one cancellation signal");
        assert.equal(
            logger.calls.filter(call => call.args[0] === "private-api event handler drain timed out").length,
            1
        );

        await assert.rejects(transport.start(), /private API event generation was not drained/);

        lateRejected = true;
        rejectLate(new Error(privateCanary));
        releaseHeldOldWork.resolve();
        await nextTurn();
        assert.equal(
            logger.calls.filter(call => call.args[0] === "private-api event handler failed").length,
            0,
            "the stopped generation's late rejection cannot produce a live-generation log"
        );
        await transport.stop();

        await transport.start();
        clientB = await fakeDylib(socketPath, "s", (message, reply) => {
            reply({ transactionId: message["transactionId"], identifier: "new-generation-ok" });
        });

        clientB.write(encodeFrame({ event: "new-reject", data: { privateCanary } }));
        await newDelivered.promise;
        await nextTurn();
        assert.notEqual(newSignal, oldSignal, "restart owns a fresh cancellation signal");
        assert.equal(newSignal?.aborted, false);
        assert.equal(
            logger.calls.filter(call => call.args[0] === "private-api event handler failed").length,
            1,
            "a current-generation rejection still receives the fixed diagnostic"
        );
        assert.equal((await transport.send({ action: "after-restart" })).identifier, "new-generation-ok");
        assert.equal(transport.isConnected(), true);
        assert.deepEqual(delivered, ["old-abort", "old-never", "old-late", "new-reject"]);
        assertSafeLogCalls(logger, [privateCanary, socketPath]);
    } finally {
        if (!lateRejected) rejectLate(new Error(privateCanary));
        releaseHeldOldWork.resolve();
        clientA?.destroy();
        clientB?.destroy();
        await transport.stop().catch(() => undefined);
    }
});

test("send rejects when no helper is connected", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({ socketPath, secret: "s", logger: silent });
    await transport.start();
    await assert.rejects(
        () => transport.send({ action: "send-message" }),
        error =>
            error instanceof PrivateApiTransportError &&
            error.dispatchState === "not_dispatched" &&
            /not connected/.test(error.message)
    );
    await transport.stop();
});

test("pending admission rejects overflow before dispatch and recovers after acknowledgement", async () => {
    const privateCanary = "PRIVATE_PENDING_CAPACITY_CANARY_3d71";
    const socketPath = sockPath();
    const logger = new CapturingLogger();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger,
        defaultTimeoutMs: 1_000,
        maxPendingTransactions: 1
    });
    const receivedActions: string[] = [];
    let acknowledgeHeld: (() => void) | undefined;
    let markHeldReceived!: () => void;
    const heldReceived = new Promise<void>(resolve => (markHeldReceived = resolve));
    let client: net.Socket | undefined;
    let held: Promise<{ identifier?: string }> | undefined;

    try {
        await transport.start();
        client = await fakeDylib(socketPath, "s", (message, reply) => {
            const action = String(message["action"]);
            receivedActions.push(action);
            if (action === "hold-capacity") {
                acknowledgeHeld = () => reply({ transactionId: message["transactionId"], identifier: "held-ok" });
                markHeldReceived();
                return;
            }
            if (action === "after-capacity") {
                reply({ transactionId: message["transactionId"], identifier: "after-ok" });
            }
        });

        held = transport.send({ action: "hold-capacity", data: { privateCanary } });
        await heldReceived;

        const overflowError = await transport
            .send({ action: `overflow-${privateCanary}`, data: { privateCanary } })
            .then(
                () => undefined,
                error => error
            );
        assert.ok(overflowError instanceof PrivateApiTransportError);
        assert.equal(overflowError.dispatchState, "not_dispatched");
        assert.equal(
            overflowError.message,
            "the private API request was not dispatched because the helper is busy; retry shortly"
        );
        assert.equal(JSON.stringify(overflowError).includes(privateCanary), false);
        await tick();
        assert.deepEqual(receivedActions, ["hold-capacity"], "overflow work never reached the helper");

        assert.ok(acknowledgeHeld, "the held request supplied its acknowledgement callback");
        acknowledgeHeld();
        assert.equal((await held).identifier, "held-ok");

        const after = await transport.send({ action: "after-capacity" });
        assert.equal(after.identifier, "after-ok");
        assert.deepEqual(receivedActions, ["hold-capacity", "after-capacity"]);

        const logs = assertSafeLogCalls(logger, [privateCanary, socketPath]);
        assert.deepEqual(logs.split("\n"), ["private-api transport listening", "private-api helper authenticated"]);
    } finally {
        client?.destroy();
        await transport.stop().catch(() => undefined);
        await held?.catch(() => undefined);
    }
});

test("a helper disconnect releases pending capacity after reporting an unknown outcome", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger: silent,
        maxPendingTransactions: 1
    });
    await transport.start();
    let actions = 0;
    let client!: net.Socket;
    client = await fakeDylib(socketPath, "s", msg => {
        if (msg["action"] !== "send-message") return;
        actions++;
        client.destroy();
    });
    await tick();
    await assert.rejects(
        transport.send({ action: "send-message", data: { chatGuid: "c", message: "hi" } }),
        error => error instanceof PrivateApiTransportError && error.dispatchState === "outcome_unknown"
    );
    assert.equal(actions, 1);
    const replacement = await fakeDylib(socketPath, "s", (msg, reply) => {
        if (msg["action"] !== "after-disconnect") return;
        actions++;
        reply({ transactionId: msg["transactionId"], identifier: "reconnected-ok" });
    });
    const recovered = await transport.send({ action: "after-disconnect" });
    assert.equal(recovered.identifier, "reconnected-ok");
    assert.equal(actions, 2);
    replacement.destroy();
    await transport.stop();
});

test("a timed-out request releases pending capacity after reporting an unknown outcome", async () => {
    const socketPath = sockPath();
    const transport = createTransportFixture({
        socketPath,
        secret: "s",
        logger: silent,
        defaultTimeoutMs: 20,
        maxPendingTransactions: 1
    });
    await transport.start();
    let actions = 0;
    const client = await fakeDylib(socketPath, "s", (msg, reply) => {
        if (msg["action"] === "send-message") {
            actions++;
            return;
        }
        if (msg["action"] === "after-timeout") {
            actions++;
            reply({ transactionId: msg["transactionId"], identifier: "timeout-recovered" });
        }
    });
    await tick();
    await assert.rejects(
        transport.send({ action: "send-message", data: { chatGuid: "c", message: "hi" } }),
        error => error instanceof PrivateApiTransportError && error.dispatchState === "outcome_unknown"
    );
    assert.equal(actions, 1);
    const recovered = await transport.send({ action: "after-timeout" });
    assert.equal(recovered.identifier, "timeout-recovered");
    assert.equal(actions, 2);
    client.destroy();
    await transport.stop();
});
