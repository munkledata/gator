import { test } from "node:test";
import assert from "node:assert/strict";
import {
    DAEMON_STARTUP_ERROR_MESSAGE,
    Daemon,
    reportDaemonEntryLog,
    reportDaemonEntryReady,
    reportDaemonEntryStartupFailure,
    type DaemonEntryParentMessage
} from "../src/bootstrap/daemon";
import { BackendStartupError } from "../src/bootstrap/startupFailure";
import { LifecycleShutdownIncompleteError, type Service } from "../src/core/lifecycle";
import { HeadlessHostPlatform, type HostPlatform } from "../src/host-platform/electron-adapter";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { EventBus } from "../src/core/bus";
import { LogBuffer } from "../src/core/logBuffer";

const silent = createConsoleLogger("t", { level: "fatal" });

class CapturingLogger implements Logger {
    readonly calls: { level: string; message: string; args: unknown[] }[] = [];

    constructor(readonly onRecord?: (level: string) => void) {}

    #record(level: string, message: string, args: unknown[]): void {
        this.calls.push({ level, message, args });
        this.onRecord?.(level);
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

function capturedLogText(logger: CapturingLogger): string {
    for (const call of logger.calls) {
        assert.equal(call.args.length, 0, `${call.level} must receive exactly one reviewed string`);
    }
    return logger.calls.map(call => call.message).join("\n");
}

class FakeHost implements HostPlatform {
    readonly kind = "headless" as const;
    quitHandler?: () => Promise<void> | void;
    quitHandlerRemoved = false;
    userDataPath() {
        return "/tmp";
    }
    logsPath() {
        return "/tmp";
    }
    onBeforeQuit(h: () => Promise<void> | void) {
        this.quitHandler = h;
        return () => {
            if (this.quitHandler !== h) return;
            this.quitHandler = undefined;
            this.quitHandlerRemoved = true;
        };
    }
    quit() {}
}

function svc(name: string, log: string[]): Service {
    return { name, start: () => void log.push(`start:${name}`), stop: () => void log.push(`stop:${name}`) };
}

test("daemon starts services in order and wires graceful shutdown to the host", async () => {
    const log: string[] = [];
    const host = new FakeHost();
    const d = new Daemon({ services: [svc("a", log), svc("b", log)], hostPlatform: host, logger: silent });
    await d.start();
    assert.deepEqual(log, ["start:a", "start:b"]);
    assert.ok(host.quitHandler, "onBeforeQuit registered");
    await host.quitHandler!(); // simulate a quit signal
    assert.deepEqual(
        log.filter(l => l.startsWith("stop")),
        ["stop:b", "stop:a"]
    );
    assert.equal(host.quitHandlerRemoved, true);
});

test("headless host removes SIGTERM/SIGINT listeners when its daemon unregisters", () => {
    const beforeTerm = process.listenerCount("SIGTERM");
    const beforeInt = process.listenerCount("SIGINT");
    const host = new HeadlessHostPlatform();
    const unregister = host.onBeforeQuit(() => undefined);
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm + 1);
    assert.equal(process.listenerCount("SIGINT"), beforeInt + 1);

    unregister();
    unregister();
    assert.equal(process.listenerCount("SIGTERM"), beforeTerm);
    assert.equal(process.listenerCount("SIGINT"), beforeInt);
});

test("a failing service rolls back and start throws (no half-init)", async () => {
    const log: string[] = [];
    const logger = new CapturingLogger();
    const privateServiceName = "DAEMON_PRIVATE_SERVICE_NAME_CANARY_b498";
    const privateErrorProse = "DAEMON_START_PRIVATE_PROSE_CANARY_7eb1";
    const privatePath = "/Users/private/DAEMON_START_PATH_CANARY_dbb5/service.sock";
    const privateUrl = "https://daemon.invalid/start?token=DAEMON_START_QUERY_TOKEN_CANARY_42c4";
    const failure = Object.assign(new Error(`${privateErrorProse} ${privateUrl}`), {
        code: "EIO",
        path: privatePath,
        command: `start ${privateServiceName} --credential hidden`
    });
    const failing: Service = {
        name: privateServiceName,
        start: () => {
            throw failure;
        }
    };
    const d = new Daemon({ services: [svc("a", log), failing], hostPlatform: new FakeHost(), logger });
    let caught: unknown;
    try {
        await d.start();
    } catch (error) {
        caught = error;
    }
    assert.equal(caught, failure, "daemon startup still throws the original service error");
    assert.deepEqual(log, ["start:a", "stop:a"]);
    const logs = capturedLogText(logger);
    assert.match(logs, /phase=start; outcome=failed-rollback; serviceOrdinal=2; service=unnamed; code=EIO/);
    for (const canary of [
        privateServiceName,
        privateErrorProse,
        privatePath,
        privateUrl,
        "DAEMON_START_QUERY_TOKEN_CANARY_42c4"
    ]) {
        assert.equal(logs.includes(canary), false, `log leaked ${canary}`);
    }
});

test("daemon rolls back started services when post-start host wiring fails", async t => {
    await t.test("quit-hook registration", async () => {
        const log: string[] = [];
        const failure = new Error("quit-hook registration failed");
        const host = new FakeHost();
        host.onBeforeQuit = () => {
            throw failure;
        };
        const daemon = new Daemon({
            services: [svc("owned", log)],
            hostPlatform: host,
            logger: silent
        });

        await assert.rejects(daemon.start(), error => error === failure);
        assert.deepEqual(log, ["start:owned", "stop:owned"]);
        assert.equal(host.quitHandler, undefined);
    });

    await t.test("ready logging", async () => {
        const log: string[] = [];
        const failure = new Error("ready logging failed");
        const host = new FakeHost();
        class ThrowOnReadyLogger extends CapturingLogger {
            override info(message: string, ...args: unknown[]): void {
                super.info(message, ...args);
                if (message === "daemon started; result=ready") throw failure;
            }
        }
        const daemon = new Daemon({
            services: [svc("owned", log)],
            hostPlatform: host,
            logger: new ThrowOnReadyLogger()
        });

        await assert.rejects(daemon.start(), error => error === failure);
        assert.deepEqual(log, ["start:owned", "stop:owned"]);
        assert.equal(host.quitHandler, undefined);
        assert.equal(host.quitHandlerRemoved, true);
    });
});

test("daemon lifecycle logs omit an untrusted runtime host kind", async () => {
    const host = new FakeHost();
    const hostileHostKind = "DAEMON_HOST_KIND_CANARY_a297 /private/path?token=hidden";
    Object.defineProperty(host, "kind", { value: hostileHostKind });
    const logger = new CapturingLogger();
    const daemon = new Daemon({ services: [], hostPlatform: host, logger });

    await daemon.start();
    await daemon.stop();

    assert.deepEqual(
        logger.calls.map(call => ({ level: call.level, message: call.message, argumentCount: call.args.length })),
        [
            { level: "info", message: "daemon started; result=ready", argumentCount: 0 },
            { level: "info", message: "daemon stopping; result=shutdown_requested", argumentCount: 0 }
        ]
    );
    assert.equal(capturedLogText(logger).includes(hostileHostKind), false);
});

test("daemon entry reports ready details only to the parent seam", () => {
    const order: string[] = [];
    const logger = new CapturingLogger(level => order.push(`log:${level}`));
    const messages: DaemonEntryParentMessage[] = [];
    const port = 49_173;
    const privateAddress = "DAEMON_READY_ADDRESS_CANARY_f928.internal";
    const privatePath = "/Users/private/DAEMON_READY_PATH_CANARY_00aa";
    const shellSettings = {
        hideDockIcon: true,
        startMinimized: false,
        autoLockMac: false,
        privateAddress,
        privatePath
    };

    reportDaemonEntryReady(
        {
            logger,
            postMessage: message => {
                order.push("parent:ready");
                messages.push(message);
            }
        },
        { port, shellSettings }
    );

    assert.deepEqual(order, ["log:info", "parent:ready"]);
    assert.deepEqual(messages, [{ type: "ready", port, shellSettings }]);
    assert.equal(capturedLogText(logger), "bbd backend ready; result=listening");
    for (const canary of [String(port), privateAddress, privatePath]) {
        assert.equal(capturedLogText(logger).includes(canary), false, `log leaked ${canary}`);
    }
});

test("daemon entry forwards sanitized logs through the exact closed parent shape", () => {
    const messages: DaemonEntryParentMessage[] = [];
    const buffer = new LogBuffer(5, () => 123);
    const secret = "DAEMON_RENDERER_LOG_BEARER_CANARY_752c";
    buffer.onPush = entry =>
        reportDaemonEntryLog(
            { postMessage: message => messages.push(message) },
            // The mapping must copy only these two reviewed fields; runtime entries also carry time.
            { message: entry.line, type: entry.level }
        );

    buffer.push("warn", `Authorization: Bearer ${secret}`);

    assert.equal(messages.length, 1);
    assert.deepEqual(Object.keys(messages[0]!).sort(), ["entry", "type"]);
    assert.deepEqual(Object.keys((messages[0] as { entry: object }).entry).sort(), ["message", "type"]);
    assert.equal(messages[0]?.type, "new-log");
    const serialized = JSON.stringify(messages[0]);
    assert.equal(serialized.includes(secret), false, "the LogBuffer sanitizer runs before parent forwarding");
    assert.match(serialized, /\[redacted\]/);
});

test("daemon entry startup failure keeps metadata local and sends fixed public prose", () => {
    const order: string[] = [];
    const logger = new CapturingLogger(level => order.push(`log:${level}`));
    const messages: DaemonEntryParentMessage[] = [];
    const exits: number[] = [];
    const privateProse = "DAEMON_ENTRY_FAILURE_PRIVATE_PROSE_CANARY_e193";
    const privateEnv = "BBD_PASSWORD=DAEMON_ENTRY_ENV_SECRET_CANARY_61c7";
    const privateUrl = "https://startup.invalid/private?token=DAEMON_ENTRY_QUERY_TOKEN_CANARY_8b40";
    const privatePath = "/Users/private/DAEMON_ENTRY_ERROR_PATH_CANARY_76ae/config.db";
    const error = Object.assign(new Error(`${privateProse} ${privateEnv} ${privateUrl}`), {
        code: "EADDRINUSE",
        status: 503,
        path: privatePath,
        address: "DAEMON_ENTRY_ADDRESS_CANARY_dcb3.internal"
    });

    reportDaemonEntryStartupFailure(
        error,
        {
            logger,
            postMessage: message => {
                order.push("parent:error");
                messages.push(message);
            }
        },
        code => {
            order.push("exit");
            exits.push(code);
        }
    );

    assert.deepEqual(order, ["log:error", "parent:error", "exit"]);
    assert.deepEqual(messages, [{ type: "error", message: DAEMON_STARTUP_ERROR_MESSAGE, part: "unknown" }]);
    assert.deepEqual(exits, [1]);
    assert.equal(
        capturedLogText(logger),
        "bbd backend failed to start; result=exiting; part=unknown; error=Error; code=EADDRINUSE status=503"
    );
    const retained = `${capturedLogText(logger)}\n${JSON.stringify(messages)}`;
    for (const canary of [
        privateProse,
        privateEnv,
        "DAEMON_ENTRY_ENV_SECRET_CANARY_61c7",
        privateUrl,
        "DAEMON_ENTRY_QUERY_TOKEN_CANARY_8b40",
        privatePath,
        "DAEMON_ENTRY_ADDRESS_CANARY_dcb3.internal"
    ]) {
        assert.equal(retained.includes(canary), false, `retained startup report leaked ${canary}`);
    }
});

test("daemon entry names the failed part and a reviewed SQLite code, never the error text", () => {
    // Same class name as better-sqlite3's error, so the log can say which kind of error it was.
    class SqliteError extends Error {}
    const privateProse = "DAEMON_ENTRY_SQLITE_PROSE_CANARY_3f8d /Users/private/DAEMON_ENTRY_SQLITE_PATH_CANARY_a2c4";
    const busy = Object.assign(new SqliteError(privateProse), { code: "SQLITE_BUSY" });
    const logger = new CapturingLogger();
    const messages: DaemonEntryParentMessage[] = [];
    const exits: number[] = [];

    reportDaemonEntryStartupFailure(
        new BackendStartupError("settings", busy),
        { logger, postMessage: message => messages.push(message) },
        code => exits.push(code)
    );

    assert.equal(
        capturedLogText(logger),
        "bbd backend failed to start; result=exiting; part=settings; error=SqliteError; sqlite=SQLITE_BUSY; details=omitted"
    );
    assert.deepEqual(messages, [{ type: "error", message: DAEMON_STARTUP_ERROR_MESSAGE, part: "settings" }]);
    assert.deepEqual(exits, [1]);

    // A code that only looks like an SQLite code is dropped like any other unreviewed value.
    const lookalike = new CapturingLogger();
    reportDaemonEntryStartupFailure(
        new BackendStartupError("settings", Object.assign(new SqliteError(privateProse), { code: "SQLITE_PRIVATE_CANARY" })),
        { logger: lookalike },
        () => undefined
    );
    assert.equal(
        capturedLogText(lookalike),
        "bbd backend failed to start; result=exiting; part=settings; error=SqliteError; details=omitted"
    );

    const retained = `${capturedLogText(logger)}\n${capturedLogText(lookalike)}\n${JSON.stringify(messages)}`;
    for (const canary of [
        "DAEMON_ENTRY_SQLITE_PROSE_CANARY_3f8d",
        "DAEMON_ENTRY_SQLITE_PATH_CANARY_a2c4",
        "/Users/private",
        "SQLITE_PRIVATE_CANARY"
    ]) {
        assert.equal(retained.includes(canary), false, `retained startup report leaked ${canary}`);
    }
});

test("constructs with its default logger and headless host platform", async () => {
    const d = new Daemon({ services: [] });
    await d.start();
    assert.deepEqual(await d.health(), {});
    await d.stop();
});

test("daemon stop is idempotent across concurrent and repeated calls", async () => {
    const log: string[] = [];
    let quiesceCount = 0;
    const d = new Daemon({
        services: [svc("owned", log)],
        hostPlatform: new FakeHost(),
        logger: silent,
        beforeServicesStop: () => {
            quiesceCount += 1;
        }
    });
    await Promise.all([d.start(), d.start()]);

    await Promise.all([d.stop(), d.stop()]);
    await d.stop();
    await d.start();
    await d.stop();

    assert.deepEqual(log, ["start:owned", "stop:owned", "start:owned", "stop:owned"]);
    assert.equal(quiesceCount, 2);
});

test("a stop requested during async startup runs after that single start attempt", async () => {
    const log: string[] = [];
    let releaseStart!: () => void;
    let markStartEntered!: () => void;
    const startEntered = new Promise<void>(resolve => {
        markStartEntered = resolve;
    });
    const startGate = new Promise<void>(resolve => {
        releaseStart = resolve;
    });
    const slow: Service = {
        name: "slow",
        start: async () => {
            log.push("start:slow");
            markStartEntered();
            await startGate;
        },
        stop: () => void log.push("stop:slow")
    };
    const daemon = new Daemon({
        services: [slow, svc("later", log)],
        hostPlatform: new FakeHost(),
        logger: silent
    });

    const starting = daemon.start();
    await startEntered;
    const stopping = daemon.stop();
    releaseStart();
    await Promise.all([starting, stopping]);

    assert.deepEqual(log, ["start:slow", "start:later", "stop:later", "stop:slow"]);
});

test("an incomplete startup rollback blocks retry on the same daemon", async () => {
    const startupFailure = new Error("service start failed");
    let startCalls = 0;
    const leaked: Service = {
        name: "leaked",
        start: () => {
            startCalls += 1;
        },
        stop: () => {
            throw new Error("service stop failed");
        }
    };
    const failing: Service = {
        name: "failing",
        start: () => {
            throw startupFailure;
        }
    };
    const daemon = new Daemon({
        services: [leaked, failing],
        hostPlatform: new FakeHost(),
        logger: silent
    });

    await assert.rejects(daemon.start(), error => error === startupFailure);
    await assert.rejects(daemon.start(), LifecycleShutdownIncompleteError);
    assert.equal(startCalls, 1, "retry cannot double-acquire after an incomplete rollback");
});

test("daemon shutdown reaches services even when host cleanup or logging throws", async t => {
    await t.test("host disposer failure remains a strict-shutdown failure", async () => {
        const log: string[] = [];
        const host = new FakeHost();
        host.onBeforeQuit = handler => {
            host.quitHandler = handler;
            return () => {
                host.quitHandler = undefined;
                throw new Error("quit-hook disposer failed");
            };
        };
        const daemon = new Daemon({
            services: [svc("owned", log)],
            hostPlatform: host,
            logger: silent
        });
        await daemon.start();

        await assert.rejects(daemon.stopStrict(), LifecycleShutdownIncompleteError);
        assert.deepEqual(log, ["start:owned", "stop:owned"]);
        assert.equal(host.quitHandler, undefined);
    });

    await t.test("shutdown logging failure is non-authoritative", async () => {
        const log: string[] = [];
        const host = new FakeHost();
        class ThrowOnStopLogger extends CapturingLogger {
            override info(message: string, ...args: unknown[]): void {
                super.info(message, ...args);
                if (message === "daemon stopping; result=shutdown_requested") {
                    throw new Error("shutdown logging failed");
                }
            }
        }
        const daemon = new Daemon({
            services: [svc("owned", log)],
            hostPlatform: host,
            logger: new ThrowOnStopLogger()
        });
        await daemon.start();

        await daemon.stopStrict();
        assert.deepEqual(log, ["start:owned", "stop:owned"]);
        assert.equal(host.quitHandlerRemoved, true);
    });
});

test("daemon quiesces accepted config work before dependent services stop", async () => {
    const log: string[] = [];
    let releaseListener!: () => void;
    const gate = new Promise<void>(resolve => {
        releaseListener = resolve;
    });
    const listenerFailure = new Error("config listener failed");
    const configErrors: unknown[] = [];
    const configBus = new EventBus<{ changed: string }>((_event, error) => configErrors.push(error));
    configBus.on("changed", async () => {
        log.push("config:start");
        await gate;
        log.push("config:finish");
        throw listenerFailure;
    });
    const dependency = svc("dependency", log);
    const d = new Daemon({
        services: [dependency],
        hostPlatform: new FakeHost(),
        logger: silent,
        beforeServicesStop: async () => {
            log.push("quiesce:start");
            configBus.clear();
            assert.deepEqual(await configBus.drain({ timeoutMs: 1_000 }), {
                status: "drained",
                pending: 0
            });
            log.push("quiesce:finish");
        }
    });
    await d.start();
    configBus.emit("changed", "value");

    let stopped = false;
    const stopping = d.stop().then(() => {
        stopped = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(
        log.filter(entry => !entry.startsWith("start:")),
        ["config:start", "quiesce:start"]
    );
    assert.equal(stopped, false, "the dependency remains alive while config work settles");

    releaseListener();
    await stopping;
    assert.deepEqual(
        log.filter(entry => !entry.startsWith("start:")),
        ["config:start", "quiesce:start", "config:finish", "quiesce:finish", "stop:dependency"]
    );
    assert.equal(configBus.listenerCount("changed"), 0);
    assert.deepEqual(configErrors, [listenerFailure], "the rejected config listener is reported once");
});
