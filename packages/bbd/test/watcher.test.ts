import { test } from "node:test";
import assert from "node:assert/strict";
import { Debouncer, ChatDbWatcher } from "../src/data/imessage/watcher";

// These tests use node:test's fake timers so debounce/ceiling behavior is DETERMINISTIC and
// instant, rather than racing real wall-clock timers (which starve under CPU load — the old
// "maxWait … no starvation" test failed intermittently in a loaded full-suite run).

test("Debouncer coalesces a burst into one trailing call", (t) => {
    t.mock.timers.enable();
    let calls = 0;
    const d = new Debouncer(() => calls++, 20);
    d.trigger();
    d.trigger();
    d.trigger();
    assert.equal(d.pending, true);
    assert.equal(calls, 0, "not called synchronously");
    t.mock.timers.tick(40);
    assert.equal(calls, 1, "called exactly once after the window");
    assert.equal(d.pending, false);
});

test("Debouncer fires again for a new burst after settling", (t) => {
    t.mock.timers.enable();
    let calls = 0;
    const d = new Debouncer(() => calls++, 15);
    d.trigger();
    t.mock.timers.tick(30);
    d.trigger();
    t.mock.timers.tick(30);
    assert.equal(calls, 2);
});

test("cancel prevents a pending call", (t) => {
    t.mock.timers.enable();
    let calls = 0;
    const d = new Debouncer(() => calls++, 15);
    d.trigger();
    d.cancel();
    t.mock.timers.tick(30);
    assert.equal(calls, 0);
});

test("maxWait fires within the ceiling even under a continuous trigger stream (no starvation)", (t) => {
    t.mock.timers.enable();
    let calls = 0;
    // Debounce 30ms, ceiling 50ms. Re-trigger every 10ms (< debounce) so the trailing timer keeps
    // resetting — without the ceiling it would never fire. Driven by an explicit trigger-then-tick
    // loop (deterministic; not racing wall-clock timers).
    const d = new Debouncer(() => calls++, 30, 50);
    for (let elapsed = 0; elapsed < 70; elapsed += 10) {
        d.trigger();
        t.mock.timers.tick(10);
    }
    // The ceiling, armed on the first trigger, fires ~50ms later despite the debounce timer being
    // reset every 10ms — proving a steady stream can't starve the call. Exactly one fire in 70ms.
    assert.equal(calls, 1, "the max-wait ceiling forced exactly one fire despite the continuous stream");
});

test("ChatDbWatcher filters to the chat.db family (and conservatively reacts to unknown names); stop() closes the watcher", (t) => {
    t.mock.timers.enable();
    let calls = 0;
    let listener!: (event: string, filename: string | null) => void;
    let closed = 0;
    const w = new ChatDbWatcher("/dir", () => calls++, {
        debounceMs: 10,
        reconcileMs: 10_000_000, // keep the reconcile timer well outside this window
        watch: (_dir, l) => {
            listener = l;
            return { close: () => void closed++ };
        }
    });
    w.start();

    // An unrelated file must be filtered out — no onChange.
    listener("change", "foo.txt");
    t.mock.timers.tick(20);
    assert.equal(calls, 0, "non-chat.db file must not trigger onChange");

    // Each chat.db-family event triggers exactly one onChange (spaced past the debounce window).
    for (const f of ["chat.db", "chat.db-wal", "chat.db-shm"]) {
        listener("change", f);
        t.mock.timers.tick(20);
    }
    assert.equal(calls, 3, "each chat.db-family event triggers one onChange");

    // fs.watch can deliver a null filename; the guard conservatively reacts (better to reconcile
    // than miss a commit) rather than crashing on `.startsWith`.
    listener("change", null);
    t.mock.timers.tick(20);
    assert.equal(calls, 4, "an unknown (null) filename conservatively triggers a reconcile");

    w.stop();
    assert.equal(closed, 1, "stop() closes the fs watcher");
});

test("ChatDbWatcher start is idempotent and stop leaves no leaked reconcile timer", (t) => {
    t.mock.timers.enable();
    const listeners: Array<(event: string, filename: string | null) => void> = [];
    let closes = 0;
    let calls = 0;
    const w = new ChatDbWatcher("/dir", () => calls++, {
        debounceMs: 10,
        reconcileMs: 100,
        watch: (_dir, listener) => {
            listeners.push(listener);
            return { close: () => void closes++ };
        }
    });

    w.start();
    w.start();
    w.stop();
    t.mock.timers.tick(500);

    assert.equal(listeners.length, 1, "a second start cannot replace and leak the first fs watcher");
    assert.equal(closes, 1);
    assert.equal(calls, 0, "stop clears the only reconcile interval");
});

test("ChatDbWatcher ignores a stale captured callback after stop and restart", (t) => {
    t.mock.timers.enable();
    const listeners: Array<(event: string, filename: string | null) => void> = [];
    let calls = 0;
    const w = new ChatDbWatcher("/dir", () => calls++, {
        debounceMs: 10,
        reconcileMs: 10_000_000,
        watch: (_dir, listener) => {
            listeners.push(listener);
            return { close: () => {} };
        }
    });

    try {
        w.start();
        const staleA = listeners[0]!;
        w.stop();
        w.start();
        const currentB = listeners[1]!;

        staleA("change", "chat.db-wal");
        t.mock.timers.tick(20);
        assert.equal(calls, 0, "a callback captured by generation A cannot schedule work in B");

        currentB("change", "chat.db-wal");
        t.mock.timers.tick(20);
        assert.equal(calls, 1, "the current generation callback still debounces exactly once");
    } finally {
        w.stop();
    }
});

test("ChatDbWatcher resets timers and ownership before propagating a close error", (t) => {
    t.mock.timers.enable();
    const closeError = new Error("close failure sentinel");
    const listeners: Array<(event: string, filename: string | null) => void> = [];
    let closes = 0;
    let calls = 0;
    const w = new ChatDbWatcher("/dir", () => calls++, {
        debounceMs: 10,
        reconcileMs: 100,
        watch: (_dir, listener) => {
            listeners.push(listener);
            const install = listeners.length;
            return {
                close: () => {
                    closes += 1;
                    if (install === 1) throw closeError;
                }
            };
        }
    });

    w.start();
    listeners[0]!("change", "chat.db");
    assert.throws(
        () => w.stop(),
        error => error === closeError
    );
    t.mock.timers.tick(500);
    assert.equal(calls, 0, "a close failure cannot retain debounce or reconcile work");

    w.start();
    listeners[1]!("change", "chat.db");
    t.mock.timers.tick(20);
    assert.equal(calls, 1, "the reset watcher can start a fresh generation after close failure");
    w.stop();
    assert.equal(listeners.length, 2);
    assert.equal(closes, 2);
});

test("ChatDbWatcher runs a periodic reconcile backstop that stop() clears", (t) => {
    t.mock.timers.enable();
    let calls = 0;
    const w = new ChatDbWatcher("/dir", () => calls++, {
        debounceMs: 10,
        reconcileMs: 100,
        watch: () => ({ close: () => {} })
    });
    w.start();
    t.mock.timers.tick(350); // reconcile fires at 100, 200, 300
    assert.equal(calls, 3, "reconcile fires onChange every reconcileMs");
    w.stop();
    t.mock.timers.tick(1000);
    assert.equal(calls, 3, "no reconcile fires after stop()");
});
