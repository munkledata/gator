import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { HelperInjector, type HelperProcessRunner } from "../src/host-platform/HelperInjector";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

/** Let queued macrotasks (the loop's setTimeout(0) backoff) drain. */
const flush = async (n = 12): Promise<void> => {
    for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0));
};

function tmpDylib(tag: string): string {
    const p = path.join(os.tmpdir(), `bb-injtest-${tag}-${process.pid}.dylib`);
    fs.writeFileSync(p, "x");
    return p;
}

/**
 * A faithful mock of the OS runner: `spawnInjected` returns a promise that stays pending
 * (the "app is running") until either the test calls `exitOne()` or `killApp` is invoked
 * (a kill makes the running app exit) — exactly how the real lifecycle behaves.
 */
class MockRunner implements HelperProcessRunner {
    spawns: Array<{ binary: string; dylib: string }> = [];
    kills: string[] = [];
    hides: string[] = [];
    #pending: Array<() => void> = [];

    /** When set (even to null), overrides what resolveAppBinary returns. */
    binaryOverride?: string | null;
    /** When true, spawnInjected rejects immediately (the app failed to launch). */
    rejectSpawn = false;
    /** Invoked with the running spawn count on every spawnInjected call. */
    onSpawn?: (n: number) => void;

    resolveAppBinary(appName: string): string | null {
        if (this.binaryOverride !== undefined) return this.binaryOverride;
        return `/Apps/${appName}`;
    }
    async killApp(appName: string): Promise<void> {
        this.kills.push(appName);
        this.#pending.shift()?.();
    }
    async hideApp(appName: string): Promise<void> {
        this.hides.push(appName);
    }
    spawnInjected(binary: string, dylib: string): Promise<void> {
        this.spawns.push({ binary, dylib });
        this.onSpawn?.(this.spawns.length);
        if (this.rejectSpawn) return Promise.reject(new Error("spawn failed to launch"));
        return new Promise<void>(resolve => this.#pending.push(resolve));
    }
    exitOne(): void {
        this.#pending.shift()?.();
    }
}

test("injects an enabled target with DYLD_INSERT and relaunches when it exits", async () => {
    const runner = new MockRunner();
    const dylib = tmpDylib("msg");
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [{ appName: "Messages", dylibPath: dylib, isEnabled: () => true }]
    });

    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 1, "spawned once on start");
    assert.deepEqual(runner.spawns[0], { binary: "/Apps/Messages", dylib });

    runner.exitOne(); // the app quit on its own
    await flush();
    assert.equal(runner.spawns.length, 2, "relaunched after the app exited");

    await injector.stop();
    fs.unlinkSync(dylib);
});

test("skips a disabled target (and reinject reports injected vs skipped)", async () => {
    const runner = new MockRunner();
    const msg = tmpDylib("msg2");
    const ft = tmpDylib("ft2");
    let ftEnabled = false;
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            { appName: "Messages", dylibPath: msg, isEnabled: () => true },
            { appName: "FaceTime", dylibPath: ft, isEnabled: () => ftEnabled }
        ]
    });

    await injector.start();
    await flush();
    assert.deepEqual(
        runner.spawns.map(s => s.binary),
        ["/Apps/Messages"],
        "only the enabled target is injected"
    );

    // Enable FaceTime, then reinject: both should be injected; nothing skipped.
    ftEnabled = true;
    const result = await injector.reinject();
    await flush();
    assert.deepEqual(result.injected.sort(), ["FaceTime", "Messages"]);
    assert.deepEqual(result.skipped, []);
    assert.ok(runner.spawns.some(s => s.binary === "/Apps/FaceTime"), "FaceTime injected after reinject");

    await injector.stop();
    assert.ok(runner.kills.includes("Messages") && runner.kills.includes("FaceTime"), "stop kills both apps");
    fs.unlinkSync(msg);
    fs.unlinkSync(ft);
});

test("no targets (resources dir unset) is a no-op", async () => {
    const runner = new MockRunner();
    const injector = new HelperInjector({ runner, logger: silent, targets: [], backoffMs: 0, hideDelayMs: 0 });
    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 0);
    await injector.stop();
});

test("retries then gives up after MAX_FAILURES consecutive spawn failures", async () => {
    const runner = new MockRunner();
    runner.rejectSpawn = true; // every launch attempt fails
    const dylib = tmpDylib("giveup");
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [{ appName: "Messages", dylibPath: dylib, isEnabled: () => true }]
    });

    await injector.start();
    await flush(40);
    // It retries after each failure but stops once it hits MAX_FAILURES (5) in a row.
    // If the give-up guard (`failures < MAX_FAILURES`) were removed, this would spin forever.
    assert.equal(runner.spawns.length, 5, "retried and gave up at exactly MAX_FAILURES");

    await injector.stop();
    fs.unlinkSync(dylib);
});

test("a spawn failure past the failure window resets the consecutive-failure counter", async () => {
    const runner = new MockRunner();
    runner.rejectSpawn = true;
    const dylib = tmpDylib("window");
    let enabled = true;
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
        runner.onSpawn = (n): void => {
            fakeNow += 15_001; // each failure lands well past FAILURE_WINDOW_MS -> counter resets
            if (n >= 8) enabled = false; // bound the test; the loop breaks on the next catch
        };
        const injector = new HelperInjector({
            runner,
            logger: silent,
            backoffMs: 0,
            hideDelayMs: 0,
            targets: [{ appName: "Messages", dylibPath: dylib, isEnabled: () => enabled }]
        });

        await injector.start();
        await flush(60);
        // Without the failure-window reset, the counter would reach MAX_FAILURES and the loop
        // would give up at 5 spawns. Because every failure is past the window, the counter keeps
        // resetting and it keeps retrying until we disable it at the 8th attempt.
        assert.equal(runner.spawns.length, 8, "counter reset let it retry past MAX_FAILURES");

        await injector.stop();
    } finally {
        Date.now = realNow;
    }
    fs.unlinkSync(dylib);
});

test("does not spawn when the app binary cannot be located", async () => {
    const runner = new MockRunner();
    runner.binaryOverride = null; // resolveAppBinary returns null
    const dylib = tmpDylib("nobin");
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [{ appName: "Messages", dylibPath: dylib, isEnabled: () => true }]
    });

    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 0, "no spawn when the binary is missing");

    await injector.stop();
    fs.unlinkSync(dylib);
});

test("does not spawn when the helper dylib file is missing", async () => {
    const runner = new MockRunner();
    const missing = path.join(os.tmpdir(), `bb-injtest-missing-${process.pid}.dylib`);
    try {
        fs.unlinkSync(missing);
    } catch {
        /* already absent */
    }
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [{ appName: "Messages", dylibPath: missing, isEnabled: () => true }]
    });

    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 0, "no spawn when the dylib file is absent");

    await injector.stop();
});

test("refresh() kills a running app whose target was disabled and stops relaunching", async () => {
    const runner = new MockRunner();
    const dylib = tmpDylib("refresh");
    let enabled = true;
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [{ appName: "Messages", dylibPath: dylib, isEnabled: () => enabled }]
    });

    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 1, "running after start");

    // Config toggle: disable the target, then refresh().
    enabled = false;
    await injector.refresh();
    await flush();
    assert.ok(runner.kills.includes("Messages"), "refresh killed the now-disabled app");
    assert.equal(runner.spawns.length, 1, "did not relaunch after being disabled");

    await injector.stop();
    fs.unlinkSync(dylib);
});
