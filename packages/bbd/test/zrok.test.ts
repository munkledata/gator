import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ZrokTunnel, type ChildHandle, type SpawnOptions, type ZrokSettings } from "../src/networking/ZrokTunnel";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const execFileAsync = promisify(execFile);
const DUMP_CHILD = path.resolve(import.meta.dirname, "fixtures/dump-child-process.mjs");
// ZrokTunnel now admits only a real executable resolved to an absolute path. Tests inject the
// child implementation, so Node itself is a safe, portable executable used only for admission.
const TEST_ZROK_EXECUTABLE = process.execPath;

class CapturingLogger implements Logger {
    readonly calls: { level: string; args: unknown[] }[] = [];

    #record(level: string, msg: string, args: unknown[]): void {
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

function assertSafeZrokLogs(logger: CapturingLogger, privateCanaries: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the hostile input must traverse a retained zrok log");
    for (const call of logger.calls) {
        assert.equal(call.args.length, 1, `${call.level} must receive exactly one reviewed argument`);
        assert.equal(typeof call.args[0], "string", `${call.level} must receive one reviewed string`);
    }
    const text = logger.calls.map(call => String(call.args[0])).join("\n");
    for (const canary of privateCanaries) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
    return text;
}

function fakeChild(exitOnSignal: "SIGTERM" | "SIGKILL" | null = "SIGTERM") {
    const stdoutListeners = new Set<(c: unknown) => void>();
    const stderrListeners = new Set<(c: unknown) => void>();
    const exitListeners = new Set<(c: unknown) => void>();
    const closeListeners = new Set<(c: unknown) => void>();
    const errorListeners = new Set<(error: unknown) => void>();
    const state = {
        killed: false,
        command: "",
        args: [] as string[],
        signals: [] as string[],
        exitOnSignal,
        killResult: true,
        killError: null as unknown,
        listenerError: null as unknown
    };
    const emitExit = (code: unknown): void => {
        for (const listener of [...exitListeners]) listener(code);
    };
    const child: ChildHandle = {
        stdout: {
            on: (_e, cb) => {
                if (state.listenerError) throw state.listenerError;
                stdoutListeners.add(cb);
            },
            off: (_e, cb) => void stdoutListeners.delete(cb)
        },
        stderr: {
            on: (_e, cb) => stderrListeners.add(cb),
            off: (_e, cb) => void stderrListeners.delete(cb)
        },
        on: (e, cb) => {
            if (e === "exit") exitListeners.add(cb);
            if (e === "close") closeListeners.add(cb);
            if (e === "error") errorListeners.add(cb);
        },
        off: (e, cb) => {
            if (e === "exit") exitListeners.delete(cb);
            if (e === "close") closeListeners.delete(cb);
            if (e === "error") errorListeners.delete(cb);
        },
        kill: signal => {
            if (state.killError) throw state.killError;
            state.killed = true;
            state.signals.push(signal ?? "default");
            if (state.killResult && signal === state.exitOnSignal) emitExit(signal === "SIGTERM" ? 0 : null);
            return state.killResult;
        }
    };
    return {
        child,
        state,
        emitStdout: (s: unknown) => {
            for (const listener of [...stdoutListeners]) listener(s);
        },
        emitStderr: (s: unknown) => {
            for (const listener of [...stderrListeners]) listener(s);
        },
        emitError: (error: unknown) => {
            if (errorListeners.size === 0) throw error;
            for (const listener of [...errorListeners]) listener(error);
        },
        emitExit,
        emitClose: (code: unknown) => {
            for (const listener of [...closeListeners]) listener(code);
        }
    };
}

function publicEndpointSignal(url: string): string {
    return `time=reviewed level=info msg="access your zrok share at the following endpoints:\n ${url}"\n`;
}

function reservedEndpointSignal(url: string): string {
    return `time=reviewed level=info msg="access your zrok share: ${url}"\n`;
}

function makeTunnel(settings: ZrokSettings, logger: Logger = silent) {
    const urls: string[] = [];
    const fc = fakeChild();
    let spawnOptions: SpawnOptions | undefined;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => settings,
        onUrl: u => void urls.push(u),
        logger,
        spawn: (cmd, args, opts) => {
            fc.state.command = cmd;
            fc.state.args = args;
            spawnOptions = opts;
            return fc.child;
        }
    });
    return { tunnel, urls, fc, spawnOptions: () => spawnOptions };
}

test("zrok tunnel spawns a public share from an existing enrollment and parses the public URL", async () => {
    const token = "ZROK_ACCOUNT_TOKEN_CANARY_7f01";
    const backendPath = "ZROK_BACKEND_PATH_CANARY_1a93";
    const backendQueryToken = "ZROK_BACKEND_QUERY_TOKEN_CANARY_33bc";
    const backendTarget = `https://backend.invalid/${backendPath}?token=${backendQueryToken}`;
    const publicPath = "ZROK_PUBLIC_URL_PATH_CANARY_29e8";
    const publicQueryToken = "ZROK_PUBLIC_URL_QUERY_TOKEN_CANARY_b710";
    const publicUrl = `https://abc123.share.zrok.io/${publicPath}?token=${publicQueryToken}`;
    const privateOutput = "ZROK_PROCESS_OUTPUT_PROSE_CANARY_d177";
    const logger = new CapturingLogger();
    const t = makeTunnel({ enabled: true, backendTarget }, logger);
    await t.tunnel.start();
    const readiness = t.tunnel.waitForReadiness();
    assert.equal(t.tunnel.readinessStatus(), "pending");
    assert.equal(t.fc.state.command, TEST_ZROK_EXECUTABLE);
    assert.deepEqual(t.fc.state.args, ["share", "public", backendTarget, "--headless", "--open", "--force-local"]);

    t.fc.emitStdout(`${privateOutput}\n${publicEndpointSignal(publicUrl)}`);
    assert.deepEqual(await readiness, { status: "ready" });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(t.tunnel.readinessStatus(), "ready");
    assert.deepEqual(t.urls, [publicUrl]);
    assert.equal(t.tunnel.currentUrl(), publicUrl);
    assert.equal(t.tunnel.isRunning(), true);

    // Duplicate lines don't re-fire onUrl.
    t.fc.emitStdout(reservedEndpointSignal("https://ignored.share.zrok.io"));
    assert.equal(t.urls.length, 1);

    assert.deepEqual(
        assertSafeZrokLogs(logger, [
            token,
            backendTarget,
            backendPath,
            backendQueryToken,
            publicUrl,
            publicPath,
            publicQueryToken,
            privateOutput
        ]).split("\n"),
        [
            "zrok tunnel start requested; mode=public result=spawn_requested",
            "zrok tunnel ready; result=public_url_observed"
        ]
    );
    await t.tunnel.stop();
});

test("zrok accepts one split headless endpoint signal and ignores HTTPS noise", async () => {
    const fc = fakeChild();
    const noiseUrl = "https://noise.invalid/private-noise";
    const acceptedUrl = "https://split.share.zrok.io/private-endpoint";
    const laterUrl = "https://later.share.zrok.io/ignored";
    const urls: string[] = [];
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: url => void urls.push(url),
        logger: silent,
        spawn: () => fc.child,
        readinessTimeoutMs: 100
    });

    await tunnel.start();
    const readiness = tunnel.waitForReadiness();
    fc.emitStderr(`unrelated provider docs: ${noiseUrl}\n`);
    fc.emitStderr(reservedEndpointSignal(laterUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(tunnel.readinessStatus(), "pending", "reserved-share output is not a public readiness signal");
    assert.deepEqual(urls, []);
    fc.emitStderr('time=reviewed level=info msg="access your zrok share at the foll');
    fc.emitStderr("owing endpoints:\n https://split.share.zrok.io/private-");
    fc.emitStderr('endpoint"\n');
    assert.deepEqual(await readiness, { status: "ready" });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(urls, [acceptedUrl]);
    assert.equal(tunnel.currentUrl(), acceptedUrl);

    fc.emitStdout("x".repeat(9_000));
    fc.emitStdout(`\n${reservedEndpointSignal(laterUrl)}`);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(urls, [acceptedUrl], "only the first reviewed endpoint is accepted per generation");
    await tunnel.stop();
});

test("zrok contains synchronous and async public-URL callback failures", async () => {
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const token = "ZROK_CALLBACK_ACCOUNT_TOKEN_CANARY_5640";
    const backendTarget = "/private/ZROK_CALLBACK_BACKEND_PATH_CANARY_e98c?credential=hidden";
    const firstUrl = "https://first.share.zrok.io/ZROK_CALLBACK_URL_PATH_CANARY_af73?token=first-secret";
    const secondUrl = "https://second.share.zrok.io/private?token=ZROK_CALLBACK_URL_TOKEN_CANARY_02a9";
    const syncPrivateProse = "ZROK_SYNC_CALLBACK_PRIVATE_PROSE_CANARY_59cd";
    const asyncPrivateProse = "ZROK_ASYNC_CALLBACK_PRIVATE_PROSE_CANARY_ab81";
    const privateErrorPath = "/Users/private/ZROK_CALLBACK_ERROR_PATH_CANARY_489e";
    const syncError = Object.assign(new Error(syncPrivateProse), { code: "EIO", path: privateErrorPath });
    const asyncError = Object.assign(new Error(asyncPrivateProse), {
        code: "ETIMEDOUT",
        command: `zrok publish --token ZROK_CALLBACK_COMMAND_TOKEN_CANARY_7b3f`
    });
    const receivedUrls: string[] = [];
    let calls = 0;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: url => {
            receivedUrls.push(url);
            calls++;
            if (calls === 1) throw syncError;
            return Promise.reject(asyncError);
        },
        logger,
        spawn: (_cmd, args) => {
            fc.state.args = args;
            return fc.child;
        },
        restartDelayMs: () => 0
    });
    process.on("unhandledRejection", onUnhandled);
    try {
        await tunnel.start();
        fc.emitStdout(publicEndpointSignal(firstUrl));
        await new Promise<void>(resolve => setImmediate(resolve));
        fc.emitExit(1);
        await new Promise(resolve => setTimeout(resolve, 5));
        fc.emitStdout(publicEndpointSignal(secondUrl));
        await new Promise<void>(resolve => setImmediate(resolve));

        assert.equal(calls, 2);
        assert.deepEqual(receivedUrls, [firstUrl, secondUrl], "private URLs still reach the persistence callback");
        assert.deepEqual(fc.state.args, ["share", "public", backendTarget, "--headless", "--open", "--force-local"]);
        assert.deepEqual(unhandled, []);
        assert.equal(tunnel.isRunning(), true, "callback failures do not tear down the tunnel");
        const logs = assertSafeZrokLogs(logger, [
            token,
            backendTarget,
            firstUrl,
            secondUrl,
            syncPrivateProse,
            asyncPrivateProse,
            privateErrorPath,
            "ZROK_CALLBACK_COMMAND_TOKEN_CANARY_7b3f"
        ]);
        assert.equal(logs.match(/zrok tunnel URL callback failed/g)?.length, 2);
        assert.match(logs, /zrok tunnel URL callback failed; result=contained; code=EIO/);
        assert.match(logs, /zrok tunnel URL callback failed; result=contained; code=ETIMEDOUT/);
    } finally {
        process.off("unhandledRejection", onUnhandled);
        await tunnel.stop();
    }
});

test("URL callbacks remain serialized across restart generations", async () => {
    const fc = fakeChild();
    const firstUrl = "https://first.share.zrok.io/serialized";
    const secondUrl = "https://second.share.zrok.io/serialized";
    const started: string[] = [];
    const completed: string[] = [];
    const finish = new Map<string, () => void>();
    let persisted: string | null = null;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: url => {
            started.push(url);
            return new Promise<void>(resolve => {
                finish.set(url, () => {
                    persisted = url;
                    completed.push(url);
                    resolve();
                });
            });
        },
        logger: silent,
        spawn: () => fc.child,
        restartDelayMs: () => 0
    });

    await tunnel.start();
    fc.emitStdout(publicEndpointSignal(firstUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [firstUrl]);

    fc.emitExit(1);
    await new Promise(resolve => setTimeout(resolve, 5));
    fc.emitStdout(publicEndpointSignal(secondUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [firstUrl], "the newer callback waits for the older callback to finish");

    finish.get(firstUrl)?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [firstUrl, secondUrl]);
    assert.deepEqual(completed, [firstUrl]);
    finish.get(secondUrl)?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(completed, [firstUrl, secondUrl]);
    assert.equal(persisted, secondUrl, "the newest generation remains the final persisted URL");
    await tunnel.stop();
});

test("stop aborts and drains an active URL callback before returning", async () => {
    const fc = fakeChild();
    const firstUrl = "https://active.share.zrok.io/callback";
    const postStopUrl = "https://post-stop.share.zrok.io/ignored";
    const started: string[] = [];
    let aborted = false;
    let completed = false;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: (url, { signal }) => {
            started.push(url);
            return new Promise<void>(resolve => {
                signal.addEventListener(
                    "abort",
                    () => {
                        aborted = true;
                        queueMicrotask(() => {
                            completed = true;
                            resolve();
                        });
                    },
                    { once: true }
                );
            });
        },
        logger: silent,
        spawn: () => fc.child,
        restartDelayMs: () => 50,
        urlCallbackDrainMs: 50
    });

    await tunnel.start();
    fc.emitStdout(publicEndpointSignal(firstUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [firstUrl]);
    fc.emitExit(1);
    await tunnel.stop();
    assert.equal(aborted, true);
    assert.equal(completed, true, "stop waits for cooperative cancellation to settle");

    fc.emitStdout(publicEndpointSignal(postStopUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [firstUrl], "post-stop output cannot start another callback");
});

test("a hostile URL callback cannot make stop exceed its drain deadline", async () => {
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => new Promise<void>(() => undefined),
        logger,
        spawn: () => fc.child,
        urlCallbackDrainMs: 5
    });

    await tunnel.start();
    fc.emitStdout(publicEndpointSignal("https://hung.share.zrok.io/callback"));
    await new Promise<void>(resolve => setImmediate(resolve));
    const startedAt = Date.now();
    await assert.rejects(tunnel.stop(), {
        name: "ZrokShutdownIncompleteError",
        message: "zrok tunnel shutdown is incomplete"
    });
    assert.ok(Date.now() - startedAt < 250);
    assert.match(
        logger.calls.map(call => String(call.args[0])).join("\n"),
        /zrok tunnel URL callback drain expired; result=detached/
    );
});

test("zrok reserved intent fails closed before binary or process admission", async () => {
    const logger = new CapturingLogger();
    const token = "ZROK_RESERVED_ACCOUNT_TOKEN_CANARY_311d";
    const backendTarget = "ZROK_RESERVED_BACKEND_CANARY_eb8f";
    let spawns = 0;
    const tunnel = new ZrokTunnel({
        binPath: "/missing/ZROK_RESERVED_BINARY_CANARY_0bb4",
        settings: () => ({ enabled: true, reservedShareRequested: true, backendTarget }),
        onUrl: () => undefined,
        logger,
        spawn: () => {
            spawns += 1;
            return fakeChild().child;
        }
    });

    await tunnel.start();
    assert.equal(spawns, 0);
    assert.equal(tunnel.isRunning(), false);
    assert.equal(tunnel.currentUrl(), null);
    assert.equal(tunnel.readinessStatus(), "error");
    assert.deepEqual(await tunnel.waitForReadiness(), { status: "error" });
    assert.equal(
        assertSafeZrokLogs(logger, [token, backendTarget, "ZROK_RESERVED_BINARY_CANARY_0bb4"]),
        "zrok tunnel start skipped; mode=reserved result=unsupported"
    );
});

test("zrok fails closed when the dedicated API-only backend is unavailable", async () => {
    const logger = new CapturingLogger();
    let spawns = 0;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: null }),
        onUrl: () => undefined,
        logger,
        spawn: () => {
            spawns += 1;
            return fakeChild().child;
        }
    });

    await tunnel.start();
    assert.equal(spawns, 0, "the primary listener is never used as a fallback");
    assert.equal(tunnel.isRunning(), false);
    assert.equal(tunnel.readinessStatus(), "error");
    assert.deepEqual(await tunnel.waitForReadiness(), { status: "error" });
    assert.equal(
        assertSafeZrokLogs(logger, ["hidden"]),
        "zrok tunnel start skipped; mode=public result=backend_unavailable"
    );
});

test("zrok does nothing when disabled but permits a tokenless pre-enrolled profile", async () => {
    const off = makeTunnel({ enabled: false, backendTarget: "127.0.0.1:1234" });
    await off.tunnel.start();
    assert.equal(off.tunnel.isRunning(), false);

    const noTok = makeTunnel({ enabled: true, backendTarget: "127.0.0.1:1234" });
    await noTok.tunnel.start();
    assert.equal(noTok.tunnel.isRunning(), true, "an existing local enrollment does not need a saved token");
    assert.deepEqual(noTok.fc.state.args, [
        "share",
        "public",
        "127.0.0.1:1234",
        "--headless",
        "--open",
        "--force-local"
    ]);
    await noTok.tunnel.stop();
});

test("stop kills the child and clears state; exit clears running state", async () => {
    const t = makeTunnel({ enabled: true, backendTarget: "127.0.0.1:1234" });
    await t.tunnel.start();
    const readiness = t.tunnel.waitForReadiness();
    t.fc.emitStdout(publicEndpointSignal("https://x.share.zrok.io"));
    await t.tunnel.stop();
    assert.equal(t.fc.state.killed, true);
    assert.deepEqual(t.fc.state.signals, ["SIGTERM"]);
    assert.deepEqual(await readiness, { status: "ready" });
    assert.equal(t.tunnel.isRunning(), false);
    assert.equal(t.tunnel.currentUrl(), null);
    assert.equal(t.tunnel.readinessStatus(), "stopped");
});

test("an unexpected exit auto-restarts the tunnel (with backoff)", async () => {
    let spawns = 0;
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const token = "ZROK_PROCESS_ACCOUNT_TOKEN_CANARY_3d74";
    const backendTarget = "/private/ZROK_PROCESS_BACKEND_PATH_CANARY_6bc2?token=backend-secret";
    const privateErrorProse = "ZROK_PROCESS_ERROR_PROSE_CANARY_938f";
    const privateCommand = "zrok share /Users/private/ZROK_PROCESS_COMMAND_PATH_CANARY_3ea5 --token hidden";
    const processError = Object.assign(new Error(privateErrorProse), {
        code: "ECONNRESET",
        command: privateCommand,
        stdout: "ZROK_PROCESS_STDOUT_CANARY_c2d9"
    });
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: () => undefined,
        logger,
        spawn: (_cmd, args) => {
            spawns += 1;
            fc.state.args = args;
            return fc.child;
        },
        restartDelayMs: () => 0 // fire the restart on the next macrotask
    });
    await tunnel.start();
    const readiness = tunnel.waitForReadiness();
    assert.equal(spawns, 1);
    fc.emitError(processError);
    assert.deepEqual(await readiness, { status: "error" });
    assert.equal(tunnel.readinessStatus(), "error");
    fc.emitExit(23); // unexpected drop → should schedule a restart
    await new Promise(r => setTimeout(r, 5));
    assert.equal(spawns, 2, "tunnel respawned after an unexpected exit");
    assert.deepEqual(fc.state.args, ["share", "public", backendTarget, "--headless", "--open", "--force-local"]);
    assert.deepEqual(
        assertSafeZrokLogs(logger, [
            token,
            backendTarget,
            privateErrorProse,
            privateCommand,
            "ZROK_PROCESS_STDOUT_CANARY_c2d9"
        ]).split("\n"),
        [
            "zrok tunnel start requested; mode=public result=spawn_requested",
            "zrok tunnel process error; result=reported; code=ECONNRESET",
            "zrok tunnel process exited; result=restart_pending; exitCode=23",
            "zrok tunnel restart scheduled; attempt=1 delay_ms=0 result=pending",
            "zrok tunnel start requested; mode=public result=spawn_requested"
        ]
    );
    await tunnel.stop();
});

test("spawn ENOENT error followed by close is terminal without an exit event", async () => {
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const privateProse = "ZROK_ENOENT_CLOSE_PROSE_CANARY_8f11";
    const privatePath = "/private/ZROK_ENOENT_CLOSE_PATH_CANARY_361b/zrok";
    const processError = Object.assign(new Error(privateProse), { code: "ENOENT", path: privatePath });
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger,
        spawn: () => fc.child,
        restartDelayMs: () => 50,
        readinessTimeoutMs: 100
    });

    await tunnel.start();
    const readiness = tunnel.waitForReadiness();
    fc.emitError(processError);
    fc.emitClose(null); // Node emits close, but no exit, when spawning the executable fails.
    assert.deepEqual(await readiness, { status: "error" });
    assert.equal(tunnel.isRunning(), false);
    assert.equal(tunnel.readinessStatus(), "exited");
    await tunnel.stop();
    const logs = assertSafeZrokLogs(logger, [privateProse, privatePath]);
    assert.match(logs, /zrok tunnel process error; result=reported; code=ENOENT/);
    assert.match(logs, /zrok tunnel process exited; result=restart_pending; details=omitted/);
});

test("start() does nothing when the zrok binary is missing", async () => {
    let spawns = 0;
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const missingBinary = "/no/such/ZROK_MISSING_BINARY_PATH_CANARY_f320/zrok";
    const token = "ZROK_MISSING_BINARY_TOKEN_CANARY_47da";
    const backendTarget = "ZROK_MISSING_BINARY_BACKEND_CANARY_d9a2";
    const tunnel = new ZrokTunnel({
        binPath: missingBinary, // real path check → fs.existsSync false → unavailable
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: () => undefined,
        logger,
        spawn: (_cmd, args) => {
            spawns += 1;
            fc.state.args = args;
            return fc.child;
        }
    });
    assert.equal(tunnel.isAvailable(), false);
    await tunnel.start();
    assert.equal(spawns, 0, "no share is spawned without the binary");
    assert.equal(tunnel.isRunning(), false);
    assert.equal(
        assertSafeZrokLogs(logger, [missingBinary, token, backendTarget]),
        "zrok tunnel start skipped; result=binary_missing"
    );
});

test("start() propagates a spawn failure without logging private process details", async () => {
    const logger = new CapturingLogger();
    const token = "ZROK_START_FAILURE_ACCOUNT_TOKEN_CANARY_751a";
    const backendPath = "ZROK_START_FAILURE_BACKEND_PATH_CANARY_8a2e";
    const backendQueryToken = "ZROK_START_FAILURE_QUERY_TOKEN_CANARY_f174";
    const backendTarget = `https://backend.invalid/${backendPath}?token=${backendQueryToken}`;
    const privateErrorProse = "ZROK_START_FAILURE_PRIVATE_PROSE_CANARY_f88c";
    const privateErrorPath = "/Users/private/ZROK_START_FAILURE_ERROR_PATH_CANARY_2d5a/zrok";
    const privateCommand = `zrok share ${backendTarget} --credential=hidden`;
    const spawnError = Object.assign(new Error(privateErrorProse), {
        code: "EACCES",
        path: privateErrorPath,
        command: privateCommand,
        stderr: "ZROK_START_FAILURE_STDERR_CANARY_927f"
    });
    let receivedCommand: string | undefined;
    let receivedArgs: string[] | undefined;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: () => undefined,
        logger,
        spawn: (command, args) => {
            receivedCommand = command;
            receivedArgs = args;
            throw spawnError;
        }
    });

    let caught: unknown;
    try {
        await tunnel.start();
    } catch (error) {
        caught = error;
    }

    assert.equal(caught, spawnError, "the original start failure still reaches the caller");
    assert.equal(receivedCommand, TEST_ZROK_EXECUTABLE);
    assert.deepEqual(receivedArgs, ["share", "public", backendTarget, "--headless", "--open", "--force-local"]);
    assert.equal(tunnel.isRunning(), false);
    assert.deepEqual(
        assertSafeZrokLogs(logger, [
            token,
            backendTarget,
            backendPath,
            backendQueryToken,
            privateErrorProse,
            privateErrorPath,
            privateCommand,
            "ZROK_START_FAILURE_STDERR_CANARY_927f"
        ]).split("\n"),
        [
            "zrok tunnel start requested; mode=public result=spawn_requested",
            "zrok tunnel start failed; mode=public result=not_running; code=EACCES"
        ]
    );
});

test("a restart start failure is contained and omits unsafe delay and error data", async () => {
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const token = "ZROK_RESTART_FAILURE_ACCOUNT_TOKEN_CANARY_eaa7";
    const backendTarget = "ZROK_RESTART_FAILURE_BACKEND_CANARY_50ef";
    const privateErrorProse = "ZROK_RESTART_FAILURE_PRIVATE_PROSE_CANARY_d15b";
    const privateErrorPath = "/private/ZROK_RESTART_FAILURE_ERROR_PATH_CANARY_8329/zrok";
    const restartError = Object.assign(new Error(privateErrorProse), {
        code: "ENOENT",
        path: privateErrorPath,
        command: `zrok share ${backendTarget}`
    });
    let spawns = 0;
    let resolveThirdSpawn!: () => void;
    const thirdSpawn = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("automatic zrok retry did not reach the third spawn")), 1_000);
        timer.unref?.();
        resolveThirdSpawn = () => {
            clearTimeout(timer);
            resolve();
        };
    });
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: () => undefined,
        logger,
        spawn: (_command, args) => {
            spawns += 1;
            fc.state.args = args;
            if (spawns === 2) throw restartError;
            if (spawns === 3) resolveThirdSpawn();
            return fc.child;
        },
        restartDelayMs: () => 0.5
    });

    await tunnel.start();
    fc.emitExit(41);
    await thirdSpawn;

    assert.equal(spawns, 3, "a failed automatic spawn consumes one attempt and continues retrying");
    assert.deepEqual(fc.state.args, ["share", "public", backendTarget, "--headless", "--open", "--force-local"]);
    assert.equal(tunnel.isRunning(), true);
    assert.deepEqual(
        assertSafeZrokLogs(logger, [
            token,
            backendTarget,
            privateErrorProse,
            privateErrorPath,
            `zrok share ${backendTarget}`
        ]).split("\n"),
        [
            "zrok tunnel start requested; mode=public result=spawn_requested",
            "zrok tunnel process exited; result=restart_pending; exitCode=41",
            "zrok tunnel restart scheduled; attempt=1 delay_ms=omitted result=pending",
            "zrok tunnel start requested; mode=public result=spawn_requested",
            "zrok tunnel start failed; mode=public result=not_running; code=ENOENT",
            "zrok tunnel restart failed; attempt=1 result=not_running; code=ENOENT",
            "zrok tunnel restart scheduled; attempt=2 delay_ms=omitted result=pending",
            "zrok tunnel start requested; mode=public result=spawn_requested"
        ]
    );
    await tunnel.stop();
});

test("automatic spawn failures continue retrying but remain capped", async () => {
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const privateProse = "ZROK_RETRY_SPAWN_PROSE_CANARY_770c";
    const privatePath = "/private/ZROK_RETRY_SPAWN_PATH_CANARY_ad17/zrok";
    const spawnError = Object.assign(new Error(privateProse), { code: "ENOENT", path: privatePath });
    let spawns = 0;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger,
        spawn: () => {
            spawns += 1;
            if (spawns > 1) throw spawnError;
            return fc.child;
        },
        restartDelayMs: () => 0
    });

    await tunnel.start();
    fc.emitExit(1);
    // Wait for the retry loop's own last step, the failure-cap log line, instead of a fixed time,
    // so a busy machine only makes this test slower (up to the 2 s limit).
    const deadline = Date.now() + 2_000;
    while (!logger.calls.some(call => String(call.args[0]).includes("result=failure_cap"))) {
        assert.ok(Date.now() < deadline, "the automatic zrok retries never reached their cap");
        await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.equal(spawns, 7, "six bounded restart attempts follow the initial process");
    assert.equal(tunnel.isRunning(), false);
    // No restart timer is left after the cap, so no eighth spawn can follow.
    assert.equal(tunnel.health().detail, "zrok tunnel is not running");
    const logs = assertSafeZrokLogs(logger, [privateProse, privatePath]);
    assert.equal(logs.match(/zrok tunnel restart failed/g)?.length, 6);
    assert.match(logs, /zrok tunnel restart stopped; attempts=6 result=failure_cap/);
    await tunnel.stop();
});

test("zrok readiness has a finite timeout and can later become ready", async () => {
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const token = "ZROK_READINESS_TOKEN_CANARY_17cc";
    const backendTarget = "/private/ZROK_READINESS_BACKEND_CANARY_a250?token=hidden";
    const publicUrl = "https://ready.share.zrok.io/ZROK_READINESS_URL_CANARY_634a?token=private";
    const urls: string[] = [];
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: url => void urls.push(url),
        logger,
        spawn: () => fc.child,
        readinessTimeoutMs: 5
    });

    await tunnel.start();
    const firstOutcome = tunnel.waitForReadiness();
    assert.deepEqual(await firstOutcome, { status: "timed_out" });
    assert.equal(tunnel.readinessStatus(), "timed_out");
    assert.equal(tunnel.isRunning(), true, "a slow optional tunnel does not take down the daemon");

    fc.emitStdout(publicEndpointSignal(publicUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(tunnel.readinessStatus(), "ready");
    assert.deepEqual(await tunnel.waitForReadiness(), { status: "ready" });
    assert.deepEqual(urls, [publicUrl]);
    const logs = assertSafeZrokLogs(logger, [token, backendTarget, publicUrl]);
    assert.match(logs, /zrok tunnel readiness expired; result=timeout/);
    assert.match(logs, /zrok tunnel ready; result=public_url_observed/);
    await tunnel.stop();
});

test("an exit before the first URL settles readiness and stop suppresses the queued restart", async () => {
    const fc = fakeChild();
    const logger = new CapturingLogger();
    let spawns = 0;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger,
        spawn: () => {
            spawns += 1;
            return fc.child;
        },
        restartDelayMs: () => 50,
        readinessTimeoutMs: 100
    });

    await tunnel.start();
    const readiness = tunnel.waitForReadiness();
    fc.emitExit(17);
    assert.deepEqual(await readiness, { status: "exited" });
    assert.equal(tunnel.readinessStatus(), "exited");
    assert.equal(tunnel.isRunning(), false);
    await tunnel.stop();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(spawns, 1, "stop cancels a restart already waiting in backoff");
});

test("stop waits for terminal evidence after SIGTERM and an error event is metadata only", async () => {
    const fc = fakeChild(null);
    let spawns = 0;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger: silent,
        spawn: () => {
            spawns += 1;
            return fc.child;
        },
        stopGraceMs: 100,
        stopKillTimeoutMs: 20
    });

    await tunnel.start();
    let settled = false;
    const stopping = tunnel.stop();
    assert.equal(tunnel.stop(), stopping, "concurrent callers share the exact shutdown promise");
    void stopping.then(
        () => {
            settled = true;
        },
        () => {
            settled = true;
        }
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(fc.state.signals, ["SIGTERM"]);
    fc.emitError(Object.assign(new Error("ZROK_ERROR_ONLY_PROSE_CANARY_b49c"), { code: "EPIPE" }));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, "an error event is not proof that the child exited");
    assert.equal(tunnel.isRunning(), true);

    fc.emitClose(0);
    await stopping;
    assert.equal(tunnel.isRunning(), false);
    fc.emitExit(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(spawns, 1, "a duplicate terminal event cannot schedule a restart after stop");
});

test("stop escalates to SIGKILL and observes the forced exit", async () => {
    const fc = fakeChild("SIGKILL");
    const logger = new CapturingLogger();
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger,
        spawn: () => fc.child,
        stopGraceMs: 5,
        stopKillTimeoutMs: 20
    });

    await tunnel.start();
    const firstStop = tunnel.stop();
    assert.equal(tunnel.stop(), firstStop, "concurrent callers share one TERM-to-KILL sequence");
    await firstStop;
    assert.deepEqual(fc.state.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(tunnel.isRunning(), false);
    assert.match(
        logger.calls.map(call => String(call.args[0])).join("\n"),
        /zrok tunnel stop escalating; signal=SIGKILL result=grace_expired/
    );
});

test("an unconfirmed stop stays fail-closed until late terminal evidence releases ownership", async () => {
    const oldChild = fakeChild(null);
    const newChild = fakeChild("SIGTERM");
    const logger = new CapturingLogger();
    const token = "ZROK_NO_EXIT_TOKEN_CANARY_2902";
    const backendTarget = "/private/ZROK_NO_EXIT_BACKEND_CANARY_d8a2?token=hidden";
    const oldUrl = "https://stale.share.zrok.io/ZROK_NO_EXIT_URL_CANARY_004d?token=private";
    const newUrl = "https://fresh.share.zrok.io/ZROK_FRESH_URL_CANARY_0e21";
    const lateErrorProse = "ZROK_NO_EXIT_LATE_ERROR_PROSE_CANARY_b28d";
    const lateErrorPath = "/private/ZROK_NO_EXIT_LATE_ERROR_PATH_CANARY_08ac/zrok";
    const urls: string[] = [];
    let spawns = 0;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: url => void urls.push(url),
        logger,
        spawn: () => (++spawns === 1 ? oldChild.child : newChild.child),
        restartDelayMs: () => 0,
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });

    await tunnel.start();
    oldChild.emitStdout(publicEndpointSignal(oldUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(tunnel.currentUrl(), oldUrl);
    assert.equal(tunnel.readinessStatus(), "ready");

    const startedAt = Date.now();
    const firstStop = tunnel.stop();
    assert.equal(tunnel.stop(), firstStop, "concurrent stop calls share one bounded shutdown");
    await assert.rejects(firstStop, {
        name: "ZrokShutdownIncompleteError",
        message: "zrok tunnel shutdown is incomplete"
    });
    assert.ok(Date.now() - startedAt < 250, "hostile shutdown remains bounded");
    assert.deepEqual(oldChild.state.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(tunnel.isRunning(), true, "an unconfirmed child remains owned");
    assert.equal(tunnel.currentUrl(), oldUrl, "a failed stop does not erase the owned URL");
    assert.equal(tunnel.readinessStatus(), "error", "the owned run reports fixed shutdown failure");
    assert.deepEqual(await tunnel.waitForReadiness(), { status: "error" });
    assert.equal(tunnel.stop(), firstStop, "the rejected stop promise remains the admission fence");
    await assert.rejects(tunnel.stop(), { message: "zrok tunnel shutdown is incomplete" });
    assert.deepEqual(oldChild.state.signals, ["SIGTERM", "SIGKILL"], "retries do not re-signal the same run");
    await assert.rejects(tunnel.start(), { message: "zrok tunnel shutdown is incomplete" });
    assert.equal(spawns, 1, "start cannot overlap an owned child with no terminal evidence");

    assert.doesNotThrow(() =>
        oldChild.emitError(Object.assign(new Error(lateErrorProse), { code: "EPIPE", path: lateErrorPath }))
    );
    assert.equal(tunnel.isRunning(), true, "error metadata alone does not release ownership");
    oldChild.emitClose(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(tunnel.isRunning(), false, "a late close releases the retained owner");
    assert.equal(tunnel.currentUrl(), null);
    assert.equal(tunnel.readinessStatus(), "stopped");

    await tunnel.start();
    assert.equal(spawns, 2);
    assert.equal(tunnel.isRunning(), true);
    newChild.emitStdout(publicEndpointSignal(newUrl));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(urls, [oldUrl, newUrl]);
    assert.equal(tunnel.currentUrl(), newUrl);

    oldChild.emitStdout(publicEndpointSignal("https://ignored-old.share.zrok.io"));
    oldChild.emitExit(1);
    oldChild.emitClose(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(urls, [oldUrl, newUrl], "stale output and duplicate terminals cannot mutate the new run");
    assert.equal(tunnel.currentUrl(), newUrl);
    await tunnel.stop();

    const logs = assertSafeZrokLogs(logger, [token, backendTarget, oldUrl, newUrl, lateErrorProse, lateErrorPath]);
    assert.match(logs, /zrok tunnel stop deadline expired; result=shutdown_incomplete/);
    assert.equal(logs.includes("result=detached"), false);
});

test("listener, false signal, and throwing signal failures stay owned and expose no hostile details", async () => {
    const listenerChild = fakeChild();
    const logger = new CapturingLogger();
    const listenerProse = "ZROK_LISTENER_ERROR_PROSE_CANARY_39cc";
    const listenerPath = "/private/ZROK_LISTENER_ERROR_PATH_CANARY_062a/zrok";
    const listenerError = Object.assign(new Error(listenerProse), { code: "EIO", path: listenerPath });
    listenerChild.state.listenerError = listenerError;
    const listenerTunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger,
        spawn: () => listenerChild.child,
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });
    await assert.rejects(listenerTunnel.start(), error => error === listenerError);
    assert.equal(listenerTunnel.isRunning(), false);

    const falseChild = fakeChild(null);
    falseChild.state.killResult = false;
    const falseTunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger,
        spawn: () => falseChild.child,
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });
    await falseTunnel.start();
    await assert.rejects(falseTunnel.stop(), { message: "zrok tunnel shutdown is incomplete" });
    assert.equal(falseTunnel.isRunning(), true);
    assert.deepEqual(falseChild.state.signals, ["SIGTERM", "SIGKILL"]);
    falseChild.emitExit(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(falseTunnel.isRunning(), false);

    const killChild = fakeChild(null);
    const killProse = "ZROK_KILL_ERROR_PROSE_CANARY_c8e1";
    const killPath = "/private/ZROK_KILL_ERROR_PATH_CANARY_2118/zrok";
    killChild.state.killError = Object.assign(new Error(killProse), { code: "EPERM", path: killPath });
    const killTunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger,
        spawn: () => killChild.child,
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });
    await killTunnel.start();
    await assert.rejects(killTunnel.stop(), {
        name: "ZrokShutdownIncompleteError",
        message: "zrok tunnel shutdown is incomplete"
    });
    assert.equal(killTunnel.isRunning(), true);
    killChild.emitClose(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(killTunnel.isRunning(), false);
    const logs = assertSafeZrokLogs(logger, [listenerProse, listenerPath, killProse, killPath]);
    assert.match(logs, /zrok tunnel start failed; mode=public result=listener_setup_failed; code=EIO/);
    assert.match(logs, /zrok tunnel stop signal failed; signal=SIGTERM result=contained; code=EPERM/);
    assert.match(logs, /zrok tunnel stop signal failed; signal=SIGKILL result=contained; code=EPERM/);
});

test("zrok token and daemon credentials are absent from the real child argv and environment", async () => {
    const token = "zrok-enrollment-token";
    const environment: NodeJS.ProcessEnv = {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        BBD_PASSWORD: "admin-password",
        BBD_LOCAL_AUTH: "local-admin-token",
        BBD_UI_SESSION: "renderer-session-token",
        BBD_PA_SECRET: "private-api-secret",
        APPLE_APP_SPECIFIC_PASSWORD: "signing-password",
        AWS_SECRET_ACCESS_KEY: "cloud-secret",
        CLOUDFLARE_API_TOKEN: "cloudflare-token",
        GITHUB_TOKEN: "github-token",
        NPM_TOKEN: "npm-token",
        SSH_AUTH_SOCK: "/private/tmp/agent.sock",
        NODE_OPTIONS: "--require=/tmp/untrusted.cjs",
        DYLD_INSERT_LIBRARIES: "/tmp/untrusted.dylib"
    };
    const fc = fakeChild();
    let spawnOptions: SpawnOptions | undefined;
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget: "127.0.0.1:1234" }),
        onUrl: () => undefined,
        logger: silent,
        environment,
        spawn: (_cmd, args, opts) => {
            fc.state.args = args;
            spawnOptions = opts;
            return fc.child;
        }
    });
    await tunnel.start();
    assert.ok(spawnOptions, "zrok share spawn options were captured");

    const { stdout } = await execFileAsync(process.execPath, [DUMP_CHILD, ...fc.state.args], {
        env: spawnOptions.env
    });
    const dump = JSON.parse(stdout) as { argv: string[]; env: NodeJS.ProcessEnv };
    assert.equal(dump.argv.includes(token), false, "the zrok token is not in argv");
    assert.equal(Object.values(dump.env).includes(token), false, "the zrok token is not in env");
    for (const key of [
        "BBD_PASSWORD",
        "BBD_LOCAL_AUTH",
        "BBD_UI_SESSION",
        "BBD_PA_SECRET",
        "APPLE_APP_SPECIFIC_PASSWORD",
        "AWS_SECRET_ACCESS_KEY",
        "CLOUDFLARE_API_TOKEN",
        "GITHUB_TOKEN",
        "NPM_TOKEN",
        "SSH_AUTH_SOCK",
        "NODE_OPTIONS",
        "DYLD_INSERT_LIBRARIES"
    ]) {
        assert.equal(dump.env[key], undefined, `${key} must not reach zrok`);
    }
    assert.equal(dump.env.HOME, environment.HOME, "ordinary runtime context remains available");
    assert.deepEqual(dump.argv, ["share", "public", "127.0.0.1:1234", "--headless", "--open", "--force-local"]);
    await tunnel.stop();
});

test("auto-restart caps unexpected exits and a later explicit start resets the budget", async () => {
    let spawns = 0;
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const token = "ZROK_RESTART_CAP_ACCOUNT_TOKEN_CANARY_17ac";
    const backendTarget = "/private/ZROK_RESTART_CAP_BACKEND_PATH_CANARY_a086?token=hidden";
    const hostileExitCanary = "ZROK_HOSTILE_EXIT_PROSE_CANARY_c19e";
    const hostileExit = {
        toString: () => hostileExitCanary,
        privateStatus: hostileExitCanary
    };
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: () => undefined,
        logger,
        spawn: () => {
            spawns += 1;
            return fc.child;
        },
        restartDelayMs: () => 0
    });
    await tunnel.start();
    assert.equal(spawns, 1);
    // Drop each actual generation once. The seventh active child reaches the restart cap.
    for (let i = 0; i < 7; i += 1) {
        fc.emitExit(i === 6 ? hostileExit : 1);
        await new Promise(r => setTimeout(r, 2));
    }
    fc.emitExit(1); // no listener remains after the final generation exits
    // 1 initial spawn + MAX_RESTARTS (6) respawns, then it stops trying.
    assert.equal(spawns, 7, "respawns cap at MAX_RESTARTS + 1 then give up");
    const logs = assertSafeZrokLogs(logger, [token, backendTarget, hostileExitCanary]);
    for (let attempt = 1; attempt <= 6; attempt += 1) {
        assert.match(logs, new RegExp(`zrok tunnel restart scheduled; attempt=${attempt} delay_ms=0 result=pending`));
    }
    assert.match(logs, /zrok tunnel process exited; result=restart_pending; exitCode=1/);
    assert.match(logs, /zrok tunnel process exited; result=restart_pending; details=omitted/);
    assert.match(logs, /zrok tunnel restart stopped; attempts=6 result=failure_cap/);

    await tunnel.start();
    assert.equal(spawns, 8, "a genuine manual start is allowed after the automatic retry cap");
    fc.emitExit(1);
    await new Promise(r => setTimeout(r, 2));
    assert.equal(spawns, 9, "the manual start receives a fresh automatic retry budget");
    await tunnel.stop();
});

test("stop() prevents an auto-restart", async () => {
    let spawns = 0;
    const fc = fakeChild();
    const logger = new CapturingLogger();
    const token = "ZROK_STOP_ACCOUNT_TOKEN_CANARY_ce90";
    const backendTarget = "/private/ZROK_STOP_BACKEND_PATH_CANARY_c014?token=hidden";
    const tunnel = new ZrokTunnel({
        binPath: TEST_ZROK_EXECUTABLE,
        settings: () => ({ enabled: true, backendTarget }),
        onUrl: () => undefined,
        logger,
        spawn: () => {
            spawns += 1;
            return fc.child;
        },
        restartDelayMs: () => 0
    });
    await tunnel.start();
    await tunnel.stop();
    fc.emitExit(0); // exit AFTER stop → must NOT restart
    await new Promise(r => setTimeout(r, 5));
    assert.equal(spawns, 1);
    assert.deepEqual(assertSafeZrokLogs(logger, [token, backendTarget]).split("\n"), [
        "zrok tunnel start requested; mode=public result=spawn_requested",
        "zrok tunnel process exited; result=stopped; exitCode=0"
    ]);
});
