import { test } from "node:test";
import assert from "node:assert/strict";
import { DisposableRegistry } from "../src/core/disposables";

test("disposes in LIFO order", async () => {
    const reg = new DisposableRegistry();
    const order: number[] = [];
    reg.add(() => void order.push(1));
    reg.add(() => void order.push(2));
    reg.add(() => void order.push(3));
    await reg.disposeAll();
    assert.deepEqual(order, [3, 2, 1]);
    assert.equal(reg.isDisposed, true);
});

test("setInterval is auto-cleared on disposeAll", async () => {
    const reg = new DisposableRegistry();
    let ticks = 0;
    reg.setInterval(() => ticks++, 1);
    await new Promise(r => setTimeout(r, 12));
    await reg.disposeAll();
    const after = ticks;
    await new Promise(r => setTimeout(r, 12));
    assert.equal(ticks, after, "interval kept firing after disposeAll");
});

test("track adopts a stoppable resource", async () => {
    const reg = new DisposableRegistry();
    let stopped = false;
    const resource = reg.track({ stop: () => void (stopped = true) });
    assert.ok(resource);
    await reg.disposeAll();
    assert.equal(stopped, true);
});

test("track calls exactly one teardown method (stop wins over close)", async () => {
    const reg = new DisposableRegistry();
    const calls: string[] = [];
    reg.track({ stop: () => void calls.push("stop"), close: () => void calls.push("close") });
    await reg.disposeAll();
    assert.deepEqual(calls, ["stop"], "only stop() called, not both");
});

test("track adopts a close-only resource (close branch)", async () => {
    const reg = new DisposableRegistry();
    let closed = false;
    reg.track({ close: () => void (closed = true) });
    await reg.disposeAll();
    assert.equal(closed, true, "close() should run when no stop() is present");
});

test("track adopts a dispose-only resource (dispose branch)", async () => {
    const reg = new DisposableRegistry();
    let disposed = false;
    reg.track({ dispose: () => void (disposed = true) });
    await reg.disposeAll();
    assert.equal(disposed, true, "dispose() should run when no stop()/close() is present");
});

test("disposeAll is idempotent: runs each disposable exactly once", async () => {
    const reg = new DisposableRegistry();
    let count = 0;
    reg.add(() => void count++);
    await reg.disposeAll();
    assert.equal(count, 1);
    await reg.disposeAll(); // second call must be a no-op, not re-run or throw
    assert.equal(count, 1, "second disposeAll() must not re-run disposables");
});

test("add after disposeAll throws", async () => {
    const reg = new DisposableRegistry();
    await reg.disposeAll();
    assert.throws(() => reg.add(() => {}), /cannot add after/);
});

test("a failing disposable does not stop the others, and is aggregated", async () => {
    const reg = new DisposableRegistry();
    let ran = false;
    reg.add(() => void (ran = true));
    reg.add(() => {
        throw new Error("teardown failed");
    });
    await assert.rejects(() => reg.disposeAll(), /1 disposable\(s\) failed/);
    assert.equal(ran, true);
});

test("size reflects registered count", () => {
    const reg = new DisposableRegistry();
    assert.equal(reg.size, 0);
    reg.add(() => {});
    assert.equal(reg.size, 1);
});
