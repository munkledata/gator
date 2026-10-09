import { test } from "node:test";
import assert from "node:assert/strict";
import { createEventBusDrainService, Supervisor, type Service } from "../src/core/lifecycle";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import { isOk, isErr } from "../src/core/result";
import { EventBus } from "../src/core/bus";

const silent = createConsoleLogger("test", { level: "fatal" });
const LIFECYCLE_PRIVATE_CANARIES = [
    "PRIVATE-service-name-never-log",
    "PRIVATE-recipient-+15551234567",
    "PRIVATE-message-body-never-log",
    "/Users/private/Library/Messages/PRIVATE-lifecycle-never-log.db",
    "https://private:credential@example.test/lifecycle?token=PRIVATE-token-never-log",
    "Bearer PRIVATE-lifecycle-credential-never-log",
    "helper output contains PRIVATE-lifecycle-prose-never-log"
] as const;

interface LifecycleLogEntry {
    level: LogLevel;
    message: string;
    args: unknown[];
}

interface LifecycleLogCapture {
    logger: Logger;
    entries: LifecycleLogEntry[];
    childBindings: Record<string, unknown>[];
}

function makeLifecycleLogCapture(): LifecycleLogCapture {
    const entries: LifecycleLogEntry[] = [];
    const childBindings: Record<string, unknown>[] = [];
    const write = (level: LogLevel) => (message: string, ...args: unknown[]): void => {
        entries.push({ level, message, args });
    };
    const logger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child(bindings) {
            childBindings.push({ ...bindings });
            return logger;
        }
    };
    return { logger, entries, childBindings };
}

function lifecyclePrivateError(code: "EACCES" | "EIO" | "ENOSPC"): Error {
    return Object.assign(new Error(LIFECYCLE_PRIVATE_CANARIES.join(" | ")), { code, errno: 5 });
}

function assertReviewedLifecycleLogs(
    capture: LifecycleLogCapture,
    expected: ReadonlyArray<{ level: LogLevel; message: string }>,
    expectedChildBindings: readonly Record<string, unknown>[] = [{ component: "Supervisor" }]
): void {
    assert.deepEqual(capture.childBindings, expectedChildBindings);
    assert.deepEqual(
        capture.entries,
        expected.map(entry => ({ ...entry, args: [] }))
    );
    for (const entry of capture.entries) {
        assert.equal(typeof entry.message, "string");
        assert.equal(entry.message.includes("\n"), false, "reviewed logs stay on one line");
        assert.deepEqual(entry.args, [], "each Logger call receives exactly one string");
        for (const canary of LIFECYCLE_PRIVATE_CANARIES) {
            assert.equal(entry.message.includes(canary), false, `private canary leaked into log: ${canary}`);
        }
    }
}

const recordingService = (name: string, log: string[], opts: Partial<Service> = {}): Service => ({
    name,
    start: () => void log.push(`start:${name}`),
    stop: () => void log.push(`stop:${name}`),
    ...opts
});

test("starts services in registration order", async () => {
    const log: string[] = [];
    const sup = new Supervisor([recordingService("a", log), recordingService("b", log)], silent);
    const r = await sup.start();
    assert.equal(isOk(r), true);
    assert.deepEqual(log, ["start:a", "start:b"]);
});

test("rolls back already-started services when one fails", async () => {
    const log: string[] = [];
    const capture = makeLifecycleLogCapture();
    const failure = lifecyclePrivateError("EACCES");
    const firstName = `${LIFECYCLE_PRIVATE_CANARIES[0]}-first`;
    const failingName = `${LIFECYCLE_PRIVATE_CANARIES[0]}-failing`;
    const neverStartedName = `${LIFECYCLE_PRIVATE_CANARIES[0]}-never-started`;
    let acquired = false;
    const failing: Service = {
        name: failingName,
        start: async () => {
            log.push(`start:${failingName}`);
            acquired = true;
            await Promise.resolve();
            throw failure;
        },
        stop: () => {
            log.push(`stop:${failingName}`);
            acquired = false;
        }
    };
    const sup = new Supervisor(
        [recordingService(firstName, log), failing, recordingService(neverStartedName, log)],
        capture.logger
    );
    const r = await sup.start();
    assert.equal(isErr(r), true);
    assert.equal(isErr(r) ? r.error : undefined, failure, "startup returns the original Error object");
    assert.equal(acquired, false, "rollback releases resources acquired before start rejected");
    assert.deepEqual(log, [
        `start:${firstName}`,
        `start:${failingName}`,
        `stop:${failingName}`,
        `stop:${firstName}`
    ]);
    assertReviewedLifecycleLogs(capture, [
        {
            level: "info",
            message: "lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=1"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=2"
        },
        {
            level: "error",
            message:
                "lifecycle: service transition; phase=start; outcome=failed-rollback; serviceOrdinal=2; " +
                "service=unnamed; code=EACCES errno=5"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=2"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=1"
        }
    ]);
});

test("the rollback line names a failing service whose name is a fixed label", async () => {
    const capture = makeLifecycleLogCapture();
    const failure = Object.assign(new Error(LIFECYCLE_PRIVATE_CANARIES.join(" | ")), { code: "EADDRINUSE", errno: -48 });
    const sup = new Supervisor(
        [
            recordingService("application-database", []),
            {
                name: "http",
                start: () => {
                    throw failure;
                }
            }
        ],
        capture.logger
    );

    const result = await sup.start();

    assert.equal(isErr(result) ? result.error : undefined, failure);
    assertReviewedLifecycleLogs(capture, [
        {
            level: "info",
            message: "lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=1"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=2"
        },
        {
            level: "error",
            message:
                "lifecycle: service transition; phase=start; outcome=failed-rollback; serviceOrdinal=2; " +
                "service=http; code=EADDRINUSE errno=-48"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=2"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=1"
        }
    ]);
});

test("a synchronous start rejection with no stop hook rolls back safely", async () => {
    const log: string[] = [];
    const failure = new Error("synchronous startup sentinel");
    const failing: Service = {
        name: "failing-without-stop",
        start: () => {
            log.push("start:failing-without-stop");
            throw failure;
        }
    };
    const sup = new Supervisor([recordingService("first", log), failing], silent);

    const result = await sup.start();

    assert.equal(isErr(result) ? result.error : undefined, failure);
    assert.deepEqual(log, ["start:first", "start:failing-without-stop", "stop:first"]);
    await sup.stop();
    assert.deepEqual(log, ["start:first", "start:failing-without-stop", "stop:first"]);
});

test("the same Supervisor can retry after a partial-start rollback", async () => {
    const log: string[] = [];
    const failure = new Error("first attempt fails");
    let attempts = 0;
    let acquired = false;
    const retrying: Service = {
        name: "retrying",
        start: async () => {
            attempts += 1;
            log.push(`start:retrying:${attempts}`);
            acquired = true;
            await Promise.resolve();
            if (attempts === 1) throw failure;
        },
        stop: () => {
            log.push(`stop:retrying:${attempts}`);
            acquired = false;
        }
    };
    const sup = new Supervisor(
        [recordingService("first", log), retrying, recordingService("third", log)],
        silent
    );

    const first = await sup.start();
    assert.equal(isErr(first) ? first.error : undefined, failure);
    assert.equal(acquired, false);

    const second = await sup.start();
    assert.equal(isOk(second), true);
    assert.equal(acquired, true);
    await sup.stop();
    assert.equal(acquired, false);
    assert.deepEqual(log, [
        "start:first",
        "start:retrying:1",
        "stop:retrying:1",
        "stop:first",
        "start:first",
        "start:retrying:2",
        "start:third",
        "stop:third",
        "stop:retrying:2",
        "stop:first"
    ]);
});

test("stop tears down in reverse order", async () => {
    const log: string[] = [];
    const sup = new Supervisor([recordingService("a", log), recordingService("b", log)], silent);
    await sup.start();
    await sup.stop();
    assert.deepEqual(log.filter(l => l.startsWith("stop")), ["stop:b", "stop:a"]);
});

test("health aggregates per running service", async () => {
    const log: string[] = [];
    const sup = new Supervisor(
        [recordingService("a", log, { health: () => ({ ok: true }) })],
        silent
    );
    await sup.start();
    const health = await sup.health();
    assert.deepEqual(health, { a: { ok: true } });
});

test("health preserves required, optional, and unclassified reporter policy", async () => {
    const log: string[] = [];
    const reporters = [
        {
            name: "required",
            status: {
                ok: false,
                detail: "required degraded",
                classification: { state: "degraded", requirement: "required" }
            } as const
        },
        {
            name: "optional",
            status: {
                ok: false,
                detail: "optional unavailable",
                classification: { state: "unhealthy", requirement: "optional" }
            } as const
        },
        { name: "unclassified", status: { ok: true, detail: "legacy reporter" } as const }
    ];
    const sup = new Supervisor(
        reporters.map(({ name, status }) => recordingService(name, log, { health: () => status })),
        silent
    );

    assert.deepEqual(await sup.health(), Object.fromEntries(
        reporters.map(({ name, status }) => [name, status])
    ));
});

test("health without reporters is an empty service record", async () => {
    const sup = new Supervisor([recordingService("no-health", [])], silent);
    assert.deepEqual(await sup.health(), {});
});

test("health isolates a throwing service into { ok: false, detail }", async () => {
    const log: string[] = [];
    const sup = new Supervisor(
        [
            recordingService("a", log, {
                health: () => {
                    throw new Error("health probe failed");
                }
            }),
            recordingService("b", log, { health: () => ({ ok: true }) })
        ],
        silent
    );
    await sup.start();
    // A throwing health() must be caught and reported, not propagated,
    // and must not stop other services from reporting.
    const health = await sup.health();
    assert.deepEqual(health, {
        a: { ok: false, detail: "health check failed" },
        b: { ok: true }
    });
});

test("health bounds a stalled reporter and fails duplicate names closed", async () => {
    const log: string[] = [];
    const sup = new Supervisor(
        [
            recordingService("stalled", log, { health: () => new Promise(() => undefined) }),
            recordingService("duplicate", log, { health: () => ({ ok: true }) }),
            recordingService("duplicate", log, { health: () => ({ ok: true }) })
        ],
        silent
    );

    assert.deepEqual(await sup.health(), {
        stalled: { ok: false, detail: "health check timed out" },
        duplicate: { ok: false, detail: "duplicate health reporter name" }
    });
});

test("a failing stop does not prevent earlier services from stopping", async () => {
    const log: string[] = [];
    const capture = makeLifecycleLogCapture();
    const firstName = `${LIFECYCLE_PRIVATE_CANARIES[0]}-stop-first`;
    const failingName = `${LIFECYCLE_PRIVATE_CANARIES[0]}-stop-failing`;
    const throwingStop = recordingService(failingName, log, {
        stop: () => {
            log.push(`stop:${failingName}`);
            throw lifecyclePrivateError("EIO");
        }
    });
    const sup = new Supervisor([recordingService(firstName, log), throwingStop], capture.logger);
    await sup.start();
    // stop() must not reject even though b's stop() throws...
    await sup.stop();
    // ...and a (started first, torn down last) must still be stopped.
    assert.deepEqual(
        log.filter(l => l.startsWith("stop")),
        [`stop:${failingName}`, `stop:${firstName}`]
    );
    assertReviewedLifecycleLogs(capture, [
        {
            level: "info",
            message: "lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=1"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=2"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=2"
        },
        {
            level: "error",
            message:
                "lifecycle: service transition; phase=stop; outcome=failed-continue; serviceOrdinal=2; code=EIO errno=5"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=1"
        }
    ]);
});

test("a failing before-stop hook logs safe metadata and still tears services down", async () => {
    const log: string[] = [];
    const capture = makeLifecycleLogCapture();
    const serviceName = `${LIFECYCLE_PRIVATE_CANARIES[0]}-before-stop`;
    const sup = new Supervisor([recordingService(serviceName, log)], capture.logger, {
        beforeStop: () => {
            log.push("before-stop");
            throw lifecyclePrivateError("ENOSPC");
        }
    });

    await sup.start();
    await sup.stop();

    assert.deepEqual(log, [`start:${serviceName}`, "before-stop", `stop:${serviceName}`]);
    assertReviewedLifecycleLogs(capture, [
        {
            level: "info",
            message: "lifecycle: service transition; phase=start; outcome=begin; serviceOrdinal=1"
        },
        {
            level: "error",
            message:
                "lifecycle: hook transition; phase=before-stop; outcome=failed-continue; code=ENOSPC errno=5"
        },
        {
            level: "info",
            message: "lifecycle: service transition; phase=stop; outcome=begin; serviceOrdinal=1"
        }
    ]);
});

test("event-bus drain barrier waits after producers stop and before dependent sinks close", async () => {
    const log: string[] = [];
    let releaseListener!: () => void;
    const listenerGate = new Promise<void>(resolve => {
        releaseListener = resolve;
    });
    const bus = new EventBus<{ work: number }>();
    bus.on("work", async () => {
        log.push("listener:start");
        await listenerGate;
        log.push("listener:finish");
    });

    const sink = recordingService("sink", log);
    const drain = createEventBusDrainService(bus, silent, {
        name: "domain-events",
        timeoutMs: 1_000
    });
    const producer = recordingService("producer", log, {
        stop: () => {
            log.push("stop:producer");
            bus.emit("work", 1);
        }
    });
    // Supervisor stops in reverse: producer -> drain barrier -> sink.
    const sup = new Supervisor([sink, drain, producer], silent);
    await sup.start();

    let stopped = false;
    const stopping = sup.stop().then(() => {
        stopped = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(log.filter(entry => entry.startsWith("stop:") || entry.startsWith("listener:")), [
        "stop:producer",
        "listener:start"
    ]);
    assert.equal(stopped, false, "dependent sink remains open while accepted listener work is pending");

    releaseListener();
    await stopping;
    assert.deepEqual(log.filter(entry => entry.startsWith("stop:") || entry.startsWith("listener:")), [
        "stop:producer",
        "listener:start",
        "listener:finish",
        "stop:sink"
    ]);
    assert.equal(bus.listenerCount("work"), 0, "shutdown barrier releases listener handles");
});

test("event-bus drain timeout logs, clears listeners, and lets shutdown continue", async () => {
    let releaseListener!: () => void;
    const listenerGate = new Promise<void>(resolve => {
        releaseListener = resolve;
    });
    const bus = new EventBus<{ work: number }>();
    bus.on("work", async () => listenerGate);
    const log: string[] = [];
    const capture = makeLifecycleLogCapture();
    const sink = recordingService("sink", log);
    const drain = createEventBusDrainService(bus, capture.logger, {
        name: `${LIFECYCLE_PRIVATE_CANARIES[0]}-drain`,
        timeoutMs: 20
    });
    const producer = recordingService("producer", log, {
        stop: () => {
            log.push("stop:producer");
            bus.emit("work", 1);
        }
    });
    const sup = new Supervisor([sink, drain, producer], silent);
    await sup.start();

    await sup.stop();

    assert.deepEqual(log.filter(entry => entry.startsWith("stop:")), ["stop:producer", "stop:sink"]);
    assert.equal(bus.listenerCount("work"), 0, "timeout path also releases subscriber handles");
    assertReviewedLifecycleLogs(
        capture,
        [
            {
                level: "warn",
                message:
                    "lifecycle: event-bus drain; phase=stop; outcome=incomplete; status=timed-out; pendingCount=1; timeoutMs=20"
            }
        ],
        []
    );

    // Let the intentionally wedged fixture settle so the test itself leaves no background work.
    releaseListener();
    assert.deepEqual(await bus.drain({ timeoutMs: 1_000 }), { status: "drained", pending: 0 });
});
