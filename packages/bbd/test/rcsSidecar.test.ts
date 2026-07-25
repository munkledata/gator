import { test } from "node:test";
import assert from "node:assert/strict";
import {
    RcsSidecarService,
    type ChildHandle,
    type RcsSettings,
    type RcsSidecarStatus
} from "../src/rcs/RcsSidecarService";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

function fakeChild() {
    let onStdout: ((c: unknown) => void) | undefined;
    let onExit: ((c: unknown) => void) | undefined;
    const state = { killed: false, args: [] as string[], cmd: "", env: {} as NodeJS.ProcessEnv };
    const child: ChildHandle = {
        stdout: { on: (_e, cb) => (onStdout = cb) },
        stderr: { on: () => undefined },
        on: (e, cb) => {
            if (e === "exit") onExit = cb;
        },
        kill: () => {
            state.killed = true;
        }
    };
    return {
        child,
        state,
        emitStdout: (s: string) => onStdout?.(s),
        emitExit: (c: number) => onExit?.(c)
    };
}

function makeService(
    settings: RcsSettings,
    status: RcsSidecarStatus | null = null,
    restartDelayMs: (attempt: number) => number = () => 0 // default: fire the restart on the next macrotask
) {
    const fc = fakeChild();
    let spawns = 0;
    const svc = new RcsSidecarService({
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

test("auto-restart gives up after the MAX_RESTARTS cap (6)", async () => {
    // Hammer the child with crashes past the cap; the supervisor must stop respawning rather than
    // loop forever. statusProbe stays null so the restart counter is never reset by a live /status.
    const t = makeService({ enabled: true, pingMinutes: 20 });
    await t.svc.start();
    for (let i = 0; i < 12; i++) {
        t.fc.emitExit(1);
        await new Promise(r => setTimeout(r, 5));
    }
    // Initial spawn + exactly MAX_RESTARTS (6) respawns, then it plateaus.
    assert.equal(t.spawns(), 7, "restarts cap at 6 (7 total spawns) and stop growing");
    await t.svc.stop();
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
