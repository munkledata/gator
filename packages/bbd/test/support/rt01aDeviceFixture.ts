import http, { type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";

import { AdminDashboardOperations } from "@bluebubbles/admin-contract";

import { TestBackendHost } from "./TestBackendHost";

const DEVICE_ORIGINS = Object.freeze({
    current: "http://127.0.0.1:1236",
    candidate: "http://127.0.0.1:1237",
    trap: "http://127.0.0.1:1238"
});

type ProxyLabel = "current" | "candidate";
type DestinationLabel = ProxyLabel | "trap";

interface ProxyStats {
    connections: number;
    requests: number;
    upgrades: number;
    authorizationRequests: number;
}

interface HeldResponse {
    readonly output: ServerResponse;
    readonly statusCode: number;
    readonly statusMessage: string | undefined;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: Buffer;
}

interface CountingProxy {
    readonly label: ProxyLabel;
    readonly port: number;
    readonly stats: ProxyStats;
    holdNextServerInfo(): void;
    releaseHeldServerInfo(): boolean;
    close(): Promise<void>;
}

function writeEvent(kind: string, data: Readonly<Record<string, unknown>>): void {
    process.stdout.write(`RT01_EVENT ${JSON.stringify({ kind, ...data })}\n`);
}

async function readPassword(): Promise<string> {
    process.stdout.write("RT01_PASSWORD_READY\n");
    process.stdin.setEncoding("utf8");
    const password = await new Promise<string>((resolve, reject) => {
        let buffered = "";
        const cleanup = (): void => {
            process.stdin.off("data", onData);
            process.stdin.off("end", onEnd);
            process.stdin.pause();
        };
        const onEnd = (): void => {
            cleanup();
            reject(new Error("RT-01A fixture password input ended before a line was received"));
        };
        const onData = (chunk: string): void => {
            buffered += chunk;
            if (buffered.length > 256) {
                cleanup();
                reject(new Error("RT-01A fixture password input exceeded 256 characters"));
                return;
            }
            const newline = buffered.indexOf("\n");
            if (newline < 0) return;
            const line = buffered.slice(0, newline).replace(/\r$/, "");
            cleanup();
            resolve(line);
        };
        process.stdin.on("data", onData);
        process.stdin.once("end", onEnd);
        process.stdin.resume();
    });
    if (password.length < 16 || password.length > 128) {
        throw new Error("RT-01A fixture password must contain 16 through 128 characters");
    }
    return password;
}

function safePath(request: IncomingMessage): string {
    try {
        return new URL(request.url ?? "/", "http://fixture.invalid").pathname;
    } catch {
        return "<invalid>";
    }
}

function hasAuthorization(request: IncomingMessage): boolean {
    return typeof request.headers.authorization === "string";
}

function listen(server: net.Server | HttpServer): Promise<number> {
    return new Promise((resolve, reject) => {
        const onError = (error: Error): void => reject(error);
        server.once("error", onError);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", onError);
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("RT-01A fixture listener has no TCP port"));
                return;
            }
            resolve(address.port);
        });
    });
}

function closeServer(server: net.Server | HttpServer): Promise<void> {
    return new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
    });
}

function buildUpgradeHead(request: IncomingMessage): Buffer {
    const lines = [`${request.method ?? "GET"} ${request.url ?? "/"} HTTP/${request.httpVersion}`];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index];
        const value = request.rawHeaders[index + 1];
        if (name !== undefined && value !== undefined) lines.push(`${name}: ${value}`);
    }
    lines.push("", "");
    return Buffer.from(lines.join("\r\n"), "latin1");
}

async function createCountingProxy(label: ProxyLabel, upstreamPort: number): Promise<CountingProxy> {
    const stats: ProxyStats = {
        connections: 0,
        requests: 0,
        upgrades: 0,
        authorizationRequests: 0
    };
    const sockets = new Set<Socket>();
    let holdNext = false;
    let holdInFlight = false;
    let heldResponse: HeldResponse | null = null;

    const server = http.createServer((request, response) => {
        const requestPath = safePath(request);
        const authorization = hasAuthorization(request);
        const shouldHold = holdNext && requestPath === "/api/v1/server/info";
        if (shouldHold) {
            holdNext = false;
            holdInFlight = true;
        }
        stats.requests += 1;
        if (authorization) stats.authorizationRequests += 1;
        writeEvent("request", {
            label,
            method: request.method ?? "<missing>",
            path: requestPath,
            authorizationPresent: authorization
        });

        const upstream = http.request(
            {
                host: "127.0.0.1",
                port: upstreamPort,
                method: request.method,
                path: request.url,
                headers: { ...request.headers, host: `127.0.0.1:${upstreamPort}` }
            },
            upstreamResponse => {
                if (shouldHold) {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    upstreamResponse.on("data", (chunk: Buffer) => {
                        size += chunk.length;
                        if (size > 1_048_576) {
                            upstreamResponse.destroy(new Error("held response exceeded fixture limit"));
                            return;
                        }
                        chunks.push(Buffer.from(chunk));
                    });
                    upstreamResponse.once("end", () => {
                        holdInFlight = false;
                        heldResponse = {
                            output: response,
                            statusCode: upstreamResponse.statusCode ?? 502,
                            statusMessage: upstreamResponse.statusMessage,
                            headers: upstreamResponse.headers,
                            body: Buffer.concat(chunks)
                        };
                        writeEvent("server-info-held", { label });
                    });
                    upstreamResponse.once("error", () => {
                        holdInFlight = false;
                        if (!response.headersSent) response.writeHead(502);
                        response.end();
                    });
                    return;
                }
                response.writeHead(
                    upstreamResponse.statusCode ?? 502,
                    upstreamResponse.statusMessage,
                    upstreamResponse.headers
                );
                upstreamResponse.pipe(response);
            }
        );
        upstream.once("error", () => {
            if (shouldHold) holdInFlight = false;
            if (!response.headersSent) response.writeHead(502);
            response.end();
        });
        request.pipe(upstream);
    });

    server.on("connection", socket => {
        stats.connections += 1;
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        writeEvent("connection", { label });
    });

    server.on("upgrade", (request, client, head) => {
        const requestPath = safePath(request);
        const authorization = hasAuthorization(request);
        stats.upgrades += 1;
        if (authorization) stats.authorizationRequests += 1;
        writeEvent("upgrade", {
            label,
            method: request.method ?? "<missing>",
            path: requestPath,
            authorizationPresent: authorization
        });
        const upstream = net.connect({ host: "127.0.0.1", port: upstreamPort }, () => {
            upstream.write(buildUpgradeHead(request));
            if (head.length > 0) upstream.write(head);
            client.pipe(upstream);
            upstream.pipe(client);
        });
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream));
        upstream.once("error", () => client.destroy());
        client.once("error", () => upstream.destroy());
    });

    const port = await listen(server);
    return {
        label,
        port,
        stats,
        holdNextServerInfo: () => {
            if (holdNext || holdInFlight || heldResponse !== null) {
                throw new Error(`${label} already has a held or armed server-info response`);
            }
            holdNext = true;
            writeEvent("server-info-hold-armed", { label });
        },
        releaseHeldServerInfo: () => {
            if (!heldResponse) return false;
            const held = heldResponse;
            heldResponse = null;
            if (held.output.destroyed || held.output.writableEnded) {
                writeEvent("server-info-release-abandoned", { label, reason: "client-disconnected" });
                return true;
            }
            held.output.writeHead(held.statusCode, held.statusMessage, held.headers);
            held.output.end(held.body);
            writeEvent("server-info-released", { label });
            return true;
        },
        close: async () => {
            heldResponse?.output.destroy();
            heldResponse = null;
            for (const socket of sockets) socket.destroy();
            await closeServer(server);
        }
    };
}

async function createTrap(): Promise<{
    readonly port: number;
    readonly accepts: () => number;
    readonly close: () => Promise<void>;
}> {
    let accepted = 0;
    const sockets = new Set<Socket>();
    const server = net.createServer(socket => {
        accepted += 1;
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        writeEvent("trap-connection", { label: "trap" });
        socket.destroy();
    });
    const port = await listen(server);
    return {
        port,
        accepts: () => accepted,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await closeServer(server);
        }
    };
}

const PASSWORD = await readPassword();

async function startFixture(): Promise<{
    readonly host: TestBackendHost;
    readonly current: CountingProxy;
    readonly candidate: CountingProxy;
    readonly trap: Awaited<ReturnType<typeof createTrap>>;
}> {
    const host = await TestBackendHost.create({ password: PASSWORD, messageBackupFixture: true });
    let current: CountingProxy | undefined;
    let candidate: CountingProxy | undefined;
    let trap: Awaited<ReturnType<typeof createTrap>> | undefined;
    try {
        current = await createCountingProxy("current", host.port);
        candidate = await createCountingProxy("candidate", host.port);
        trap = await createTrap();
        return { host, current, candidate, trap };
    } catch (startupError) {
        const cleanupResults = await Promise.allSettled([
            ...(current ? [current.close()] : []),
            ...(candidate ? [candidate.close()] : []),
            ...(trap ? [trap.close()] : []),
            host.close()
        ]);
        const cleanupErrors = cleanupResults.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
        throw new AggregateError([startupError, ...cleanupErrors], "RT-01A fixture startup or rollback failed", {
            cause: startupError
        });
    }
}

const { host, current, candidate, trap } = await startFixture();

function printSummary(): void {
    process.stdout.write(
        `RT01_SUMMARY ${JSON.stringify({
            current: current.stats,
            candidate: candidate.stats,
            trap: { connections: trap.accepts() }
        })}\n`
    );
}

async function emit(label: DestinationLabel): Promise<void> {
    const response = await host.fetch(
        AdminDashboardOperations.updateConfig.path,
        {
            method: AdminDashboardOperations.updateConfig.method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ serverAddress: DEVICE_ORIGINS[label] })
        },
        "local-admin"
    );
    await response.arrayBuffer();
    if (!response.ok) throw new Error(`RT-01A fixture could not emit ${label} proposal`);
    writeEvent("proposal-emitted", { label, origin: DEVICE_ORIGINS[label] });
}

let closing: Promise<void> | undefined;
const close = (): Promise<void> => {
    closing ??= (async () => {
        printSummary();
        const proxyResults = await Promise.allSettled([current.close(), candidate.close(), trap.close()]);
        const hostResults = await Promise.allSettled([host.close()]);
        const closeErrors = [...proxyResults, ...hostResults].flatMap(result =>
            result.status === "rejected" ? [result.reason] : []
        );
        if (closeErrors.length > 0) {
            throw new AggregateError(closeErrors, "RT-01A fixture cleanup failed");
        }
        process.stdout.write("RT01_CLOSED\n");
    })();
    return closing;
};

let commands = Promise.resolve();
let acceptingCommands = true;
let shutdownRequested = false;
const shutdown = (exitCode: number): void => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    acceptingCommands = false;
    process.stdin.pause();
    void commands
        .catch(() => undefined)
        .then(close)
        .then(
            () => process.exit(exitCode),
            () => {
                process.stderr.write("RT01_CLOSE_FAILED\n");
                process.exit(1);
            }
        );
};

process.stdout.write(
    `RT01_READY ${JSON.stringify({
        backendPort: host.port,
        current: { hostPort: current.port, deviceOrigin: DEVICE_ORIGINS.current },
        candidate: { hostPort: candidate.port, deviceOrigin: DEVICE_ORIGINS.candidate },
        trap: { hostPort: trap.port, deviceOrigin: DEVICE_ORIGINS.trap },
        rootOwner: "temporary"
    })}\n`
);

let commandBuffer = "";

function enqueueCommand(command: string): void {
    commands = commands.then(async () => {
        if (!acceptingCommands) return;
        try {
            const [action, argument] = command.split(/\s+/, 2);
            if (action === "summary") printSummary();
            else if (action === "emit" && (argument === "current" || argument === "candidate" || argument === "trap")) {
                await emit(argument);
            } else if (action === "hold" && (argument === "current" || argument === "candidate")) {
                (argument === "current" ? current : candidate).holdNextServerInfo();
            } else if (action === "release" && (argument === "current" || argument === "candidate")) {
                if (!(argument === "current" ? current : candidate).releaseHeldServerInfo()) {
                    throw new Error(`${argument} has no held server-info response`);
                }
            } else if (action === "stop") shutdown(0);
            else throw new Error("unknown RT-01A fixture command");
        } catch (error) {
            process.stderr.write(`RT01_COMMAND_FAILED ${error instanceof Error ? error.message : "unknown"}\n`);
            shutdown(1);
        }
    });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
    commandBuffer += chunk.toString("utf8");
    if (commandBuffer.length > 4_096) {
        process.stderr.write("RT01_COMMAND_FAILED command input exceeded fixture limit\n");
        shutdown(1);
        return;
    }
    const lines = commandBuffer.split(/\r?\n/);
    commandBuffer = lines.pop() ?? "";
    for (const line of lines) {
        const command = line.trim();
        if (command) enqueueCommand(command);
    }
});
let inputFinished = false;
const finishInput = (): void => {
    if (inputFinished) return;
    inputFinished = true;
    const command = commandBuffer.trim();
    commandBuffer = "";
    if (command) enqueueCommand(command);
    void commands.then(
        () => shutdown(0),
        () => shutdown(1)
    );
};
process.stdin.once("end", finishInput);
process.stdin.once("close", finishInput);
process.on("SIGHUP", () => shutdown(129));
process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));
if (process.stdin.readableEnded || process.stdin.destroyed) shutdown(0);
else process.stdin.resume();
