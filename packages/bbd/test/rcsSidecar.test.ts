import { test } from "node:test";
import assert from "node:assert/strict";
import {
    RcsSidecarService,
    type ChildHandle,
    type RcsSettings,
    type RcsSidecarFault,
    type RcsSidecarStatus
} from "../src/rcs/RcsSidecarService";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

function fakeChild() {
    let onStdout: ((c: unknown) => void) | undefined;
    let onExit: ((c: unknown) => void) | undefined;
    let onError: ((c: unknown) => void) | undefined;
    const state = { killed: false, args: [] as string[], cmd: "", env: {} as NodeJS.ProcessEnv };
    const child: ChildHandle = {
        stdout: { on: (_e, cb) => (onStdout = cb) },
        stderr: { on: () => undefined },
        on: (e, cb) => {
            if (e === "exit") onExit = cb;
            if (e === "error") onError = cb;
        },
        kill: () => {
            state.killed = true;
        }
    };
    return {
        child,
        state,
        emitStdout: (s: string) => onStdout?.(s),
        emitExit: (c: number) => onExit?.(c),
        // Node emits `error` WITHOUT a following `exit` when the binary cannot be executed
        // at all (ENOENT/EACCES) — the case that used to wedge #child non-null forever.
        emitError: (e: Error) => onError?.(e)
    };
}

function makeService(
    settings: RcsSettings,
    status: RcsSidecarStatus | null = null,
    restartDelayMs: (attempt: number) => number = () => 0, // default: fire the restart on the next macrotask
    faults: RcsSidecarFault[] = []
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
        spawn: (cmd, args, opts) => {
            spawns += 1;
            fc.state.cmd = cmd;
            fc.state.args = args;
            fc.state.env = opts.env;
            return fc.child;
        },
        statusProbe: async () => status,
        healthPollMs: 1, // drive the health poll quickly in tests
        restartDelayMs
    });
    return { svc, fc, spawns: () => spawns };
}

test("rcs sidecar spawns the binary with the env contract and exposes port/secret", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    assert.equal(t.spawns(), 1, "spawned once");
    assert.equal(t.fc.state.cmd, "gator-rcs");
    assert.equal(t.svc.isRunning(), true);
    // The child env carries the full contract...
    assert.equal(t.fc.state.env.BBD_RCS_PORT, "8099");
    assert.equal(t.fc.state.env.BBD_RCS_SESSION_FILE, "/tmp/rcs-session.json");
    assert.equal(t.fc.state.env.BBD_RCS_LOG_LEVEL, "info");
    assert.equal(t.fc.state.env.BBD_RCS_PING_MINUTES, "20");
    assert.ok((t.fc.state.env.BBD_RCS_SECRET ?? "").length > 0, "a per-boot secret is generated");
    // ...and the getters expose the reachable API surface for later prompts.
    assert.equal(t.svc.port, 8099);
    assert.equal(t.svc.secret, t.fc.state.env.BBD_RCS_SECRET);
    assert.equal(t.svc.baseUrl(), "http://127.0.0.1:8099");
    await t.svc.stop();
});

test("rcs sidecar does nothing when disabled", async () => {
    const t = makeService({ enabled: false, pingMinutes: 20 });
    await t.svc.start();
    assert.equal(t.spawns(), 0);
    assert.equal(t.svc.isRunning(), false);
    assert.deepEqual(t.svc.health(), { ok: true, detail: "rcs disabled" });
});

test("an unexpected child exit auto-restarts on the next macrotask", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    assert.equal(t.spawns(), 1);
    t.fc.emitExit(1); // crash → schedule a restart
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
    assert.match(h.detail ?? "", /failing to start/);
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

test("a spawn error (ENOENT) settles the child and schedules a restart", async () => {
    // Node emits `error` with NO following `exit` when the binary cannot be executed. The old
    // handler only logged, leaving #child non-null forever: isRunning() reported a running
    // sidecar that had never existed, and no restart was ever scheduled.
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    assert.equal(t.svc.isRunning(), true);
    t.fc.emitError(Object.assign(new Error("spawn gator-rcs ENOENT"), { code: "ENOENT" }));
    await new Promise(r => setTimeout(r, 5));
    assert.equal(t.spawns(), 2, "a spawn error must schedule a restart, not wedge silently");
    assert.match(t.svc.lastExitReason ?? "", /ENOENT/);
    await t.svc.stop();
});

test("error and exit for the same child settle only once (no double restart)", async () => {
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    t.fc.emitError(new Error("boom"));
    t.fc.emitExit(1); // Node may emit BOTH for one child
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

test("health reflects running + last /status; connected:false is NOT a fault", async () => {
    // Expired cookies → paired:true, connected:false, still a 200 /status. Must stay ok.
    const status: RcsSidecarStatus = { paired: true, connected: false, state: "paired" };
    const t = makeService({ enabled: true, pingMinutes: 20 }, status);

    // Not started yet → unhealthy (child not running).
    assert.equal(t.svc.health().ok, false);
    assert.match(t.svc.health().detail ?? "", /not running/);

    await t.svc.start();
    // Before any poll lands, health is ok-but-starting.
    assert.equal(t.svc.health().ok, true);
    assert.match(t.svc.health().detail ?? "", /starting/);

    // Let the fast health poll land the /status.
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(t.svc.lastStatus(), status);
    const h = t.svc.health();
    assert.equal(h.ok, true, "connected:false is informational, not a fault");
    assert.match(h.detail ?? "", /paired=true connected=false state=paired/);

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

    const firstSlowIdx = delays.findIndex(d => d >= 5 * 60_000);
    assert.ok(firstSlowIdx >= 0, `expected a slow-ladder delay, got ${JSON.stringify(delays)}`);
    const slow = delays.slice(firstSlowIdx);
    // THE BUG: without the `#onSlowLadder ||` guard these fall back to 0/500ms once the window
    // prunes, so this is the assertion that actually fails on the broken implementation.
    assert.ok(
        slow.every(d => d >= 5 * 60_000),
        `no fast respawn may follow the descent: ${JSON.stringify(delays)}`
    );
    for (let i = 1; i < slow.length; i++) {
        assert.ok(slow[i]! >= slow[i - 1]!, `ladder must not go backwards: ${JSON.stringify(slow)}`);
    }
    assert.ok(slow.some(d => d > 5 * 60_000), `ladder must ESCALATE past 5min: ${JSON.stringify(slow)}`);
    assert.ok(slow.every(d => d <= 60 * 60_000), `ladder must cap at 60min: ${JSON.stringify(slow)}`);
    await svc.stop();
});

// Every diagnostic the sidecar emitted about the recurring 502s was being discarded. zerolog logs
// its auth-retry and reconnect messages at WRN, the level regex only matched FTL/ERR/fatal, so
// they were routed to logger.info and dropped by persistLogs=false. On prod
// `grep -c "rcs-sidecar" bbd.log` was literally 0 while the daemon logged hundreds of its OWN
// warnings about the same failures — the incident had to be diagnosed without them.
test("sidecar WRN lines are routed to warn so they survive persistLogs=false", async () => {
    const captured: { level: string; line: string }[] = [];
    const capturing = {
        ...silent,
        info: (m: string) => captured.push({ level: "info", line: m }),
        warn: (m: string) => captured.push({ level: "warn", line: m }),
        error: (m: string) => captured.push({ level: "error", line: m })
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
        // Real zerolog console output shapes.
        fc.emitStdout('2:31PM WRN RCS operation hit an auth error — refreshing token and retrying once op=send\n');
        fc.emitStdout('2:31PM ERR Failed to reconnect error="boom"\n');
        fc.emitStdout('2:31PM FTL could not start\n');
        fc.emitStdout('2:31PM INF Successfully reconnected to server\n');

        const at = (frag: string) => captured.find(c => c.line.includes(frag));
        assert.equal(at("hit an auth error")?.level, "warn", "WRN must be durable — this is the regression");
        assert.equal(at("Failed to reconnect")?.level, "warn", "ERR still routed to warn");
        assert.equal(at("could not start")?.level, "warn", "FTL still routed to warn");
        // Routine chatter must stay at info, or every healthy boot spams the durable log.
        assert.equal(at("Successfully reconnected")?.level, "info", "INF stays at info");
    } finally {
        await svc.stop();
    }
});
