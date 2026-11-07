import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
    FORWARDED_SIDECAR_MESSAGES,
    RcsSidecarService,
    readListeningPortReport,
    type ChildHandle,
    type RcsSettings,
    type RcsSidecarFault,
    type RcsSidecarStatus,
    type StatusProbe
} from "../src/rcs/RcsSidecarService";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ambientEnvironment: NodeJS.ProcessEnv = {
    HOME: "/tmp/rcs-test-home",
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    BBD_LOCAL_AUTH: "must-not-reach-sidecar",
    BBD_UI_SESSION: "must-not-reach-sidecar",
    BBD_PASSWORD: "must-not-reach-sidecar",
    AWS_SECRET_ACCESS_KEY: "must-not-reach-sidecar",
    GITHUB_TOKEN: "must-not-reach-sidecar",
    SSH_AUTH_SOCK: "/tmp/must-not-reach-sidecar.sock",
    NODE_OPTIONS: "--require=/tmp/must-not-reach-sidecar.cjs",
    DYLD_INSERT_LIBRARIES: "/tmp/must-not-reach-sidecar.dylib"
};

type ProcessSignal = "SIGTERM" | "SIGKILL";

function fakeChild(options: { exitOnSignal?: ProcessSignal | null; reportPort?: number | null } = {}) {
    // Like gator-rcs, report the bound port once the supervisor starts reading stdout. It happens per
    // listener, so every respawn of a shared fake reports again; null models a child that never does.
    const reportPort = options.reportPort === undefined ? 8099 : options.reportPort;
    const stdoutListeners = new Set<(chunk: unknown) => void>();
    const stderrListeners = new Set<(chunk: unknown) => void>();
    const processListeners = {
        exit: new Set<(arg: unknown) => void>(),
        close: new Set<(arg: unknown) => void>(),
        error: new Set<(arg: unknown) => void>()
    };
    const state = {
        killed: false,
        signals: [] as ProcessSignal[],
        args: [] as string[],
        cmd: "",
        env: {} as NodeJS.ProcessEnv,
        stdio: [] as string[],
        exitOnSignal: options.exitOnSignal === undefined ? ("SIGTERM" as ProcessSignal) : options.exitOnSignal,
        killResults: new Map<ProcessSignal, boolean>(),
        killErrors: new Map<ProcessSignal, unknown>()
    };
    const emitExit = (code: number | null): void => {
        for (const listener of [...processListeners.exit]) listener(code);
    };
    const emitClose = (code: number | null): void => {
        for (const listener of [...processListeners.close]) listener(code);
    };
    const child: ChildHandle = {
        stdout: {
            on: (_e, cb) => {
                stdoutListeners.add(cb);
                if (reportPort !== null) queueMicrotask(() => cb(`GATOR_RCS_LISTENING_PORT=${reportPort}\n`));
            }
        },
        stderr: { on: (_e, cb) => void stderrListeners.add(cb) },
        on: (e, cb) => {
            processListeners[e].add(cb);
        },
        kill: (requestedSignal = "SIGTERM") => {
            const signal = requestedSignal as ProcessSignal;
            state.killed = true;
            state.signals.push(signal);
            const error = state.killErrors.get(signal);
            if (error !== undefined) throw error;
            if (state.killResults.get(signal) === false) return false;
            if (state.exitOnSignal === signal) {
                emitExit(signal === "SIGTERM" ? 0 : null);
                emitClose(signal === "SIGTERM" ? 0 : null);
            }
            return true;
        }
    };
    return {
        child,
        state,
        emitStdout: (s: string) => {
            for (const listener of [...stdoutListeners]) listener(s);
        },
        emitStderr: (s: string) => {
            for (const listener of [...stderrListeners]) listener(s);
        },
        emitExit,
        emitClose,
        emitError: (error: Error) => {
            for (const listener of [...processListeners.error]) listener(error);
        }
    };
}

function makeService(
    settings: RcsSettings,
    status: RcsSidecarStatus | null = null,
    restartDelayMs: (attempt: number) => number = () => 0, // default: fire the restart on the next macrotask
    faults: RcsSidecarFault[] = [],
    statusProbe?: StatusProbe
) {
    const fc = fakeChild();
    let spawns = 0;
    const svc = new RcsSidecarService({
        onFault: f => faults.push(f),
        // binPath sentinel "gator-rcs" is treated as available without a real file (like zrok's "zrok").
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => settings,
        logger: silent,
        environment: ambientEnvironment,
        spawn: (cmd, args, opts) => {
            spawns += 1;
            fc.state.cmd = cmd;
            fc.state.args = args;
            fc.state.env = opts.env;
            fc.state.stdio = opts.stdio;
            return fc.child;
        },
        statusProbe: statusProbe ?? (async () => status),
        healthPollMs: 1, // drive the health poll quickly in tests
        restartDelayMs
    });
    return { svc, fc, spawns: () => spawns };
}

test("rcs sidecar spawns the binary with the env contract and exposes port/secret", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    assert.equal(t.svc.isAvailable(), true, "the configured binary resolves as an available capability");
    await t.svc.start();
    assert.equal(t.spawns(), 1, "spawned once");
    assert.equal(t.fc.state.cmd, "gator-rcs");
    assert.equal(t.svc.isRunning(), true);
    // The child env carries the full contract...
    assert.equal(t.fc.state.env.BBD_RCS_PORT, "8099");
    assert.equal(t.fc.state.env.BBD_RCS_SESSION_FILE, "/tmp/rcs-session.json");
    assert.equal(t.fc.state.env.BBD_RCS_LOG_LEVEL, "info");
    assert.equal(t.fc.state.env.BBD_RCS_PING_MINUTES, "20");
    assert.equal(t.fc.state.env.BBD_RCS_PARENT_LIFETIME, "stdin-eof");
    assert.deepEqual(t.fc.state.stdio, ["pipe", "pipe", "pipe"], "stdin remains the parent lifeline");
    assert.ok((t.fc.state.env.BBD_RCS_SECRET ?? "").length > 0, "a per-child secret is generated");
    assert.equal(t.fc.state.env.HOME, ambientEnvironment.HOME, "ordinary runtime context remains available");
    for (const key of [
        "BBD_LOCAL_AUTH",
        "BBD_UI_SESSION",
        "BBD_PASSWORD",
        "AWS_SECRET_ACCESS_KEY",
        "GITHUB_TOKEN",
        "SSH_AUTH_SOCK",
        "NODE_OPTIONS",
        "DYLD_INSERT_LIBRARIES"
    ]) {
        assert.equal(t.fc.state.env[key], undefined, `${key} must not reach the RCS sidecar`);
    }
    // ...and the getters expose the reachable API surface for later prompts.
    assert.equal(t.svc.port, 8099);
    assert.equal(t.svc.secret, t.fc.state.env.BBD_RCS_SECRET);
    assert.equal(t.svc.baseUrl(), "http://127.0.0.1:8099");
    await t.svc.stop();
});

// ---- the child proves it holds its port before bbd sends it anything ----
//
// Any local program can bind 127.0.0.1:8099 while it is free. bbd used to send its bearer (on the
// first /status probe) and replay staged Google cookies to whatever answered there, and it reused
// one bearer for every child, so a program that grabbed the port once could later use that bearer
// against the real sidecar. Now each child gets its own bearer, and bbd sends nothing until the
// child reports GATOR_RCS_LISTENING_PORT=<port> on its own stdout pipe.

test("nothing is sent to the sidecar until the child reports its port", async () => {
    const fc = fakeChild({ reportPort: null });
    const probes: { url: string; secret: string }[] = [];
    const applies: { url: string; secret: string; cookies: string }[] = [];
    const stagedCookies = ["SID", "staged-before-the-port-report"].join("=");
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/definitely-unpaired-port-report-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: (_cmd, _args, opts) => {
            fc.state.env = opts.env;
            return fc.child;
        },
        healthPollMs: 1,
        // Answers "paired", which is what makes bbd replay staged cookies to whoever answered.
        statusProbe: async (url, secret) => {
            probes.push({ url, secret });
            return { paired: true, connected: true, state: "paired" };
        },
        cookieApply: async (url, secret, cookies) => {
            applies.push({ url, secret, cookies });
        }
    });
    svc.allowStagedCookies();
    assert.equal(svc.stageCookies(stagedCookies), true);

    await svc.start();
    try {
        for (let tick = 0; tick < 5; tick += 1) await new Promise(resolve => setTimeout(resolve, 2));
        assert.deepEqual(probes, [], "no /status probe, and so no bearer, before the report");
        assert.deepEqual(applies, [], "no staged-cookie replay before the report");
        assert.equal(svc.isRunning(), false);
        assert.equal(svc.baseUrl(), "http://127.0.0.1:0", "a caller that skips isRunning() reaches nothing");
        assert.equal(svc.secret, "");
        assert.deepEqual(svc.health(), {
            ok: false,
            detail: "rcs sidecar has not reported its loopback port yet",
            classification: { state: "degraded", requirement: "required" }
        });

        fc.emitStdout("GATOR_RCS_LISTENING_PORT=8099\n");
        const secret = fc.state.env.BBD_RCS_SECRET;
        assert.ok(secret);
        assert.equal(svc.isRunning(), true);
        assert.equal(svc.secret, secret);
        assert.equal(svc.baseUrl(), "http://127.0.0.1:8099");
        assert.deepEqual(probes, [{ url: "http://127.0.0.1:8099", secret }], "exactly one prompt probe");

        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(applies, [{ url: "http://127.0.0.1:8099", secret, cookies: stagedCookies }]);
    } finally {
        await svc.stop();
    }
});

test("each child gets a fresh bearer", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    const first = t.fc.state.env.BBD_RCS_SECRET;
    assert.ok(first);
    assert.equal(t.svc.secret, first);

    t.fc.emitExit(1);
    assert.equal(t.svc.secret, "", "an exited child's bearer is no longer handed out");
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(t.spawns(), 2);
    const second = t.fc.state.env.BBD_RCS_SECRET;
    assert.ok(second);
    assert.notEqual(second, first, "a bearer seen by anything else is useless against the next child");
    assert.equal(t.svc.secret, second, "the secret follows the live child");
    await t.svc.stop();
});

test("each child start moves the request generation once; a port report or an exit does not", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    const before = t.svc.admissionGeneration();
    await t.svc.start();
    const first = t.svc.admissionGeneration();
    assert.equal(first, before + 1, "starting a child moves the counter");
    assert.equal(t.svc.isRunning(), true, "the child has reported its port");
    assert.equal(t.svc.admissionGeneration(), first, "the port report does not move it");

    t.fc.emitExit(1);
    assert.equal(t.svc.admissionGeneration(), first, "the exit alone does not move it");
    assert.equal(t.svc.secret, "", "while no child holds the port nothing can be sent");
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(t.spawns(), 2);
    assert.equal(t.svc.admissionGeneration(), first + 1, "the restarted child moves it once more");
    await t.svc.stop();
});

test("a port report that names another port is ignored", async () => {
    const fc = fakeChild({ reportPort: null });
    const probes: string[] = [];
    const warnings: string[] = [];
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: { ...silent, warn: (message: string) => warnings.push(message) } as unknown as typeof silent,
        spawn: () => fc.child,
        healthPollMs: 1,
        statusProbe: async url => {
            probes.push(url);
            return { paired: true, connected: true, state: "paired" };
        }
    });
    await svc.start();
    try {
        fc.emitStdout("GATOR_RCS_LISTENING_PORT=9100\n");
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.deepEqual(probes, []);
        assert.equal(svc.isRunning(), false);
        assert.equal(svc.port, 0);
        assert.deepEqual(warnings, ["rcs sidecar reported an unexpected port; ignoring it"]);
    } finally {
        await svc.stop();
    }
});

test("a port report that arrives after the child exited is ignored", async () => {
    const fc = fakeChild({ reportPort: null });
    const probes: string[] = [];
    let spawns = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => {
            spawns += 1;
            return fc.child;
        },
        healthPollMs: 1,
        restartDelayMs: () => 1_000_000,
        statusProbe: async url => {
            probes.push(url);
            return { paired: true, connected: true, state: "paired" };
        }
    });
    await svc.start();
    try {
        fc.emitExit(1);
        fc.emitStdout("GATOR_RCS_LISTENING_PORT=8099\n");
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(spawns, 1, "the replacement child has not started yet");
        assert.deepEqual(probes, []);
        assert.equal(svc.isRunning(), false);
        assert.equal(svc.secret, "");
    } finally {
        await svc.stop();
    }
});

test("readListeningPortReport accepts only the exact port line", () => {
    assert.equal(readListeningPortReport("GATOR_RCS_LISTENING_PORT=8099"), 8099);
    assert.equal(readListeningPortReport("GATOR_RCS_LISTENING_PORT=1"), 1);
    assert.equal(readListeningPortReport("GATOR_RCS_LISTENING_PORT=65535"), 65535);
    for (const line of [
        "GATOR_RCS_LISTENING_PORT=8099 and more",
        "note GATOR_RCS_LISTENING_PORT=8099",
        "GATOR_RCS_LISTENING_PORT=",
        "GATOR_RCS_LISTENING_PORT=0",
        "GATOR_RCS_LISTENING_PORT=65536",
        "GATOR_RCS_LISTENING_PORT=08099",
        "GATOR_RCS_LISTENING_PORT=-8099",
        "GATOR_RCS_LISTENING_PORT=8099.0",
        "gator_rcs_listening_port=8099",
        // A zerolog line whose message happens to contain the text is not the report.
        bridgeLogLine("INF", "GATOR_RCS_LISTENING_PORT=8099", {})
    ]) {
        assert.equal(readListeningPortReport(line), null, JSON.stringify(line));
    }
});

test("rcs sidecar reports unavailable when neither a binary nor the dev fallback resolves", async () => {
    const fc = fakeChild();
    const faults: RcsSidecarFault[] = [];
    let spawns = 0;
    const svc = new RcsSidecarService({
        binPath: "/definitely-missing-bbd-gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => {
            spawns += 1;
            return fc.child;
        },
        onFault: fault => faults.push(fault)
    });

    assert.equal(svc.isAvailable(), false);
    assert.deepEqual(svc.health(), {
        ok: false,
        detail: "rcs sidecar unavailable: no compatible launch command was found",
        classification: { state: "unhealthy", requirement: "required" }
    });

    await svc.start();
    assert.equal(spawns, 0, "an unavailable capability must not attempt to spawn");
    assert.equal(svc.isRunning(), false);
    assert.equal(faults.at(-1)?.kind, "spawn-failed");
    await svc.stop();
});

test("rcs sidecar never revives the retired go-run development fallback", async () => {
    const fc = fakeChild();
    let spawns = 0;
    const svc = new RcsSidecarService({
        binPath: "/definitely-missing-bbd-gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => {
            spawns += 1;
            return fc.child;
        }
    });

    assert.equal(svc.isAvailable(), false);
    await svc.start();
    assert.equal(spawns, 0, "a source checkout is not an executable ownership boundary");
    await svc.stop();
});

test("rcs sidecar does nothing when disabled", async () => {
    const t = makeService({ enabled: false, pingMinutes: 20 });
    await t.svc.start();
    assert.equal(t.spawns(), 0);
    assert.equal(t.svc.isRunning(), false);
    assert.deepEqual(t.svc.health(), {
        ok: true,
        detail: "rcs disabled",
        classification: { state: "healthy", requirement: "optional" }
    });
});

test("clearing staged cookies prevents a failed in-flight replay from restoring them after unpair", async () => {
    const fc = fakeChild();
    const privateCookies = "SID=PRIVATE_STAGED_COOKIE_4b5f";
    let appliedCookies = "";
    let applyStarted!: () => void;
    const started = new Promise<void>(resolve => {
        applyStarted = resolve;
    });
    let rejectApply!: (error: Error) => void;
    let status: RcsSidecarStatus = { paired: true, connected: true, state: "paired" };
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        statusProbe: async () => status,
        healthPollMs: 1,
        cookieApply: async (_url, _secret, cookies) => {
            appliedCookies = cookies;
            applyStarted();
            await new Promise<void>((_resolve, reject) => {
                rejectApply = reject;
            });
        }
    });

    svc.allowStagedCookies();
    assert.equal(svc.acceptsRecoveryCookies(), true);
    assert.equal(svc.stageCookies(privateCookies), true);
    await svc.start();
    await started;
    assert.equal(appliedCookies, privateCookies, "the cookie traversed the real replay path");
    assert.equal(svc.hasStagedCookies, false, "an active replay is not also queued");

    status = { paired: false, connected: false, state: "awaiting_cookies" };
    svc.clearStagedCookies();
    assert.equal(svc.acceptsRecoveryCookies(), false);
    rejectApply(new Error(`late failure contains ${privateCookies}`));
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.equal(svc.hasStagedCookies, false, "the stale replay rejection must not restore erased cookies");
    assert.equal(svc.stageCookies(privateCookies), false, "later refreshes cannot undo an explicit unpair");
    assert.equal(svc.hasStagedCookies, false);
    await svc.stop();
});

test("a stale paired health response cannot reopen cookie staging after unpair", async () => {
    const fc = fakeChild();
    let probeStarted!: () => void;
    const started = new Promise<void>(resolve => {
        probeStarted = resolve;
    });
    let finishFirstProbe!: (status: RcsSidecarStatus) => void;
    let probes = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        healthPollMs: 1,
        statusProbe: async () => {
            probes += 1;
            if (probes > 1) return { paired: false, connected: false, state: "awaiting_cookies" };
            probeStarted();
            return await new Promise<RcsSidecarStatus>(resolve => {
                finishFirstProbe = resolve;
            });
        }
    });

    svc.allowStagedCookies();
    await svc.start();
    await started;
    svc.clearStagedCookies();
    finishFirstProbe({ paired: true, connected: true, state: "paired" });
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.equal(
        svc.stageCookies("SID=must-not-return-from-stale-health"),
        false,
        "the pre-unpair health result must not reverse the newer credential policy"
    );
    assert.equal(svc.hasStagedCookies, false);
    await svc.stop();
});

test("a stale unpaired health response cannot cancel a newly accepted pairing", async () => {
    const fc = fakeChild();
    let probeStarted!: () => void;
    const started = new Promise<void>(resolve => {
        probeStarted = resolve;
    });
    let finishFirstProbe!: (status: RcsSidecarStatus) => void;
    let probes = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/definitely-unpaired-rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        healthPollMs: 1,
        statusProbe: async () => {
            probes += 1;
            if (probes > 1) return { paired: false, connected: false, state: "pairing" };
            probeStarted();
            return await new Promise<RcsSidecarStatus>(resolve => {
                finishFirstProbe = resolve;
            });
        }
    });

    await svc.start();
    await started;
    svc.allowStagedCookies();
    finishFirstProbe({ paired: false, connected: false, state: "awaiting_cookies" });
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.equal(
        svc.stageCookies("SID=new-pair-recovery-cookie"),
        true,
        "the pre-pairing health result must not reverse the newer user action"
    );
    assert.equal(svc.hasStagedCookies, true);
    await svc.stop();
});

test("status probes stay single-flight through their deadline until the physical promise settles", async t => {
    t.mock.timers.enable();
    const fc = fakeChild();
    const signals: Array<AbortSignal | undefined> = [];
    const settle: Array<(status: RcsSidecarStatus | null) => void> = [];
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-single-flight-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        healthPollMs: 100,
        statusProbeTimeoutMs: 250,
        statusProbe: (_url, _secret, signal) => {
            signals.push(signal);
            return new Promise<RcsSidecarStatus | null>(resolve => settle.push(resolve));
        }
    });

    await svc.start();
    try {
        assert.equal(signals.length, 1);
        assert.ok(signals[0], "the physical probe receives its run-owned lifecycle signal");
        assert.equal(signals[0]?.aborted, false);

        t.mock.timers.tick(249);
        assert.equal(signals.length, 1, "later health ticks cannot overlap the active physical probe");
        assert.equal(signals[0]?.aborted, false);

        t.mock.timers.tick(1);
        assert.equal(signals[0]?.aborted, true, "the finite probe deadline aborts its signal");
        t.mock.timers.tick(1_000);
        assert.equal(signals.length, 1, "deadline cancellation does not release an unsettled physical lease");

        settle[0]?.({ paired: true, connected: true, state: "paired" });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(svc.lastStatus(), null, "a deadline-aborted response cannot publish late status");
        t.mock.timers.tick(100);
        assert.equal(signals.length, 2, "a later tick may proceed only after the first promise physically settles");
        assert.notEqual(signals[1], signals[0]);
        assert.equal(signals[1]?.aborted, false, "the next physical probe receives a fresh controller");
    } finally {
        for (const resolve of settle) resolve(null);
        await svc.stop();
    }
});

test("default and oversized status-probe deadlines remain finite below the normal poll cadence", async t => {
    t.mock.timers.enable();
    const services: RcsSidecarService[] = [];
    const settle: Array<(status: RcsSidecarStatus | null) => void> = [];
    const signals: Array<AbortSignal | undefined> = [];

    for (const timeout of [undefined, Number.MAX_SAFE_INTEGER]) {
        const fc = fakeChild();
        const svc = new RcsSidecarService({
            binPath: "gator-rcs",
            sessionFile: "/tmp/rcs-bounded-deadline-session.json",
            settings: () => ({ enabled: true, pingMinutes: 20 }),
            logger: silent,
            spawn: () => fc.child,
            ...(timeout === undefined ? {} : { statusProbeTimeoutMs: timeout }),
            statusProbe: (_url, _secret, signal) => {
                signals.push(signal);
                return new Promise<RcsSidecarStatus | null>(resolve => settle.push(resolve));
            }
        });
        services.push(svc);
        await svc.start();
    }

    try {
        t.mock.timers.tick(9_999);
        assert.equal(signals.length, 2);
        assert.ok(signals.every(signal => signal?.aborted === false));

        t.mock.timers.tick(5_000);
        assert.ok(
            signals.every(signal => signal?.aborted === true),
            "the default and clamped maximum both expire before another normal health tick"
        );
        assert.equal(signals.length, 2, "deadline expiry cannot start replacement physical probes");
    } finally {
        for (const resolve of settle) resolve(null);
        await Promise.all(services.map(svc => svc.stop()));
    }
});

test("supervisor status responses are bounded and validated before authority", async t => {
    t.mock.timers.enable();
    const privateCookies = "SID=PRIVATE_STATUS_VALIDATION_COOKIE";
    let getterReads = 0;
    const proxyReads: PropertyKey[] = [];
    let additiveReads = 0;
    const accessorStatus = Object.create(null, {
        paired: {
            enumerable: true,
            get: () => {
                getterReads += 1;
                return true;
            }
        },
        connected: { enumerable: true, value: true },
        state: { enumerable: true, value: "paired" }
    });
    const proxyStatus = new Proxy(
        { paired: true, connected: true, state: "paired" },
        {
            get: (_target, key) => {
                proxyReads.push(key);
                if (key === "then") return undefined;
                throw new Error("PRIVATE_STATUS_PROXY_VALUE");
            }
        }
    );
    const validStatus: Record<string, unknown> = {
        paired: true,
        connected: true,
        state: "paired",
        phoneID: "pixel-9",
        lastPhoneResponse: "2026-08-27T12:34:56Z",
        phoneResponding: true,
        browserActive: false
    };
    Object.defineProperty(validStatus, "additivePrivateField", {
        enumerable: true,
        get: () => {
            additiveReads += 1;
            throw new Error("PRIVATE_ADDITIVE_STATUS_VALUE");
        }
    });
    const candidates: unknown[] = [
        null,
        [],
        { paired: "true", connected: false, state: "awaiting_cookies" },
        { paired: true, connected: false, state: "unknown" },
        { paired: false, connected: true, state: "pairing" },
        accessorStatus,
        proxyStatus,
        validStatus
    ];
    const fc = fakeChild();
    const applied: string[] = [];
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/definitely-unpaired-status-validation-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        healthPollMs: 100,
        statusProbeTimeoutMs: 500,
        statusProbe: async () => candidates.shift(),
        cookieApply: async (_url, _secret, cookies) => {
            applied.push(cookies);
        }
    });

    svc.allowStagedCookies();
    assert.equal(svc.stageCookies(privateCookies), true);
    await svc.start();
    try {
        for (let index = 0; index < 7; index += 1) {
            await Promise.resolve();
            await Promise.resolve();
            assert.equal(svc.lastStatus(), null, `malformed status ${index} has no health authority`);
            assert.equal(svc.hasStagedCookies, true, `malformed status ${index} cannot clear staged cookies`);
            assert.deepEqual(applied, [], `malformed status ${index} cannot replay staged cookies`);
            if (index < 6) t.mock.timers.tick(100);
        }
        assert.equal(getterReads, 0, "known accessors are rejected without reading their value");
        assert.ok(proxyReads.length > 0, "Promise resolution performs its required thenable check");
        assert.ok(
            proxyReads.every(key => key === "then"),
            "the validator rejects a Proxy without reading any status or private-value field"
        );

        t.mock.timers.tick(100);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        assert.deepEqual(svc.lastStatus(), {
            paired: true,
            connected: true,
            state: "paired",
            phoneID: "pixel-9",
            lastPhoneResponse: "2026-08-27T12:34:56Z",
            phoneResponding: true,
            browserActive: false
        });
        assert.equal(additiveReads, 0, "unrelated additive accessors are stripped without evaluation");
        assert.deepEqual(applied, [privateCookies], "only the validated paired snapshot may replay cookies");
        validStatus["paired"] = false;
        validStatus["state"] = "failed";
        assert.equal(svc.lastStatus()?.paired, true, "stored status is detached from later adapter mutation");
        assert.equal(svc.lastStatus()?.state, "paired");
    } finally {
        await svc.stop();
    }

    const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    assert.ok(fetchDescriptor);
    const nonOkChild = fakeChild();
    const boundedChild = fakeChild();
    let fetchCalls = 0;
    let nonOkBodyCancelled = 0;
    let nonOkBodyReads = 0;
    let markNonOkDiscarded!: () => void;
    const nonOkDiscarded = new Promise<void>(resolve => {
        markNonOkDiscarded = resolve;
    });
    let readerCancelled = 0;
    let markProbeRejected!: () => void;
    const probeRejected = new Promise<void>(resolve => {
        markProbeRejected = resolve;
    });
    const boundedLogger = createConsoleLogger("bounded-status-test", { level: "fatal" });
    boundedLogger.debug = () => markProbeRejected();
    let markValidApplied!: () => void;
    const validApplied = new Promise<void>(resolve => {
        markValidApplied = resolve;
    });
    let nonOkApplyCalls = 0;
    const nonOkSvc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/definitely-unpaired-non-ok-status-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => nonOkChild.child,
        healthPollMs: 100,
        statusProbeTimeoutMs: 500,
        cookieApply: async () => {
            nonOkApplyCalls += 1;
        }
    });
    const boundedSvc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/definitely-unpaired-bounded-status-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: boundedLogger,
        spawn: () => boundedChild.child,
        healthPollMs: 100,
        statusProbeTimeoutMs: 500,
        cookieApply: async (_url, _secret, cookies) => {
            assert.equal(cookies, privateCookies);
            markValidApplied();
        }
    });
    try {
        Object.defineProperty(globalThis, "fetch", {
            ...fetchDescriptor,
            value: (async () => {
                fetchCalls += 1;
                if (fetchCalls === 1) {
                    return {
                        ok: false,
                        status: 503,
                        body: {
                            cancel: async () => {
                                nonOkBodyCancelled += 1;
                                markNonOkDiscarded();
                            },
                            getReader: () => {
                                nonOkBodyReads += 1;
                                throw new Error("non-2xx status bodies must be discarded, not read");
                            }
                        }
                    } as unknown as Response;
                }
                if (fetchCalls === 2) {
                    let read = false;
                    return {
                        ok: true,
                        status: 200,
                        body: {
                            cancel: async () => undefined,
                            getReader: () => ({
                                read: async () => {
                                    if (read) return { done: true };
                                    read = true;
                                    return { done: false, value: Buffer.alloc(64 * 1024 + 1, 0x61) };
                                },
                                cancel: async () => {
                                    readerCancelled += 1;
                                }
                            })
                        }
                    } as unknown as Response;
                }
                return {
                    ok: true,
                    status: 200,
                    body: null,
                    text: async () =>
                        JSON.stringify({
                            paired: true,
                            connected: false,
                            state: "paired",
                            phoneID: "",
                            lastPhoneResponse: "",
                            phoneResponding: false,
                            browserActive: false,
                            additive: "ignored"
                        })
                } as unknown as Response;
            }) as typeof fetch
        });

        nonOkSvc.allowStagedCookies();
        assert.equal(nonOkSvc.stageCookies(privateCookies), true);
        await nonOkSvc.start();
        t.mock.timers.tick(100);
        await nonOkDiscarded;
        assert.equal(nonOkBodyCancelled, 1, "the default probe discards a non-2xx body");
        assert.equal(nonOkBodyReads, 0, "the non-2xx body is never parsed");
        assert.equal(nonOkSvc.lastStatus(), null, "non-2xx status has no supervisor authority");
        assert.equal(nonOkSvc.hasStagedCookies, true, "non-2xx status cannot clear staged cookies");
        assert.equal(nonOkApplyCalls, 0, "non-2xx status cannot replay staged cookies");
        await nonOkSvc.stop();

        boundedSvc.allowStagedCookies();
        assert.equal(boundedSvc.stageCookies(privateCookies), true);
        await boundedSvc.start();
        t.mock.timers.tick(100);
        await probeRejected;
        assert.equal(readerCancelled, 1, "the default probe cancels a response beyond 64 KiB");
        assert.equal(boundedSvc.lastStatus(), null, "oversized status has no supervisor authority");

        t.mock.timers.tick(100);
        assert.equal(fetchCalls, 3, "the oversized physical probe settles before the next poll");
        await validApplied;
        assert.deepEqual(
            boundedSvc.lastStatus(),
            {
                paired: true,
                connected: false,
                state: "paired",
                phoneID: "",
                lastPhoneResponse: "",
                phoneResponding: false,
                browserActive: false
            },
            "a later bounded full sidecar response recovers normally"
        );
    } finally {
        await nonOkSvc.stop();
        await boundedSvc.stop();
        Object.defineProperty(globalThis, "fetch", fetchDescriptor);
    }
});

test("stop aborts an admitted status probe but does not wait for an abort-ignoring dependency", async t => {
    t.mock.timers.enable();
    const fc = fakeChild();
    let signal: AbortSignal | undefined;
    let settleProbe!: (status: RcsSidecarStatus | null) => void;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-stop-probe-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        healthPollMs: 100,
        statusProbeTimeoutMs: 10_000,
        statusProbe: (_url, _secret, probeSignal) => {
            signal = probeSignal;
            return new Promise<RcsSidecarStatus | null>(resolve => {
                settleProbe = resolve;
            });
        }
    });

    await svc.start();
    t.mock.timers.tick(100);
    assert.ok(signal);

    const stopping = svc.stop();
    let stopSettled = false;
    void stopping.then(() => {
        stopSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(signal?.aborted, true, "stop synchronously aborts the exact run's probe");
    assert.equal(stopSettled, true, "an abort-ignoring probe cannot hold the process stop open");
    await stopping;

    settleProbe({ paired: true, connected: true, state: "failed" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(svc.lastStatus(), null, "a late stopped-run response cannot restore health state");
});

test("child exit aborts A's probe and the replacement B receives fresh ownership", async t => {
    t.mock.timers.enable();
    const runA = fakeChild();
    const runB = fakeChild();
    const children = [runA, runB];
    const signals: Array<AbortSignal | undefined> = [];
    const settle: Array<(status: RcsSidecarStatus | null) => void> = [];
    let spawns = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/definitely-unpaired-probe-generation-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => children[spawns++]!.child,
        healthPollMs: 100,
        statusProbeTimeoutMs: 10_000,
        restartDelayMs: () => 0,
        statusProbe: (_url, _secret, signal) => {
            signals.push(signal);
            return new Promise<RcsSidecarStatus | null>(resolve => settle.push(resolve));
        }
    });

    await svc.start();
    try {
        t.mock.timers.tick(100);
        assert.ok(signals[0]);
        runA.emitExit(1);
        assert.equal(signals[0]?.aborted, true, "the exact terminal run aborts its physical probe");

        t.mock.timers.tick(0);
        await Promise.resolve();
        assert.equal(spawns, 2, "the current unexpected exit still restarts exactly once");
        t.mock.timers.tick(100);
        assert.equal(signals.length, 2);
        assert.ok(signals[1]);
        assert.notEqual(signals[1], signals[0]);
        assert.equal(signals[1]?.aborted, false, "B owns a fresh, un-aborted probe signal");

        settle[0]?.({ paired: true, connected: false, state: "failed" });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(svc.lastStatus(), null, "late A status cannot become B's health truth");
        assert.equal(svc.acceptsRecoveryCookies(), false, "late A cannot change B's pairing policy");

        const statusB: RcsSidecarStatus = { paired: true, connected: false, state: "paired" };
        settle[1]?.(statusB);
        await Promise.resolve();
        await Promise.resolve();
        assert.deepEqual(svc.lastStatus(), statusB);
        assert.equal(svc.health().ok, true, "connected:false remains informational for current B");
    } finally {
        for (const resolve of settle) resolve(null);
        await svc.stop();
    }
});

test("a synchronous status-probe throw is contained and a later tick can recover", async t => {
    t.mock.timers.enable();
    const fc = fakeChild();
    const privateCanary = "violet-probe-throw /Users/alice/private token=secret";
    const debugMessages: string[] = [];
    const status: RcsSidecarStatus = { paired: true, connected: false, state: "paired" };
    let calls = 0;
    const logger = {
        ...silent,
        debug: (...args: unknown[]) => debugMessages.push(args.map(String).join(" "))
    } as unknown as typeof silent;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-sync-throw-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger,
        spawn: () => fc.child,
        healthPollMs: 100,
        statusProbeTimeoutMs: 1_000,
        statusProbe: () => {
            calls += 1;
            if (calls === 1) throw Object.assign(new Error(privateCanary), { code: "EIO" });
            return Promise.resolve(status);
        }
    });

    await svc.start();
    try {
        assert.doesNotThrow(() => t.mock.timers.tick(100));
        await Promise.resolve();
        await Promise.resolve();

        assert.equal(calls, 2);
        assert.deepEqual(svc.lastStatus(), status);
        assert.match(debugMessages.join("\n"), /status poll failed; code=EIO/);
        assert.doesNotMatch(debugMessages.join("\n"), /violet-probe-throw|alice|token=secret/);
    } finally {
        await svc.stop();
    }
});

test("an unexpected child exit auto-restarts on the next macrotask", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    let authorityInvalidations = 0;
    t.svc.onRequestAuthorityInvalidated(() => {
        authorityInvalidations += 1;
    });
    await t.svc.start();
    assert.equal(t.spawns(), 1);
    t.fc.emitExit(1); // crash → schedule a restart
    assert.equal(authorityInvalidations, 1, "an unexpected exit revokes phone/request authority synchronously");
    await new Promise(r => setTimeout(r, 5));
    assert.equal(t.spawns(), 2, "sidecar respawned after an unexpected exit");
    await t.svc.stop();
});

test("the restart backoff is consulted with the incrementing attempt number", async () => {
    // Prove the backoff hook actually runs (and is fed the 0-based attempt index), not just that
    // *a* restart happened. statusProbe stays null so a health poll never resets the restart count.
    const attempts: number[] = [];
    const t = makeService({ enabled: true, pingMinutes: 20 }, null, attempt => {
        attempts.push(attempt);
        return 0; // still fire promptly so the test stays fast
    });
    await t.svc.start();
    for (let i = 0; i < 3; i++) {
        t.fc.emitExit(1);
        await new Promise(r => setTimeout(r, 5));
    }
    // Backoff is computed once per scheduled restart, fed the pre-increment attempt index 0,1,2…
    assert.deepEqual(attempts, [0, 1, 2], "backoff delay was requested for each attempt, in order");
    assert.equal(t.spawns(), 4, "initial spawn + one respawn per crash");
    await t.svc.stop();
});

// ---- restart policy: rolling window, then a slow ladder that NEVER gives up ----
//
// These pin the fix for the 2026-07-23 four-day RCS outage. The old policy was a LIFETIME
// cap of 6 restarts: it burned the whole budget in ~62s against a deterministically
// un-bootable session, logged one warn, and never tried again for the life of the process
// — including across a full app restart, because each boot re-burned the same 6 attempts.

test("a crash burst is capped inside the rolling window (fast respawns stop at 5)", async () => {
    // statusProbe stays null so a live /status never resets the budget.
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    for (let i = 0; i < 12; i++) {
        t.fc.emitExit(1);
        await new Promise(r => setTimeout(r, 5));
    }
    // Initial spawn + exactly MAX_RESTARTS_IN_WINDOW (5) fast respawns. Further attempts are
    // still scheduled, but on the slow ladder (minutes), so they cannot land inside this test.
    assert.equal(t.spawns(), 6, "fast burst caps at 5 respawns (6 total spawns)");
    await t.svc.stop();
});

test("exhausting the burst does NOT give up — it descends to the slow ladder and announces once", async () => {
    const faults: RcsSidecarFault[] = [];
    const t = makeService({ enabled: true, pingMinutes: 20 }, null, () => 0, faults);
    await t.svc.start();
    for (let i = 0; i < 12; i++) {
        t.fc.emitExit(1);
        await new Promise(r => setTimeout(r, 5));
    }
    assert.equal(t.svc.onSlowLadder, true, "supervisor is on the slow revival ladder, not abandoned");

    const exhausted = faults.filter(f => f.kind === "burst-exhausted");
    assert.equal(exhausted.length, 1, "the descent is announced EXACTLY once, not per slow tick");
    assert.ok(exhausted[0]!.nextRetryMs > 0, "a further attempt is genuinely scheduled");
    assert.match(exhausted[0]!.detail, /crash-looped/);

    // The outage must be legible, not reported as "starting".
    const h = t.svc.health();
    assert.equal(h.ok, false);
    assert.match(h.detail ?? "", /repeatedly failed to start|slow schedule/);
    await t.svc.stop();
});

test("a live /status resets the restart budget so the next crash gets a full burst", async () => {
    const status: RcsSidecarStatus = { paired: true, connected: true, state: "paired" };
    const t = makeService({ enabled: true, pingMinutes: 20 }, status);
    await t.svc.start();
    // Crash a few times, then let the health poll (healthPollMs: 1) observe a live child.
    for (let i = 0; i < 3; i++) {
        t.fc.emitExit(1);
        await new Promise(r => setTimeout(r, 5));
    }
    await new Promise(r => setTimeout(r, 20));
    assert.equal(t.svc.restartsInWindow, 0, "a healthy child clears the rolling window");
    assert.equal(t.svc.onSlowLadder, false);
    await t.svc.stop();
});

test("a process error alone retains ownership until close confirms termination", async () => {
    // `error` can describe a failed operation on an otherwise-live child. A failed spawn is
    // followed by `close`; until that terminal event arrives, replacing the child could overlap
    // two OS processes.
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    assert.equal(t.svc.isRunning(), true);
    t.fc.emitError(Object.assign(new Error("spawn gator-rcs ENOENT"), { code: "ENOENT" }));
    await new Promise(r => setTimeout(r, 5));
    assert.equal(t.spawns(), 1, "an error without exit/close cannot release process ownership");
    assert.equal(t.svc.isRunning(), true);

    t.fc.emitClose(null);
    await new Promise(r => setTimeout(r, 5));
    assert.equal(t.spawns(), 2, "close confirms termination and permits one restart");
    assert.match(t.svc.lastExitReason ?? "", /ENOENT/);
    await t.svc.stop();
});

test("error, exit, and close for the same child settle only once (no double restart)", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    t.fc.emitError(new Error("boom"));
    t.fc.emitExit(1);
    t.fc.emitClose(1); // Node normally emits close after exit; both belong to one termination.
    await new Promise(r => setTimeout(r, 10));
    assert.equal(t.spawns(), 2, "one crash produces exactly one respawn");
    await t.svc.stop();
});

test("refresh() restarts the child, and stops it when rcs is disabled", async () => {
    const settings = { enabled: true, pingMinutes: 20 };
    const t = makeService(settings);
    await t.svc.start();
    assert.equal(t.spawns(), 1);

    await t.svc.refresh();
    assert.equal(t.spawns(), 2, "refresh() relaunches to pick up changed settings");
    assert.deepEqual(
        t.fc.state.signals,
        ["SIGTERM"],
        "a synchronous exit inside kill must clear the stop fence before replacement"
    );
    assert.equal(t.svc.isRunning(), true);

    settings.enabled = false;
    await t.svc.refresh();
    assert.equal(t.svc.isRunning(), false, "refresh() stops the child once rcs is disabled");
    assert.equal(t.spawns(), 2, "and does not relaunch it");
});

test("stop() kills the child and prevents an auto-restart", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    await t.svc.stop();
    assert.equal(t.fc.state.killed, true);
    assert.equal(t.svc.isRunning(), false);
    t.fc.emitExit(0); // exit AFTER stop → must NOT restart
    await new Promise(r => setTimeout(r, 5));
    assert.equal(t.spawns(), 1, "no restart after an intentional stop");
});

test("stop waits for a real terminal event and is single-flight while SIGTERM is pending", async () => {
    const fc = fakeChild({ exitOnSignal: null });
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        statusProbe: async () => null,
        healthPollMs: 60_000,
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    await svc.start();

    const stopping = svc.stop();
    assert.equal(svc.stop(), stopping, "concurrent callers share the exact physical stop lease");
    let settled = false;
    void stopping.then(() => {
        settled = true;
    });
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.deepEqual(fc.state.signals, ["SIGTERM"]);
    assert.equal(settled, false, "SIGTERM delivery is not evidence that the process exited");
    assert.equal(svc.isRunning(), false, "intentional stop withdraws readiness before exit or close");

    fc.emitExit(0);
    fc.emitClose(0);
    await stopping;
    assert.equal(settled, true);
    assert.equal(svc.isRunning(), false);
});

test("stop escalates once to SIGKILL after the graceful deadline", async () => {
    const fc = fakeChild({ exitOnSignal: "SIGKILL" });
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        statusProbe: async () => null,
        healthPollMs: 60_000,
        stopGraceMs: 5,
        stopKillTimeoutMs: 50
    });
    await svc.start();
    await svc.stop();

    assert.deepEqual(fc.state.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(svc.isRunning(), false);
});

test("a no-exit child fails finitely, retains ownership, and permits a fresh start only after late close", async () => {
    const privateProse = "violet-stop-canary password=secret /Users/alice/private";
    const captured: string[] = [];
    const logger = {
        ...silent,
        warn: (...args: unknown[]) => captured.push(args.map(String).join(" ")),
        error: (...args: unknown[]) => captured.push(args.map(String).join(" "))
    } as unknown as typeof silent;
    const runA = fakeChild({ exitOnSignal: null });
    const runB = fakeChild();
    const children = [runA, runB];
    let spawns = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger,
        spawn: () => children[spawns++]!.child,
        statusProbe: async () => null,
        healthPollMs: 60_000,
        stopGraceMs: 5,
        stopKillTimeoutMs: 5
    });
    await svc.start();

    const stopping = svc.stop();
    const fixedFailure = {
        name: "RcsSidecarStopError",
        message: "rcs sidecar did not exit after forced termination"
    };
    await assert.rejects(stopping, fixedFailure);
    const retained = svc.stop();
    assert.equal(retained, stopping, "the rejected stop remains the admission fence while A may be alive");
    await assert.rejects(retained, fixedFailure);
    assert.deepEqual(runA.state.signals, ["SIGTERM", "SIGKILL"]);
    assert.deepEqual(svc.health(), {
        ok: false,
        detail: "rcs sidecar shutdown is incomplete",
        classification: { state: "degraded", requirement: "required" }
    });

    await assert.rejects(svc.refresh(), fixedFailure);
    await assert.rejects(svc.start(), fixedFailure);
    assert.equal(spawns, 1, "refresh/start cannot overlap an OS process whose termination is unknown");
    assert.deepEqual(runA.state.signals, ["SIGTERM", "SIGKILL"], "the retained lease does not re-signal A");

    runA.emitError(Object.assign(new Error(privateProse), { code: "EIO" }));
    assert.equal(svc.isRunning(), false, "an error cannot reopen readiness for the intentionally stopped child");
    assert.equal(spawns, 1);
    assert.doesNotMatch(JSON.stringify(captured), /violet-stop-canary|password=secret|alice/);

    runA.emitClose(null);
    assert.equal(svc.isRunning(), false, "late close finally releases A ownership");
    await svc.start();
    assert.equal(spawns, 2, "the old rejected stop does not permanently poison a fresh start");
    assert.equal(svc.isRunning(), true);
    await svc.stop();
});

test("refresh withdraws readiness before A's delayed terminal event and waits to spawn B", async () => {
    const runA = fakeChild({ exitOnSignal: null });
    const runB = fakeChild();
    const children = [runA, runB];
    let spawns = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => children[spawns++]!.child,
        statusProbe: async () => null,
        healthPollMs: 60_000,
        stopGraceMs: 1_000,
        stopKillTimeoutMs: 1_000
    });
    let authorityInvalidations = 0;
    svc.onRequestAuthorityInvalidated(() => {
        authorityInvalidations += 1;
    });
    await svc.start();
    assert.equal(svc.admissionGeneration(), 1);

    const refreshing = svc.refresh();
    assert.equal(authorityInvalidations, 1, "refresh revokes request authority synchronously");
    let settled = false;
    void refreshing.then(() => {
        settled = true;
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(runA.state.signals, ["SIGTERM"]);
    assert.equal(svc.isRunning(), false, "the draining child is owned but no longer ready for requests");
    assert.equal(spawns, 1, "B cannot spawn while A still has process ownership");
    assert.equal(settled, false);

    runA.emitClose(0);
    await refreshing;
    assert.equal(spawns, 2);
    assert.equal(svc.admissionGeneration(), 2, "the replacement child has a distinct admission generation");
    assert.equal(svc.isRunning(), true);
    await svc.stop();
});

test("concurrent stop, refreshes, and start share one TERM-to-KILL sequence and spawn one B", async () => {
    const runA = fakeChild({ exitOnSignal: "SIGKILL" });
    const runB = fakeChild();
    const children = [runA, runB];
    let spawns = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => children[spawns++]!.child,
        statusProbe: async () => null,
        healthPollMs: 60_000,
        stopGraceMs: 5,
        stopKillTimeoutMs: 50
    });
    await svc.start();

    const stopping = svc.stop();
    assert.equal(svc.stop(), stopping);
    const refreshA = svc.refresh();
    const refreshB = svc.refresh();
    const starting = svc.start();
    await Promise.all([stopping, refreshA, refreshB, starting]);

    assert.deepEqual(runA.state.signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(spawns, 2, "all admissions converge on exactly one replacement");
    assert.equal(svc.isRunning(), true);
    await svc.stop();
});

test("SIGTERM false or throw follows the same contained forced-stop path", async () => {
    for (const behavior of ["false", "throw"] as const) {
        const fc = fakeChild({ exitOnSignal: "SIGKILL" });
        if (behavior === "false") fc.state.killResults.set("SIGTERM", false);
        else fc.state.killErrors.set("SIGTERM", new Error("private signal failure prose"));
        const svc = new RcsSidecarService({
            binPath: "gator-rcs",
            sessionFile: "/tmp/rcs-session.json",
            settings: () => ({ enabled: true, pingMinutes: 20 }),
            logger: silent,
            spawn: () => fc.child,
            statusProbe: async () => null,
            healthPollMs: 60_000,
            stopGraceMs: 1_000,
            stopKillTimeoutMs: 50
        });
        await svc.start();
        await svc.stop();
        assert.deepEqual(fc.state.signals, ["SIGTERM", "SIGKILL"], behavior);
        assert.equal(svc.isRunning(), false, behavior);
    }
});

test("stale A status and terminal events cannot mutate or restart B; B's own exit restarts once", async () => {
    const runA = fakeChild();
    const runB = fakeChild();
    const runC = fakeChild();
    const children = [runA, runB, runC];
    let spawns = 0;
    let firstProbeStarted!: () => void;
    const firstProbe = new Promise<void>(resolve => {
        firstProbeStarted = resolve;
    });
    let resolveOldStatus!: (status: RcsSidecarStatus) => void;
    let probeCalls = 0;
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/definitely-unpaired-stale-run-rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => children[spawns++]!.child,
        statusProbe: async () => {
            probeCalls += 1;
            if (probeCalls !== 1) return null;
            firstProbeStarted();
            return await new Promise<RcsSidecarStatus>(resolve => {
                resolveOldStatus = resolve;
            });
        },
        healthPollMs: 1,
        restartDelayMs: () => 0
    });
    await svc.start();
    await firstProbe;
    assert.equal(svc.acceptsRecoveryCookies(), false);
    await svc.refresh();
    assert.equal(spawns, 2);

    resolveOldStatus({ paired: true, connected: false, state: "failed" });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(svc.lastStatus(), null, "A's deferred status cannot become B's health truth");
    assert.equal(svc.acceptsRecoveryCookies(), false, "A's stale pairing truth cannot mutate B's policy");
    const reasonBeforeStaleEvents = svc.lastExitReason;
    runA.emitError(new Error("stale A private prose"));
    runA.emitExit(9);
    runA.emitClose(9);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(spawns, 2, "stale A events cannot schedule another child");
    assert.equal(svc.lastExitReason, reasonBeforeStaleEvents);

    runB.emitExit(1);
    runB.emitClose(1);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(spawns, 3, "current B's duplicate terminal events schedule exactly one C");
    assert.equal(svc.isRunning(), true);
    await svc.stop();
});

test("health reflects running + last /status; connected:false is NOT a fault", async () => {
    // Expired cookies → paired:true, connected:false, still a 200 /status. Must stay ok.
    const status: RcsSidecarStatus = { paired: true, connected: false, state: "paired" };
    const t = makeService({ enabled: true, pingMinutes: 20 }, status);

    // Not started yet → unhealthy (child not running).
    assert.equal(t.svc.health().ok, false);
    assert.match(t.svc.health().detail ?? "", /not running/);

    await t.svc.start();
    // The prompt probe starts when the child reports its port and settles one microtask later.
    await Promise.resolve();
    assert.equal(t.svc.health().ok, true);
    assert.match(t.svc.health().detail ?? "", /responsive/);

    // Let the fast health poll land the /status.
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(t.svc.lastStatus(), status);
    const h = t.svc.health();
    assert.equal(h.ok, true, "connected:false is informational, not a fault");
    assert.equal(h.detail, "rcs sidecar is responsive");
    assert.deepEqual(h.classification, { state: "healthy", requirement: "required" });

    await t.svc.stop();
    assert.equal(t.svc.lastStatus(), null, "stop() clears the last status");
});

test("health flips to a fault when the bridge is logged out (state=failed)", async () => {
    // A sticky logged-out bridge still answers 200 with a live child, but RCS is effectively dead
    // until re-auth — health() must surface it as ok:false so the dashboard flags it.
    const status: RcsSidecarStatus = { paired: true, connected: false, state: "failed" };
    const t = makeService({ enabled: true, pingMinutes: 20 }, status);

    await t.svc.start();
    // Let the fast health poll land the failed /status.
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(t.svc.lastStatus(), status);
    const h = t.svc.health();
    assert.equal(h.ok, false, "state=failed is a real fault even though the child is alive");
    assert.match(h.detail ?? "", /logged out|state=failed/);

    await t.svc.stop();
});

test("the slow ladder ESCALATES (5→10→20→40→60min) and never falls back to fast respawns", async () => {
    // Regression guard for an oscillation bug found by re-reading the diff: the first slow delay
    // (5 min) outlives the 60s rolling window, so a naive implementation prunes every timestamp
    // before that retry fires, sees an untouched burst budget, and drops back to 500ms respawns
    // forever — ~72 doomed spawns an hour, never escalating past the first rung.
    //
    // NOTE the two phases. Crashes must be RAPID to spend the burst (crashes spread minutes apart
    // are not a crash loop, and the rolling window is right to forgive them); only then does
    // advancing the clock prove we STAY on the ladder.
    const delays: number[] = [];
    let clock = 0;
    const fc = fakeChild();
    const svc = new RcsSidecarService({
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true, pingMinutes: 20 }),
        logger: silent,
        spawn: () => fc.child,
        statusProbe: async () => null,
        healthPollMs: 60_000, // never fires during the test → the budget is never reset
        now: () => clock,
        restartDelayMs: () => 0 // collapse the FAST rungs only; the slow ladder ignores this hook
    });
    const realSetTimeout = globalThis.setTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms?: number) => {
        delays.push(ms ?? 0);
        return realSetTimeout(fn, 0);
    }) as unknown as typeof setTimeout;
    try {
        await svc.start();
        // Phase 1 — a genuine crash loop: 6 rapid crashes, clock frozen, spends the burst.
        for (let i = 0; i < 6; i++) {
            fc.emitExit(1);
            await new Promise(r => realSetTimeout(r, 5));
        }
        assert.equal(svc.onSlowLadder, true, "6 rapid crashes must descend to the slow ladder");
        // Phase 2 — keep crashing, now with the clock jumping well past the rolling window.
        for (let i = 0; i < 5; i++) {
            clock += 30 * 60_000;
            fc.emitExit(1);
            await new Promise(r => realSetTimeout(r, 5));
        }
    } finally {
        (globalThis as { setTimeout: unknown }).setTimeout = realSetTimeout;
    }

    const restartDelays = delays.filter(delay => delay === 0 || delay >= 5 * 60_000);
    const firstSlowIdx = restartDelays.findIndex(d => d >= 5 * 60_000);
    assert.ok(firstSlowIdx >= 0, `expected a slow-ladder delay, got ${JSON.stringify(delays)}`);
    const slow = restartDelays.slice(firstSlowIdx);
    // THE BUG: without the `#onSlowLadder ||` guard these fall back to 0/500ms once the window
    // prunes, so this is the assertion that actually fails on the broken implementation.
    assert.ok(
        slow.every(d => d >= 5 * 60_000),
        `no fast respawn may follow the descent: ${JSON.stringify(delays)}`
    );
    for (let i = 1; i < slow.length; i++) {
        assert.ok(slow[i]! >= slow[i - 1]!, `ladder must not go backwards: ${JSON.stringify(slow)}`);
    }
    assert.ok(
        slow.some(d => d > 5 * 60_000),
        `ladder must ESCALATE past 5min: ${JSON.stringify(slow)}`
    );
    assert.ok(
        slow.every(d => d <= 60 * 60_000),
        `ladder must cap at 60min: ${JSON.stringify(slow)}`
    );
    await svc.stop();
});

test("sidecar output and process errors retain safe metadata without sending private prose to Logger", async () => {
    const privateProse =
        "the violet otter left at midnight password=child-secret /Users/alice/Library/private-message.txt";
    const captured: { level: string; args: unknown[] }[] = [];
    const capturing = {
        ...silent,
        info: (...args: unknown[]) => captured.push({ level: "info", args }),
        warn: (...args: unknown[]) => captured.push({ level: "warn", args }),
        error: (...args: unknown[]) => captured.push({ level: "error", args })
    } as unknown as typeof silent;

    const fc = fakeChild();
    const svc = new RcsSidecarService({
        onFault: () => undefined,
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true }) as RcsSettings,
        logger: capturing,
        spawn: () => fc.child,
        statusProbe: async () => null,
        healthPollMs: 1_000_000,
        restartDelayMs: () => 1_000_000
    });
    await svc.start();
    try {
        fc.emitStdout(`2:31PM WRN ${privateProse}\n`);
        fc.emitStderr(`${privateProse}\n`);
        fc.emitStdout(`2:31PM INF ${privateProse}\n`);
        fc.emitError(Object.assign(new Error(privateProse), { code: "ENOENT", errno: -2 }));
    } finally {
        await svc.stop();
    }

    const reachedLogger = JSON.stringify(captured);
    assert.doesNotMatch(reachedLogger, /violet otter|child-secret|alice|private-message/);
    assert.match(reachedLogger, /source=stdout severity=warn bytes=\d+ lines=1/);
    assert.match(reachedLogger, /source=stderr severity=warn bytes=\d+ lines=1/);
    assert.match(reachedLogger, /source=stdout severity=info bytes=\d+ lines=1/);
    assert.match(reachedLogger, /rcs sidecar process error; code=ENOENT errno=-2/);

    const outputCalls = captured.filter(call => String(call.args[0]).includes("output received"));
    assert.deepEqual(
        outputCalls.map(call => call.level),
        ["warn", "warn", "info"],
        "warning/error metadata remains durable while routine output stays at info"
    );
    assert.ok(
        captured.every(call => call.args.length === 1),
        "no arbitrary Error or output object reached Logger"
    );
});

/** Start a sidecar whose Logger records every call, for the output-forwarding tests below. */
async function startSidecarWithCapturedLogs() {
    const captured: { level: string; args: unknown[] }[] = [];
    const record =
        (level: string) =>
        (...args: unknown[]) =>
            captured.push({ level, args });
    const capturing = {
        ...silent,
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error")
    } as unknown as typeof silent;
    const fc = fakeChild();
    const svc = new RcsSidecarService({
        onFault: () => undefined,
        binPath: "gator-rcs",
        sessionFile: "/tmp/rcs-session.json",
        settings: () => ({ enabled: true }) as RcsSettings,
        logger: capturing,
        spawn: () => fc.child,
        statusProbe: async () => null,
        healthPollMs: 1_000_000,
        restartDelayMs: () => 1_000_000
    });
    await svc.start();
    return { fc, svc, captured };
}

/**
 * One bridge log line as the sidecar's zerolog console writer prints it: a grey time, a coloured
 * level label, a bold message, then cyan field names in zerolog's alphabetical order.
 */
function bridgeLogLine(level: "INF" | "WRN" | "ERR", message: string, fields: Record<string, string>): string {
    const colour = level === "ERR" ? 31 : level === "WRN" ? 33 : 32;
    const fieldParts = Object.entries({ component: "gator-rcs", ...fields }).map(
        ([name, value]) => `\u001b[36m${name}=\u001b[0m${value}`
    );
    const parts = [
        "\u001b[90m2026-10-04T16:44:01-06:00\u001b[0m",
        `\u001b[${colour}m${level}\u001b[0m`,
        `\u001b[1m${message}\u001b[0m`
    ];
    return [...parts, ...fieldParts].join(" ") + "\n";
}

test("a coloured ERR line from the bridge is copied to the log as its fixed sentence at error level", async () => {
    const { fc, svc, captured } = await startSidecarWithCapturedLogs();
    try {
        fc.emitStdout(
            "\u001b[90m2026-10-04T16:44:01-06:00\u001b[0m \u001b[31mERR\u001b[0m \u001b[1mGaia logged out\u001b[0m " +
                "\u001b[36mcomponent=\u001b[0mgator-rcs\n"
        );
    } finally {
        await svc.stop();
    }

    assert.deepEqual(
        captured.filter(call => call.level === "error"),
        [{ level: "error", args: ["rcs sidecar: Gaia logged out"] }]
    );
    assert.equal(
        captured.some(call => String(call.args[0]).includes("output received")),
        false,
        "a forwarded line is not also counted in the summary"
    );
});

test("a forwarded bridge line keeps only reviewed fields whose values are short labels or numbers", async () => {
    const { fc, svc, captured } = await startSidecarWithCapturedLogs();
    try {
        fc.emitStdout(
            bridgeLogLine("WRN", "RCS operation failed", {
                error_class: "authentication",
                operation: "list_conversations",
                status: "401",
                text_length: "12"
            })
        );
        fc.emitStdout(
            bridgeLogLine("WRN", "RCS operation failed", { operation: "/Users/alice/private", status: "401" })
        );
    } finally {
        await svc.stop();
    }

    assert.deepEqual(
        captured.filter(call => String(call.args[0]).startsWith("rcs sidecar: ")),
        [
            {
                level: "warn",
                args: [
                    "rcs sidecar: RCS operation failed; error_class=authentication; operation=list_conversations; status=401"
                ]
            },
            { level: "warn", args: ["rcs sidecar: RCS operation failed; status=401"] }
        ]
    );
    assert.doesNotMatch(JSON.stringify(captured), /alice|text_length/);
});

test("the hourly picture-part counts line is forwarded at warn with every number field", async () => {
    const { fc, svc, captured } = await startSidecarWithCapturedLogs();
    try {
        // A warning, so that it reaches bbd.log without persistLogs. The fields in zerolog's order.
        fc.emitStdout(
            bridgeLogLine("WRN", "RCS picture parts in the last hour", {
                fullsize_arrived_incoming: "1",
                fullsize_arrived_own: "2",
                fullsize_deduped: "0",
                fullsize_failed: "0",
                fullsize_limited: "0",
                fullsize_requested: "3",
                fullsize_timed_out: "1",
                fullsize_too_old: "1",
                parts_full: "5",
                parts_inline: "0",
                parts_not_ready: "0",
                parts_preview: "4"
            })
        );
    } finally {
        await svc.stop();
    }

    assert.deepEqual(
        captured.filter(call => String(call.args[0]).startsWith("rcs sidecar: ")),
        [
            {
                level: "warn",
                args: [
                    "rcs sidecar: RCS picture parts in the last hour; fullsize_arrived_incoming=1; " +
                        "fullsize_arrived_own=2; fullsize_deduped=0; fullsize_failed=0; fullsize_limited=0; " +
                        "fullsize_requested=3; fullsize_timed_out=1; fullsize_too_old=1; parts_full=5; " +
                        "parts_inline=0; parts_not_ready=0; parts_preview=4"
                ]
            }
        ]
    );
});

test("the sidecar's shutdown drain warning reaches bbd.log at warn", async () => {
    const { fc, svc, captured } = await startSidecarWithCapturedLogs();
    try {
        fc.emitStdout(
            bridgeLogLine("WRN", "Stopped waiting for in-flight Google calls; shutting down anyway", {
                active_mutations: "1"
            })
        );
    } finally {
        await svc.stop();
    }

    assert.deepEqual(
        captured.filter(call => String(call.args[0]).startsWith("rcs sidecar: ")),
        [{ level: "warn", args: ["rcs sidecar: Stopped waiting for in-flight Google calls; shutting down anyway"] }]
    );
});

test("an unknown coloured WRN line from the sidecar is summarised at warn without its text", async () => {
    const { fc, svc, captured } = await startSidecarWithCapturedLogs();
    try {
        fc.emitStdout(
            bridgeLogLine("WRN", "PRIVATE_UNKNOWN_SIDECAR_SENTENCE about the violet otter", { status: "401" })
        );
    } finally {
        await svc.stop();
    }

    const outputCalls = captured.filter(call => String(call.args[0]).includes("output received"));
    assert.equal(outputCalls.length, 1);
    assert.equal(outputCalls[0]!.level, "warn", "the colour-stripped WRN label sets the severity");
    assert.match(
        String(outputCalls[0]!.args[0]),
        /^rcs sidecar output received source=stdout severity=warn bytes=\d+ lines=1$/
    );
    assert.equal(
        captured.some(call => String(call.args[0]).startsWith("rcs sidecar: ")),
        false
    );
    assert.doesNotMatch(JSON.stringify(captured), /PRIVATE_UNKNOWN_SIDECAR_SENTENCE|violet otter/);
});

test("bbd parses the exact port line the Go sidecar prints", () => {
    // If either side renames the line, bbd would never accept a child and RCS would stay down.
    const mainGo = fs.readFileSync(new URL("../../rcs-sidecar/main.go", import.meta.url), "utf8");
    const prefix = /listeningPortReportPrefix = "([^"]+)"/.exec(mainGo)?.[1];
    assert.equal(readListeningPortReport(`${prefix}8099`), 8099);
});

test("every forwarded sidecar sentence is a fixed Msg() sentence in the Go bridge source", () => {
    const sidecarDir = new URL("../../rcs-sidecar/", import.meta.url);
    const goSource = fs
        .readdirSync(sidecarDir)
        .filter(name => name.endsWith(".go") && !name.endsWith("_test.go"))
        .map(name => fs.readFileSync(new URL(name, sidecarDir), "utf8"))
        .join("\n");

    for (const sentence of FORWARDED_SIDECAR_MESSAGES) {
        assert.ok(goSource.includes(`Msg("${sentence}")`), `not a Msg() sentence in the Go source: ${sentence}`);
        // The lookup takes the first matching sentence, so none may be another one plus more words.
        for (const other of FORWARDED_SIDECAR_MESSAGES) {
            assert.ok(other === sentence || !other.startsWith(`${sentence} `), `"${other}" starts with "${sentence}"`);
        }
    }
});

// ---- a child that is alive but no longer answers is restarted ----

test("four consecutive unanswered status probes terminate and restart a wedged child", async () => {
    let probes = 0;
    const t = makeService({ enabled: true, pingMinutes: 20 }, null, () => 0, [], async () => {
        probes += 1;
        throw new Error("no answer");
    });
    await t.svc.start();
    await new Promise(r => setTimeout(r, 60));
    assert.ok(probes >= 4, `probes ran (${probes})`);
    assert.ok(t.fc.state.signals.includes("SIGTERM"), "the wedged child is terminated");
    assert.ok(t.spawns() >= 2, `a replacement child is spawned through the normal restart path (${t.spawns()})`);
    await t.svc.stop();
});

test("an answer before the fourth unanswered probe resets the wedge count", async () => {
    let probes = 0;
    const live: RcsSidecarStatus = { paired: false, connected: false, state: "awaiting_cookies" };
    const t = makeService({ enabled: true, pingMinutes: 20 }, null, () => 0, [], async () => {
        probes += 1;
        if (probes % 4 === 0) return live;
        throw new Error("no answer");
    });
    await t.svc.start();
    await new Promise(r => setTimeout(r, 60));
    assert.ok(probes >= 8, `probes ran (${probes})`);
    assert.equal(t.spawns(), 1, "three failures followed by an answer never restart");
    assert.deepEqual(t.fc.state.signals, [], "the child is never signalled");
    await t.svc.stop();
});

test("an answer that fails validation is not an unanswered probe", async () => {
    // The default makeService probe returns `status` as given; null never validates.
    const t = makeService({ enabled: true, pingMinutes: 20 }, null);
    await t.svc.start();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(t.spawns(), 1, "a child that answers, however badly, is alive");
    await t.svc.stop();
});

test("onStatusObserved reports each validated status answer and honours unsubscribe", async () => {
    const status: RcsSidecarStatus = { paired: true, connected: true, state: "paired" };
    const t = makeService({ enabled: true, pingMinutes: 20 }, status);
    const observed: RcsSidecarStatus[] = [];
    const unsubscribe = t.svc.onStatusObserved(s => observed.push(s));
    await t.svc.start();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(observed.length >= 1, "the first probe answer is reported");
    assert.equal(observed[0]!.paired, true);
    unsubscribe();
    const seen = observed.length;
    await new Promise(r => setTimeout(r, 15));
    assert.equal(observed.length, seen, "an unsubscribed listener is not called again");
    await t.svc.stop();
});
