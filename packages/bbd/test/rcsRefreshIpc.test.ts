import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Logger } from "../src/core/logger";
import { RcsRefreshIpcService } from "../src/rcs/RcsRefreshIpcService";
import { RCS_REFRESH_TRIGGER_REQUEST } from "../src/rcs/rcsRefreshProtocol";

function recordingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    const push =
        (level: string) =>
        (message: string): void => {
            lines.push(`${level} ${message}`);
        };
    const logger = {
        trace: push("trace"),
        debug: push("debug"),
        info: push("info"),
        warn: push("warn"),
        error: push("error"),
        fatal: push("fatal"),
        child: () => logger
    } as unknown as Logger;
    return { logger, lines };
}

function makeSocketPath(): { directory: string; socketPath: string } {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-ipc-"));
    return { directory, socketPath: path.join(directory, "refresh.sock") };
}

async function sendRequest(socketPath: string, request: string): Promise<Record<string, unknown>> {
    return await new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let response = "";
        socket.setEncoding("utf8");
        socket.setTimeout(2_000, () => socket.destroy(new Error("test client timed out")));
        socket.on("connect", () => socket.end(request));
        socket.on("data", chunk => {
            response += chunk;
        });
        socket.on("error", reject);
        socket.on("end", () => {
            try {
                resolve(JSON.parse(response.trim()) as Record<string, unknown>);
            } catch (error) {
                reject(error);
            }
        });
    });
}

test("RCS refresh IPC creates an owner-only socket, serves the exact request, and cleans up", async () => {
    const fixture = makeSocketPath();
    fs.chmodSync(fixture.directory, 0o755);
    const { logger } = recordingLogger();
    let calls = 0;
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        async refresh() {
            calls += 1;
            return { result: "applied", stale: true };
        }
    });
    try {
        await service.start();
        assert.deepEqual(service.health(), {
            ok: true,
            detail: "RCS refresh IPC available",
            classification: { state: "healthy", requirement: "required" }
        });
        assert.equal(fs.statSync(fixture.directory).mode & 0o777, 0o700);
        assert.equal(fs.lstatSync(service.socketPath!).mode & 0o777, 0o600);
        assert.deepEqual(await sendRequest(service.socketPath!, RCS_REFRESH_TRIGGER_REQUEST), {
            version: 1,
            result: "applied",
            stale: true
        });
        assert.equal(calls, 1);
    } finally {
        await service.stop();
        assert.equal(fs.existsSync(fixture.socketPath), false);
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("RCS refresh IPC rejects malformed and oversized requests without invoking refresh", async () => {
    const fixture = makeSocketPath();
    const { logger } = recordingLogger();
    let calls = 0;
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        async refresh() {
            calls += 1;
            return { result: "applied", stale: false };
        }
    });
    try {
        await service.start();
        assert.equal((await sendRequest(service.socketPath!, "RCS-REFRESH/1")).result, "invalid-request");
        assert.equal((await sendRequest(service.socketPath!, "x".repeat(128))).result, "invalid-request");
        assert.equal(calls, 0);
    } finally {
        await service.stop();
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("RCS refresh IPC permits only one refresh in flight", async () => {
    const fixture = makeSocketPath();
    const { logger } = recordingLogger();
    let started!: () => void;
    const didStart = new Promise<void>(resolve => {
        started = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => {
        release = resolve;
    });
    let calls = 0;
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        async refresh() {
            calls += 1;
            started();
            await held;
            return { result: "staged", stale: false };
        }
    });
    try {
        await service.start();
        const first = sendRequest(service.socketPath!, RCS_REFRESH_TRIGGER_REQUEST);
        await didStart;
        assert.deepEqual(await sendRequest(service.socketPath!, RCS_REFRESH_TRIGGER_REQUEST), {
            version: 1,
            result: "busy",
            stale: false
        });
        release();
        assert.deepEqual(await first, { version: 1, result: "staged", stale: false });
        assert.equal(calls, 1);
    } finally {
        release();
        await service.stop();
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("RCS refresh IPC returns fixed failure data and never logs thrown private prose", async () => {
    const fixture = makeSocketPath();
    const privateCanary = "/Users/alice/Firefox/private.default SID=top-secret bearer-secret";
    const { logger, lines } = recordingLogger();
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        async refresh() {
            throw new Error(privateCanary);
        }
    });
    try {
        await service.start();
        assert.deepEqual(await sendRequest(service.socketPath!, RCS_REFRESH_TRIGGER_REQUEST), {
            version: 1,
            result: "unavailable",
            stale: false
        });
        assert.doesNotMatch(lines.join("\n"), /alice|top-secret|bearer-secret/);
    } finally {
        await service.stop();
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("RCS refresh IPC does not unlink an owner-owned socket that is still active", async () => {
    const fixture = makeSocketPath();
    const liveServer = net.createServer(socket => socket.end());
    await new Promise<void>((resolve, reject) => {
        liveServer.once("error", reject);
        liveServer.listen(fixture.socketPath, () => {
            liveServer.off("error", reject);
            resolve();
        });
    });
    fs.chmodSync(fixture.socketPath, 0o600);
    const before = fs.lstatSync(fixture.socketPath, { bigint: true });
    const { logger } = recordingLogger();
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        async refresh() {
            return { result: "applied", stale: false };
        }
    });
    try {
        await service.start();
        assert.equal(service.health().ok, false);
        const after = fs.lstatSync(fixture.socketPath, { bigint: true });
        assert.equal(after.dev, before.dev);
        assert.equal(after.ino, before.ino);
    } finally {
        await service.stop();
        await new Promise<void>(resolve => liveServer.close(() => resolve()));
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("RCS refresh IPC fails closed on a planted symlink without touching its target", async () => {
    const fixture = makeSocketPath();
    const victim = path.join(fixture.directory, "victim.txt");
    fs.writeFileSync(victim, "keep-me", { mode: 0o600 });
    fs.symlinkSync(victim, fixture.socketPath);
    const { logger } = recordingLogger();
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        async refresh() {
            return { result: "applied", stale: false };
        }
    });
    try {
        await service.start();
        assert.equal(service.health().ok, false);
        assert.equal(fs.lstatSync(fixture.socketPath).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(victim, "utf8"), "keep-me");
    } finally {
        await service.stop();
        fs.unlinkSync(fixture.socketPath);
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("RCS refresh IPC shutdown drains already accepted refresh work", async () => {
    const fixture = makeSocketPath();
    const { logger } = recordingLogger();
    let started!: () => void;
    const didStart = new Promise<void>(resolve => {
        started = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => {
        release = resolve;
    });
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        drainTimeoutMs: 2_000,
        async refresh() {
            started();
            await held;
            return { result: "applied", stale: false };
        }
    });
    try {
        await service.start();
        const response = sendRequest(service.socketPath!, RCS_REFRESH_TRIGGER_REQUEST);
        await didStart;
        let stopped = false;
        const stopping = service.stop().then(() => {
            stopped = true;
        });
        await Promise.resolve();
        assert.equal(stopped, false);
        release();
        assert.equal((await response).result, "applied");
        await stopping;
        assert.equal(stopped, true);
    } finally {
        release();
        await service.stop();
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});

test("RCS refresh IPC shutdown has a finite drain bound for wedged accepted work", async () => {
    const fixture = makeSocketPath();
    const { logger, lines } = recordingLogger();
    let started!: () => void;
    const didStart = new Promise<void>(resolve => {
        started = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => {
        release = resolve;
    });
    const service = new RcsRefreshIpcService({
        socketPath: fixture.socketPath,
        logger,
        drainTimeoutMs: 25,
        async refresh() {
            started();
            await held;
            return { result: "applied", stale: false };
        }
    });
    try {
        await service.start();
        const response = sendRequest(service.socketPath!, RCS_REFRESH_TRIGGER_REQUEST).catch(() => undefined);
        await didStart;
        const before = Date.now();
        await assert.rejects(service.stop(), /RCS refresh IPC shutdown did not complete/);
        assert.ok(Date.now() - before < 1_000, "a wedged action must not make shutdown unbounded");
        assert.ok(lines.some(line => line.includes("drain timed out")));
        await response;
    } finally {
        release();
        await service.stop();
        fs.rmSync(fixture.directory, { recursive: true, force: true });
    }
});
