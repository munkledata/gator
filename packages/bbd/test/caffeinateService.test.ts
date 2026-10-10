import { test } from "node:test";
import assert from "node:assert/strict";
import { CaffeinateService, type CaffeinateChild, type SpawnLike } from "../src/system/CaffeinateService";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

type RecordedLog = { level: LogLevel; args: unknown[] };

function recordingLogger(): { logger: Logger; calls: RecordedLog[] } {
    const calls: RecordedLog[] = [];
    const record =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            calls.push({ level, args: [message, ...args] });
        };
    const logger: Logger = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => logger
    };
    return { logger, calls };
}

type ProcessSignal = "SIGTERM" | "SIGKILL";

class FakeChild implements CaffeinateChild {
    readonly handlers = {
        spawn: new Set<() => void>(),
        exit: new Set<(arg: unknown) => void>(),
        close: new Set<(arg: unknown) => void>(),
        error: new Set<(arg: unknown) => void>()
    };
    kills = 0;
    readonly signals: ProcessSignal[] = [];
    readonly killResults = new Map<ProcessSignal, boolean>();
    readonly killErrors = new Map<ProcessSignal, unknown>();
    exitOnSignal: ProcessSignal | null;
    readonly autoSpawn: boolean;
    terminalObserved = false;

    constructor(options: { autoSpawn?: boolean; exitOnSignal?: ProcessSignal | null } = {}) {
        this.exitOnSignal = options.exitOnSignal === undefined ? "SIGTERM" : options.exitOnSignal;
        this.autoSpawn = options.autoSpawn ?? true;
    }

    on(ev: "spawn", cb: () => void): void;
    on(ev: "exit" | "close" | "error", cb: (arg: unknown) => void): void;
    on(ev: "spawn" | "exit" | "close" | "error", cb: (() => void) | ((arg: unknown) => void)): void {
        if (ev === "spawn") this.handlers.spawn.add(cb as () => void);
        else this.handlers[ev].add(cb as (arg: unknown) => void);
    }

    kill(requestedSignal = "SIGTERM"): boolean {
        const signal = requestedSignal as ProcessSignal;
        this.kills += 1;
        this.signals.push(signal);
        const error = this.killErrors.get(signal);
        if (error !== undefined) throw error;
        if (this.killResults.get(signal) === false) return false;
        if (this.exitOnSignal === signal) {
            this.emitExit(signal === "SIGTERM" ? 0 : null);
            this.emitClose(signal === "SIGTERM" ? 0 : null);
        }
        return true;
    }

    emitSpawn(): void {
        for (const handler of [...this.handlers.spawn]) handler();
    }
    emitExit(code: unknown): void {
        this.terminalObserved = true;
        for (const handler of [...this.handlers.exit]) handler(code);
    }
    emitClose(code: unknown): void {
        this.terminalObserved = true;
        for (const handler of [...this.handlers.close]) handler(code);
    }
    emitError(err: unknown): void {
        for (const handler of [...this.handlers.error]) handler(err);
    }
}

function makeSpawn(createChild: (index: number) => FakeChild = () => new FakeChild()) {
    const spawns: { cmd: string; args: readonly string[]; env: NodeJS.ProcessEnv; child: FakeChild }[] = [];
    const spawnImpl: SpawnLike = (cmd, args, options) => {
        const child = createChild(spawns.length);
        spawns.push({ cmd, args, env: options.env, child });
        if (child.autoSpawn) {
            queueMicrotask(() => {
                if (!child.terminalObserved) child.emitSpawn();
            });
        }
        return child;
    };
    return { spawns, spawnImpl };
}

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function setup(initialEnabled: boolean, logger: Logger = silent) {
    const state = { enabled: initialEnabled };
    const { spawns, spawnImpl } = makeSpawn();
    const svc = new CaffeinateService({
        settings: () => ({ enabled: state.enabled }),
        logger,
        spawn: spawnImpl,
        caffeinatePath: "/usr/bin/caffeinate",
        restartDelayMs: 5
    });
    return { svc, spawns, state };
}

function setupControlled(
    initialEnabled: boolean,
    children: FakeChild[],
    options: { logger?: Logger; restartDelayMs?: number; stopGraceMs?: number; stopKillTimeoutMs?: number } = {}
) {
    const state = { enabled: initialEnabled };
    const { spawns, spawnImpl } = makeSpawn(index => {
        const child = children[index];
        if (!child) throw new Error("test exhausted its reviewed fake-child inventory");
        return child;
    });
    const svc = new CaffeinateService({
        settings: () => ({ enabled: state.enabled }),
        logger: options.logger ?? silent,
        spawn: spawnImpl,
        caffeinatePath: "/usr/bin/caffeinate",
        restartDelayMs: options.restartDelayMs ?? 5,
        stopGraceMs: options.stopGraceMs ?? 5,
        stopKillTimeoutMs: options.stopKillTimeoutMs ?? 5
    });
    return { svc, spawns, state };
}

test("enabled at start → spawns caffeinate with keep-awake flags", async () => {
    const { svc, spawns } = setup(true);
    await svc.start();
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.cmd, "/usr/bin/caffeinate");
    // -w ties caffeinate to this process, so it cannot outlive a daemon that crashes or is killed.
    assert.deepEqual([...spawns[0]!.args], ["-i", "-m", "-s", "-w", String(process.pid)]);
    assert.equal(svc.isRunning(), true);
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "running" });
    await svc.stop();
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "service_stopped" });
});

test("caffeinate receives session values without inheriting daemon or ambient secrets", async () => {
    const { spawns, spawnImpl } = makeSpawn();
    const svc = new CaffeinateService({
        settings: () => ({ enabled: true }),
        logger: silent,
        spawn: spawnImpl,
        environment: {
            HOME: "/Users/tester",
            PATH: "/usr/bin:/bin",
            LANG: "en_US.UTF-8",
            BBD_PASSWORD: "server-secret",
            AWS_SECRET_ACCESS_KEY: "cloud-secret",
            GH_TOKEN: "github-token",
            CSC_KEY_PASSWORD: "signing-secret",
            SSH_AUTH_SOCK: "/tmp/ssh-agent",
            NODE_OPTIONS: "--require malicious.js",
            DYLD_INSERT_LIBRARIES: "/tmp/untrusted.dylib"
        }
    });

    await svc.start();
    assert.deepEqual(spawns[0]!.env, {
        HOME: "/Users/tester",
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8"
    });
    await svc.stop();
});

test("disabled at start → does NOT spawn", async () => {
    const { svc, spawns } = setup(false);
    await svc.start();
    assert.equal(spawns.length, 0);
    assert.equal(svc.isRunning(), false);
    assert.deepEqual(svc.status(), { configuredEnabled: false, state: "disabled" });
});

test("status is side-effect-free, fresh, and samples configured intent once", () => {
    let enabled = true;
    let settingReads = 0;
    let spawnCalls = 0;
    const { logger, calls } = recordingLogger();
    const svc = new CaffeinateService({
        settings: () => {
            settingReads += 1;
            return { enabled };
        },
        logger,
        spawn: () => {
            spawnCalls += 1;
            return new FakeChild();
        }
    });

    const enabledSnapshot = svc.status();
    assert.deepEqual(enabledSnapshot, { configuredEnabled: true, state: "service_stopped" });
    assert.equal(settingReads, 1);
    enabled = false;
    const disabledSnapshot = svc.status();
    assert.deepEqual(disabledSnapshot, { configuredEnabled: false, state: "service_stopped" });
    assert.notEqual(enabledSnapshot, disabledSnapshot, "each read returns a detached snapshot object");
    assert.equal(settingReads, 2, "each status read samples the setting exactly once");
    assert.equal(spawnCalls, 0);
    assert.deepEqual(calls, []);
});

test("runtime status requires spawn confirmation and rejects late readiness claims", async () => {
    const privateCanary = "PRIVATE_CAFFEINATE_STATUS_19de";
    const child = new FakeChild({ autoSpawn: false });
    const { svc } = setupControlled(true, [child]);

    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "service_stopped" });
    await svc.start();
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "starting" });
    assert.equal(svc.isRunning(), false);
    assert.deepEqual(svc.health(), {
        ok: false,
        detail: "keep-awake process startup is unconfirmed",
        classification: { state: "degraded", requirement: "required" }
    });

    child.emitSpawn();
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "running" });
    assert.equal(svc.isRunning(), true);

    child.emitError(Object.assign(new Error(`Bearer ${privateCanary}`), { code: "EIO" }));
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "termination_unconfirmed" });
    assert.equal(svc.isRunning(), false);
    child.emitSpawn();
    assert.equal(svc.status().state, "termination_unconfirmed", "spawn after an error cannot restore readiness");
    assert.ok(!JSON.stringify(svc.status()).includes(privateCanary));

    child.emitClose(null);
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "failed" });
    child.emitSpawn();
    assert.equal(svc.status().state, "failed", "spawn after terminal evidence is stale");
    await svc.stop();
});

test("toggling the switch ON at runtime (refresh) spawns caffeinate", async () => {
    const { svc, spawns, state } = setup(false);
    await svc.start();
    assert.equal(spawns.length, 0);
    state.enabled = true;
    await svc.refresh();
    assert.equal(spawns.length, 1);
    assert.equal(svc.isRunning(), true);
    await svc.stop();
});

test("toggling the switch OFF at runtime (refresh) kills caffeinate", async () => {
    const { svc, spawns, state } = setup(true);
    await svc.start();
    const child = spawns[0]!.child;
    state.enabled = false;
    await svc.refresh();
    assert.equal(child.kills, 1);
    assert.equal(svc.isRunning(), false);
    // The subsequent exit event (from the kill) must NOT relaunch — it was intentional.
    child.emitExit(0);
    assert.equal(spawns.length, 1);
});

test("an UNEXPECTED death while enabled relaunches caffeinate", async () => {
    const { svc, spawns } = setup(true);
    await svc.start();
    assert.equal(spawns.length, 1);
    // caffeinate dies on its own (still enabled + live) → relaunch after the backoff.
    spawns[0]!.child.emitExit(1);
    spawns[0]!.child.emitClose(1);
    assert.equal(svc.isRunning(), false);
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "restart_pending" });
    await wait(25);
    assert.equal(spawns.length, 2, "should have relaunched");
    assert.equal(svc.isRunning(), true);
    await svc.stop();
});

test("an explicit refresh retires A's restart timer so B receives its own full delay", async () => {
    interface FakeTimer {
        callback(): void;
        delay: number;
        cleared: boolean;
        unref(): void;
    }
    const timers: FakeTimer[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = ((callback: () => void, delay?: number) => {
        const timer: FakeTimer = {
            callback,
            delay: delay ?? 0,
            cleared: false,
            unref: () => undefined
        };
        timers.push(timer);
        return timer;
    }) as unknown as typeof setTimeout;
    (globalThis as { clearTimeout: unknown }).clearTimeout = ((timer: FakeTimer) => {
        timer.cleared = true;
    }) as unknown as typeof clearTimeout;

    const runA = new FakeChild();
    const runB = new FakeChild();
    const runC = new FakeChild();
    const { svc, spawns } = setupControlled(true, [runA, runB, runC], { restartDelayMs: 60 });
    try {
        await svc.start();
        runA.emitExit(1);
        runA.emitClose(1);
        assert.equal(timers.length, 1);

        await svc.refresh();
        assert.equal(spawns.length, 2, "explicit refresh launches B immediately");
        assert.equal(timers[0]!.cleared, true, "A's pending restart timer is retired");

        runB.emitExit(1);
        runB.emitClose(1);
        assert.equal(timers.length, 2);
        assert.equal(timers[1]!.delay, 60);
        if (!timers[0]!.cleared) timers[0]!.callback();
        assert.equal(spawns.length, 2, "A's former deadline cannot shorten B's backoff");
        if (!timers[1]!.cleared) timers[1]!.callback();
        assert.equal(spawns.length, 3, "B launches one replacement only at B's own deadline");
    } finally {
        (globalThis as { setTimeout: unknown }).setTimeout = realSetTimeout;
        (globalThis as { clearTimeout: unknown }).clearTimeout = realClearTimeout;
        await svc.stop();
    }
});

test("reconcile retires a crash timer and launches one immediate replacement", async () => {
    const runA = new FakeChild();
    const runB = new FakeChild({ autoSpawn: false });
    const { svc, spawns } = setupControlled(true, [runA, runB], { restartDelayMs: 1_000 });
    await svc.start();
    runA.emitExit(1);
    runA.emitClose(1);
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "restart_pending" });

    const recovered = await svc.reconcile();
    assert.deepEqual(recovered, { configuredEnabled: true, state: "starting" });
    assert.equal(spawns.length, 2);
    await wait(25);
    assert.equal(spawns.length, 2, "the retired timer cannot launch a second replacement");
    runB.emitSpawn();
    assert.equal(svc.status().state, "running");
    await svc.stop();
});

test("stop() kills caffeinate and no later exit relaunches it", async () => {
    const { svc, spawns } = setup(true);
    await svc.start();
    const child = spawns[0]!.child;
    await svc.stop();
    assert.equal(child.kills, 1);
    assert.equal(svc.isRunning(), false);
    child.emitExit(null); // exit fired by the kill
    await wait(25);
    assert.equal(spawns.length, 1, "must not relaunch after stop()");
});

test("stop is single-flight and retains ownership while SIGTERM is pending", async () => {
    const child = new FakeChild({ exitOnSignal: null });
    const { svc, spawns } = setupControlled(true, [child], {
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    await svc.start();

    const stopping = svc.stop();
    assert.equal(svc.stop(), stopping, "all final-shutdown callers share the physical stop lease");
    let settled = false;
    void stopping.then(() => {
        settled = true;
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.deepEqual(child.signals, ["SIGTERM"]);
    assert.equal(settled, false, "signal delivery is not process-termination evidence");
    assert.equal(svc.isRunning(), false, "an intentional stop cannot be reported as running");
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "stopping" });
    assert.deepEqual(svc.health(), {
        ok: false,
        detail: "keep-awake process stop is pending",
        classification: { state: "degraded", requirement: "required" }
    });

    child.emitExit(0);
    child.emitClose(0);
    await stopping;
    assert.equal(settled, true);
    assert.equal(svc.isRunning(), false);
    await wait(10);
    assert.equal(spawns.length, 1, "final shutdown never schedules a replacement");
});

test("stop escalates exactly once from SIGTERM to SIGKILL", async () => {
    const child = new FakeChild({ exitOnSignal: "SIGKILL" });
    const { svc } = setupControlled(true, [child], { stopGraceMs: 5, stopKillTimeoutMs: 50 });
    await svc.start();
    await svc.stop();

    assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(svc.isRunning(), false);
});

test("a no-exit stop fails finitely, retains ownership, and recovers only after a late terminal", async () => {
    const privateCanary = "PRIVATE_CAFFEINATE_STOP_31af";
    const { logger, calls } = recordingLogger();
    const runA = new FakeChild({ exitOnSignal: null });
    const runB = new FakeChild();
    const { svc, spawns } = setupControlled(true, [runA, runB], {
        logger,
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });
    await svc.start();

    const stopping = svc.stop();
    const fixedFailure = {
        name: "CaffeinateStopError",
        message: "caffeinate did not exit after forced termination"
    };
    await assert.rejects(stopping, fixedFailure);
    const retained = svc.stop();
    assert.equal(retained, stopping, "the rejected stop remains the admission fence while A may exist");
    await assert.rejects(retained, fixedFailure);
    assert.deepEqual(runA.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(svc.isRunning(), false);
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "termination_unconfirmed" });
    assert.deepEqual(svc.health(), {
        ok: false,
        detail: "keep-awake process termination is unconfirmed",
        classification: { state: "unhealthy", requirement: "required" }
    });

    await assert.rejects(svc.start(), fixedFailure);
    assert.equal(spawns.length, 1, "a retained unknown-live A blocks replacement");
    assert.deepEqual(runA.signals, ["SIGTERM", "SIGKILL"], "retries do not signal A twice");
    runA.emitError(Object.assign(new Error(`Bearer ${privateCanary}`), { code: "EIO" }));
    assert.equal(svc.isRunning(), false, "unknown ownership is never reported as running");
    assert.ok(!JSON.stringify(calls).includes(privateCanary));

    runA.emitClose(null);
    assert.equal(svc.isRunning(), false);
    await svc.start();
    assert.equal(spawns.length, 2, "late close releases the old rejected fence for an explicit retry");
    await svc.stop();
});

test("rapid off-on refresh waits for A terminal before launching exactly one B", async () => {
    const runA = new FakeChild({ exitOnSignal: null });
    const runB = new FakeChild();
    const { svc, spawns, state } = setupControlled(true, [runA, runB], {
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    await svc.start();

    state.enabled = false;
    const disabling = svc.refresh();
    state.enabled = true;
    const enabling = svc.refresh();
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.deepEqual(runA.signals, ["SIGTERM"]);
    assert.equal(spawns.length, 1, "B cannot overlap a still-owned A");
    runA.emitClose(0);
    await Promise.all([disabling, enabling]);
    assert.equal(spawns.length, 2);
    assert.equal(svc.isRunning(), true);
    await svc.stop();
});

test("final stop wins over concurrent off-on refreshes and shares their one signal sequence", async () => {
    const runA = new FakeChild({ exitOnSignal: "SIGKILL" });
    const { svc, spawns, state } = setupControlled(true, [runA], {
        stopGraceMs: 5,
        stopKillTimeoutMs: 50
    });
    await svc.start();

    state.enabled = false;
    const disabling = svc.refresh();
    state.enabled = true;
    const enabling = svc.refresh();
    const stopping = svc.stop();
    // SIGTERM is delivered synchronously before the stop path's first await. Assert it on this
    // stack so the real 5 ms escalation timer cannot race a deliberately yielded continuation.
    assert.deepEqual(runA.signals, ["SIGTERM"]);
    assert.equal(spawns.length, 1);

    await Promise.all([disabling, enabling, stopping]);
    assert.deepEqual(runA.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(spawns.length, 1, "a refresh continuation must re-check final lifecycle intent");
    assert.equal(svc.isRunning(), false);
});

test("SIGTERM false or throw follows the same contained SIGKILL path", async () => {
    for (const behavior of ["false", "throw"] as const) {
        const child = new FakeChild({ exitOnSignal: "SIGKILL" });
        if (behavior === "false") child.killResults.set("SIGTERM", false);
        else child.killErrors.set("SIGTERM", new Error("private signal failure prose"));
        const { svc } = setupControlled(true, [child], { stopGraceMs: 1_000, stopKillTimeoutMs: 50 });
        await svc.start();
        await svc.stop();
        assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"], behavior);
        assert.equal(svc.isRunning(), false, behavior);
    }
});

test("SIGKILL false or throw reaches the same fixed retained-ownership failure", async () => {
    const fixedFailure = {
        name: "CaffeinateStopError",
        message: "caffeinate did not exit after forced termination"
    };
    for (const behavior of ["false", "throw"] as const) {
        const child = new FakeChild({ exitOnSignal: null });
        if (behavior === "false") child.killResults.set("SIGKILL", false);
        else child.killErrors.set("SIGKILL", new Error("private forced-stop prose"));
        const { svc } = setupControlled(true, [child], { stopGraceMs: 5, stopKillTimeoutMs: 5 });
        await svc.start();
        await assert.rejects(svc.stop(), fixedFailure);
        assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"], behavior);
        assert.equal(svc.isRunning(), false, behavior);
        assert.equal(svc.status().state, "termination_unconfirmed", behavior);
        child.emitClose(null);
        assert.equal(svc.isRunning(), false, behavior);
    }
});

test("a process error alone retains ownership; close releases it without hot-looping", async () => {
    const child = new FakeChild({ autoSpawn: false });
    const { svc, spawns } = setupControlled(true, [child]);
    await svc.start();
    child.emitError(new Error("ENOENT"));
    assert.equal(svc.isRunning(), false, "an errored owned process is not confirmed running");
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "termination_unconfirmed" });
    assert.deepEqual(svc.health(), {
        ok: false,
        detail: "keep-awake process termination is unconfirmed",
        classification: { state: "unhealthy", requirement: "required" }
    });
    child.emitSpawn();
    assert.equal(svc.status().state, "termination_unconfirmed", "a late spawn cannot erase the earlier error");
    await wait(25);
    assert.equal(spawns.length, 1, "error must not trigger an automatic relaunch");
    child.emitClose(null);
    await wait(25);
    assert.equal(svc.isRunning(), false);
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "failed" });
    assert.equal(spawns.length, 1, "error+close preserves the existing missing-binary no-hot-loop policy");
});

test("a current child error followed by exit does not turn the failure into a relaunch", async () => {
    const { logger, calls } = recordingLogger();
    const { svc, spawns } = setup(true, logger);
    await svc.start();
    const child = spawns[0]!.child;

    child.emitError(new Error("ENOENT"));
    child.emitExit(1);
    child.emitClose(1);

    assert.equal(svc.isRunning(), false);
    await wait(25);
    assert.equal(spawns.length, 1, "the exit after an error must not schedule a relaunch");
    assert.equal(
        calls.filter(call => call.level === "warn").length,
        1,
        "the exit after an error must not add a second failure warning"
    );
});

test("late events from a replaced child cannot steal ownership of the current child", async () => {
    const state = { enabled: true };
    const { logger, calls } = recordingLogger();
    const { spawns, spawnImpl } = makeSpawn(index =>
        index === 0 ? new FakeChild({ autoSpawn: false }) : new FakeChild()
    );
    const svc = new CaffeinateService({
        settings: () => ({ enabled: state.enabled }),
        logger,
        spawn: spawnImpl,
        restartDelayMs: 5
    });
    await svc.start();
    const replacedChild = spawns[0]!.child;

    state.enabled = false;
    await svc.refresh();
    state.enabled = true;
    await svc.refresh();
    const currentChild = spawns[1]!.child;
    const logsBeforeStaleEvents = calls.length;

    replacedChild.emitSpawn();
    replacedChild.emitError(new Error("late error"));
    replacedChild.emitExit(1);
    replacedChild.emitClose(1);

    assert.equal(calls.length, logsBeforeStaleEvents, "stale events must not be logged as current failures");
    assert.equal(svc.isRunning(), true);
    assert.deepEqual(svc.health(), {
        ok: true,
        detail: "keep-awake on (caffeinate process running)",
        classification: { state: "healthy", requirement: "required" }
    });
    await wait(25);
    assert.equal(spawns.length, 2, "stale events must not schedule another child");

    await svc.stop();
    assert.equal(replacedChild.kills, 1);
    assert.equal(currentChild.kills, 1, "shutdown must retain and kill the current child exactly once");
});

test("a SYNCHRONOUS spawn failure is swallowed — no handle, no relaunch, start() does not throw", async () => {
    const state = { enabled: true };
    let calls = 0;
    const throwingSpawn: SpawnLike = () => {
        calls += 1;
        throw new Error("EACCES");
    };
    const svc = new CaffeinateService({
        settings: () => ({ enabled: state.enabled }),
        logger: silent,
        spawn: throwingSpawn,
        caffeinatePath: "/usr/bin/caffeinate",
        restartDelayMs: 5
    });
    // Must not propagate the synchronous throw out of start().
    await assert.doesNotReject(svc.start());
    assert.equal(calls, 1, "spawn was attempted once");
    assert.equal(svc.isRunning(), false, "no child handle retained after a failed spawn");
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "failed" });
    // No exit/error handlers were ever wired (spawn threw), so nothing can schedule a relaunch.
    await wait(25);
    assert.equal(calls, 1, "a synchronous spawn failure must not hot-loop into a relaunch");
    assert.equal(svc.isRunning(), false);
});

test("reconcile is single-flight and retries a stable launch failure exactly once", async () => {
    let spawnCalls = 0;
    const replacement = new FakeChild({ autoSpawn: false });
    const spawnImpl: SpawnLike = () => {
        spawnCalls += 1;
        if (spawnCalls === 1) throw new Error("EACCES");
        return replacement;
    };
    const svc = new CaffeinateService({
        settings: () => ({ enabled: true }),
        logger: silent,
        spawn: spawnImpl,
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });
    await svc.start();
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "failed" });

    const first = svc.reconcile();
    const duplicate = svc.reconcile();
    assert.equal(duplicate, first, "same-turn callers share the exact recovery lease");
    assert.equal(spawnCalls, 1, "the lease is installed before recovery work begins");
    assert.deepEqual(await first, { configuredEnabled: true, state: "starting" });
    assert.equal(spawnCalls, 2);

    assert.deepEqual(await svc.reconcile(), { configuredEnabled: true, state: "starting" });
    assert.equal(spawnCalls, 2, "an already-owned starting child is never duplicated");
    replacement.emitSpawn();
    assert.deepEqual(await svc.reconcile(), { configuredEnabled: true, state: "running" });
    assert.equal(spawnCalls, 2, "a confirmed running child is already reconciled");
    await svc.stop();
});

test("reconcile is a no-op while the live saved preference is disabled", async () => {
    const { svc, spawns } = setup(false);
    await svc.start();
    const first = svc.reconcile();
    assert.equal(svc.reconcile(), first);
    assert.deepEqual(await first, { configuredEnabled: false, state: "disabled" });
    assert.equal(spawns.length, 0);
    await svc.stop();
});

test("reconcile stops an errored owner before launching a replacement", async () => {
    const runA = new FakeChild({ exitOnSignal: null });
    const runB = new FakeChild({ autoSpawn: false });
    const { svc, spawns } = setupControlled(true, [runA, runB], {
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    await svc.start();
    runA.emitError(new Error("EIO"));
    assert.equal(svc.status().state, "termination_unconfirmed");

    const recovery = svc.reconcile();
    assert.equal(svc.reconcile(), recovery);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(svc.reconcile(), recovery, "later callers adopt recovery while its stop is suspended");
    assert.deepEqual(runA.signals, ["SIGTERM"]);
    assert.equal(spawns.length, 1, "B cannot overlap the still-owned A");
    assert.equal(svc.status().state, "stopping");

    runA.emitClose(0);
    assert.deepEqual(await recovery, { configuredEnabled: true, state: "starting" });
    assert.equal(spawns.length, 2);
    runB.emitSpawn();
    assert.equal(svc.status().state, "running");
    await svc.stop();
});

test("reconcile contains stop failure, does not re-signal, and permits retry after late terminal", async () => {
    const runA = new FakeChild({ exitOnSignal: null });
    const runB = new FakeChild();
    const { svc, spawns } = setupControlled(true, [runA, runB], {
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });
    await svc.start();
    runA.emitError(new Error("EIO"));

    assert.deepEqual(await svc.reconcile(), {
        configuredEnabled: true,
        state: "termination_unconfirmed"
    });
    assert.deepEqual(runA.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(spawns.length, 1);

    assert.deepEqual(await svc.reconcile(), {
        configuredEnabled: true,
        state: "termination_unconfirmed"
    });
    assert.deepEqual(runA.signals, ["SIGTERM", "SIGKILL"], "a rejected stop lease is not re-signalled");
    assert.equal(spawns.length, 1);

    runA.emitClose(null);
    assert.deepEqual(svc.status(), { configuredEnabled: true, state: "failed" });
    assert.deepEqual(await svc.reconcile(), { configuredEnabled: true, state: "running" });
    assert.equal(spawns.length, 2, "late terminal evidence allows one later explicit retry");
    await svc.stop();
});

test("reconcile re-reads a disable while an errored owner is stopping", async () => {
    const runA = new FakeChild({ exitOnSignal: null });
    const runB = new FakeChild();
    const { svc, spawns, state } = setupControlled(true, [runA, runB], {
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    await svc.start();
    runA.emitError(new Error("EIO"));
    const recovery = svc.reconcile();
    await new Promise<void>(resolve => setImmediate(resolve));
    state.enabled = false;
    runA.emitClose(0);

    assert.deepEqual(await recovery, { configuredEnabled: false, state: "disabled" });
    assert.equal(spawns.length, 1, "the stale enabled intent cannot launch B");
    state.enabled = true;
    assert.deepEqual(await svc.reconcile(), { configuredEnabled: true, state: "running" });
    assert.equal(spawns.length, 2);
    await svc.stop();
});

test("reconcile re-reads final enabled intent after off-on while an errored owner stops", async () => {
    const runA = new FakeChild({ exitOnSignal: null });
    const runB = new FakeChild();
    const { svc, spawns, state } = setupControlled(true, [runA, runB], {
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    await svc.start();
    runA.emitError(new Error("EIO"));
    const recovery = svc.reconcile();
    await new Promise<void>(resolve => setImmediate(resolve));
    state.enabled = false;
    state.enabled = true;
    runA.emitClose(0);

    assert.deepEqual(await recovery, { configuredEnabled: true, state: "running" });
    assert.equal(spawns.length, 2, "the final enabled intent launches exactly one B after A terminates");
    await svc.stop();
});

test("a same-stack final stop wins before deferred reconcile work begins", async () => {
    const runA = new FakeChild();
    const runB = new FakeChild();
    const { svc, spawns } = setupControlled(true, [runA, runB]);
    await svc.start();

    const recovery = svc.reconcile();
    const stopping = svc.stop();
    await stopping;
    assert.deepEqual(await recovery, { configuredEnabled: true, state: "service_stopped" });
    assert.deepEqual(runA.signals, ["SIGTERM"]);
    assert.equal(spawns.length, 1, "deferred recovery cannot launch B behind final shutdown");
});

test("final stop wins over an in-flight reconcile continuation", async () => {
    const runA = new FakeChild({ exitOnSignal: null });
    const runB = new FakeChild();
    const { svc, spawns } = setupControlled(true, [runA, runB], {
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    await svc.start();
    runA.emitError(new Error("EIO"));
    const recovery = svc.reconcile();
    await new Promise<void>(resolve => setImmediate(resolve));
    const stopping = svc.stop();
    assert.deepEqual(runA.signals, ["SIGTERM"]);
    runA.emitClose(0);

    await stopping;
    assert.deepEqual(await recovery, { configuredEnabled: true, state: "service_stopped" });
    assert.equal(spawns.length, 1, "recovery cannot launch behind final shutdown");
    assert.deepEqual(await svc.reconcile(), { configuredEnabled: true, state: "service_stopped" });
    assert.equal(spawns.length, 1, "recovery after shutdown cannot make the service live again");
});

test("an unexpected reconcile rejection clears its lease for a later attempt", async () => {
    let throwNextRead = false;
    const svc = new CaffeinateService({
        settings: () => {
            if (throwNextRead) {
                throwNextRead = false;
                throw new Error("test-only settings failure");
            }
            return { enabled: false };
        },
        logger: silent,
        spawn: () => {
            throw new Error("disabled recovery must not spawn");
        }
    });
    await svc.start();
    throwNextRead = true;

    const rejected = svc.reconcile();
    assert.equal(svc.reconcile(), rejected);
    await assert.rejects(rejected, /test-only settings failure/);
    const retry = svc.reconcile();
    assert.notEqual(retry, rejected, "a rejected recovery cannot poison the next lease");
    assert.deepEqual(await retry, { configuredEnabled: false, state: "disabled" });
    await svc.stop();
});

test("caffeinate spawn logging omits private executable paths and raw error prose", async () => {
    const privateCanary = "PRIVATE_CAFFEINATE_SPAWN_664c";
    const privatePath = `/Users/private-person/${privateCanary}/caffeinate`;
    const { logger, calls } = recordingLogger();
    const throwingSpawn: SpawnLike = () => {
        const error = new Error(`Bearer ${privateCanary} ${privatePath}`) as Error & { code: string };
        error.code = "EACCES";
        throw error;
    };
    const svc = new CaffeinateService({
        settings: () => ({ enabled: true }),
        logger,
        spawn: throwingSpawn,
        caffeinatePath: privatePath
    });

    await assert.doesNotReject(svc.start());
    assert.deepEqual(calls, [
        { level: "info", args: ["keep-awake enabled — starting the reviewed caffeinate assertion"] },
        { level: "warn", args: ["caffeinate spawn failed; code=EACCES"] }
    ]);
    assert.ok(!JSON.stringify(calls).includes(privateCanary));
    assert.ok(!JSON.stringify(calls).includes(privatePath));
});

test("caffeinate child logging admits only reviewed error and exit metadata", async () => {
    const privateCanary = "PRIVATE_CAFFEINATE_CHILD_907b";
    const { logger, calls } = recordingLogger();
    const { spawns, spawnImpl } = makeSpawn();
    const svc = new CaffeinateService({
        settings: () => ({ enabled: true }),
        logger,
        spawn: spawnImpl,
        restartDelayMs: 60_000
    });

    await svc.start();
    const child = spawns[0]!.child;
    const error = new Error(`https://example.invalid/?token=${privateCanary}`) as Error & { code: string };
    error.code = "EIO";
    child.emitError(error);

    assert.deepEqual(calls, [
        { level: "info", args: ["keep-awake enabled — starting the reviewed caffeinate assertion"] },
        { level: "warn", args: ["caffeinate process failed; code=EIO"] }
    ]);
    assert.ok(!JSON.stringify(calls).includes(privateCanary));
    child.emitClose(null);

    const second = new CaffeinateService({
        settings: () => ({ enabled: true }),
        logger,
        spawn: spawnImpl,
        restartDelayMs: 60_000
    });
    await second.start();
    const hostileExit = {
        toString: () => `Bearer ${privateCanary}`,
        valueOf: () => privateCanary
    };
    spawns[1]!.child.emitExit(hostileExit);
    await second.stop();

    assert.deepEqual(calls.slice(-2), [
        { level: "info", args: ["keep-awake enabled — starting the reviewed caffeinate assertion"] },
        { level: "warn", args: ["caffeinate exited unexpectedly; details=omitted; restart pending"] }
    ]);
    assert.ok(!JSON.stringify(calls).includes(privateCanary));
    assert.ok(calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"));
});

test("disabling DURING the restart backoff vetoes the pending relaunch", async () => {
    const { svc, spawns, state } = setup(true);
    await svc.start();
    assert.equal(spawns.length, 1);
    // Unexpected death while still enabled → schedules a restart after the backoff.
    spawns[0]!.child.emitExit(1);
    assert.equal(svc.isRunning(), false);
    // User flips the switch OFF before the backoff timer fires.
    state.enabled = false;
    await wait(25);
    // The timer's enabled re-check must veto the relaunch.
    assert.equal(spawns.length, 1, "a disable during backoff must prevent the pending relaunch");
    assert.equal(svc.isRunning(), false);
});

test("health reflects enabled + running state", async () => {
    const { svc, state, spawns } = setup(true);
    await svc.start();
    assert.equal(svc.health().ok, true);
    // A stopped service remains unhealthy regardless of the saved preference.
    await svc.stop();
    state.enabled = true;
    assert.equal(svc.health().ok, false);
    state.enabled = false;
    assert.equal(svc.health().ok, false);
    // Starting the live service with the preference off is the healthy disabled state.
    await svc.start();
    assert.equal(spawns.length, 1);
    assert.equal(svc.health().ok, true);
});
