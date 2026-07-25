import { test } from "node:test";
import assert from "node:assert/strict";
import { CaffeinateService, type CaffeinateChild, type SpawnLike } from "../src/system/CaffeinateService";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

class FakeChild implements CaffeinateChild {
    handlers: Partial<Record<"exit" | "error", (arg: unknown) => void>> = {};
    kills = 0;
    on(ev: "exit" | "error", cb: (arg: unknown) => void): void {
        this.handlers[ev] = cb;
    }
    kill(): void {
        this.kills += 1;
    }
    emitExit(code: number | null): void {
        this.handlers.exit?.(code);
    }
    emitError(err: unknown): void {
        this.handlers.error?.(err);
    }
}

function makeSpawn() {
    const spawns: { cmd: string; args: readonly string[]; child: FakeChild }[] = [];
    const spawnImpl: SpawnLike = (cmd, args) => {
        const child = new FakeChild();
        spawns.push({ cmd, args, child });
        return child;
    };
    return { spawns, spawnImpl };
}

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function setup(initialEnabled: boolean) {
    const state = { enabled: initialEnabled };
    const { spawns, spawnImpl } = makeSpawn();
    const svc = new CaffeinateService({
        settings: () => ({ enabled: state.enabled }),
        logger: silent,
        spawn: spawnImpl,
        caffeinatePath: "/usr/bin/caffeinate",
        restartDelayMs: 5
    });
    return { svc, spawns, state };
}

test("enabled at start → spawns caffeinate with keep-awake flags", () => {
    const { svc, spawns } = setup(true);
    svc.start();
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.cmd, "/usr/bin/caffeinate");
    assert.deepEqual([...spawns[0]!.args], ["-i", "-m", "-s"]);
    assert.equal(svc.isRunning(), true);
});

test("disabled at start → does NOT spawn", () => {
    const { svc, spawns } = setup(false);
    svc.start();
    assert.equal(spawns.length, 0);
    assert.equal(svc.isRunning(), false);
});

test("toggling the switch ON at runtime (refresh) spawns caffeinate", () => {
    const { svc, spawns, state } = setup(false);
    svc.start();
    assert.equal(spawns.length, 0);
    state.enabled = true;
    svc.refresh();
    assert.equal(spawns.length, 1);
    assert.equal(svc.isRunning(), true);
});

test("toggling the switch OFF at runtime (refresh) kills caffeinate", () => {
    const { svc, spawns, state } = setup(true);
    svc.start();
    const child = spawns[0]!.child;
    state.enabled = false;
    svc.refresh();
    assert.equal(child.kills, 1);
    assert.equal(svc.isRunning(), false);
    // The subsequent exit event (from the kill) must NOT relaunch — it was intentional.
    child.emitExit(0);
    assert.equal(spawns.length, 1);
});

test("an UNEXPECTED death while enabled relaunches caffeinate", async () => {
    const { svc, spawns } = setup(true);
    svc.start();
    assert.equal(spawns.length, 1);
    // caffeinate dies on its own (still enabled + live) → relaunch after the backoff.
    spawns[0]!.child.emitExit(1);
    assert.equal(svc.isRunning(), false);
    await wait(25);
    assert.equal(spawns.length, 2, "should have relaunched");
    assert.equal(svc.isRunning(), true);
});

test("stop() kills caffeinate and no later exit relaunches it", async () => {
    const { svc, spawns } = setup(true);
    svc.start();
    const child = spawns[0]!.child;
    svc.stop();
    assert.equal(child.kills, 1);
    assert.equal(svc.isRunning(), false);
    child.emitExit(null); // exit fired by the kill
    await wait(25);
    assert.equal(spawns.length, 1, "must not relaunch after stop()");
});

test("a spawn 'error' (e.g. missing binary) drops the handle without hot-looping", async () => {
    const { svc, spawns } = setup(true);
    svc.start();
    spawns[0]!.child.emitError(new Error("ENOENT"));
    assert.equal(svc.isRunning(), false);
    await wait(25);
    assert.equal(spawns.length, 1, "error must not trigger an automatic relaunch");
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
    assert.doesNotThrow(() => svc.start());
    assert.equal(calls, 1, "spawn was attempted once");
    assert.equal(svc.isRunning(), false, "no child handle retained after a failed spawn");
    // No exit/error handlers were ever wired (spawn threw), so nothing can schedule a relaunch.
    await wait(25);
    assert.equal(calls, 1, "a synchronous spawn failure must not hot-loop into a relaunch");
    assert.equal(svc.isRunning(), false);
});

test("disabling DURING the restart backoff cancels the pending relaunch", async () => {
    const { svc, spawns, state } = setup(true);
    svc.start();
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

test("health reflects enabled + running state", () => {
    const { svc, state } = setup(true);
    svc.start();
    assert.equal(svc.health().ok, true);
    // Enabled but process gone = unhealthy.
    svc.stop();
    state.enabled = true;
    assert.equal(svc.health().ok, false);
    // Disabled = healthy no-op.
    state.enabled = false;
    assert.equal(svc.health().ok, true);
});
