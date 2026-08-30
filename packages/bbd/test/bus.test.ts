import { test } from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../src/core/bus";

interface Events {
    ping: number;
    hello: string;
}

const PRIVATE_ERROR_TEXT =
    "the violet otter left at midnight password=stderr-secret /Users/alice/Library/private-message.txt";

const flushPromiseHandlers = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

test("on/emit delivers payloads to listeners", () => {
    const bus = new EventBus<Events>();
    const seen: number[] = [];
    bus.on("ping", (n) => seen.push(n));
    bus.emit("ping", 1);
    bus.emit("ping", 2);
    assert.deepEqual(seen, [1, 2]);
});

test("unsubscribe stops delivery", () => {
    const bus = new EventBus<Events>();
    let count = 0;
    const off = bus.on("ping", () => count++);
    bus.emit("ping", 1);
    off();
    bus.emit("ping", 1);
    assert.equal(count, 1);
    assert.equal(bus.listenerCount("ping"), 0);
});

test("once fires exactly one time", () => {
    const bus = new EventBus<Events>();
    let count = 0;
    bus.once("hello", () => count++);
    bus.emit("hello", "a");
    bus.emit("hello", "b");
    assert.equal(count, 1);
});

test("a throwing listener is isolated and routed to onError", () => {
    const errors: unknown[] = [];
    const bus = new EventBus<Events>((_event, e) => errors.push(e));
    let reachedSecond = false;
    bus.on("ping", () => {
        throw new Error("bad listener");
    });
    bus.on("ping", () => {
        reachedSecond = true;
    });
    bus.emit("ping", 1);
    assert.equal(reachedSecond, true, "second listener still ran");
    assert.equal(errors.length, 1);
});

test("a rejected async listener is reported once without blocking other listeners", async () => {
    const rejection = new Error("async listener failed");
    const errors: Array<{ event: keyof Events; error: unknown }> = [];
    const calls: string[] = [];
    const bus = new EventBus<Events>((event, error) => errors.push({ event, error }));

    bus.on("ping", async () => {
        calls.push("first started");
        await Promise.resolve();
        throw rejection;
    });
    bus.on("ping", async () => {
        calls.push("second started");
        await Promise.resolve();
        calls.push("second finished");
    });

    bus.emit("ping", 1);
    assert.deepEqual(calls, ["first started", "second started"]);

    await flushPromiseHandlers();
    assert.deepEqual(calls, ["first started", "second started", "second finished"]);
    assert.deepEqual(errors, [{ event: "ping", error: rejection }]);
});

test("observed async listener rejections do not become unhandledRejection events", async () => {
    const reported: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
        const bus = new EventBus<Events>((_event, error) => reported.push(error));
        const rejection = new Error("observed rejection");
        bus.on("ping", () => Promise.reject(rejection));

        bus.emit("ping", 1);
        await flushPromiseHandlers();

        assert.deepEqual(reported, [rejection]);
        assert.deepEqual(unhandled, []);
    } finally {
        process.off("unhandledRejection", onUnhandled);
    }
});

test("a rejected async onError hook is logged without becoming unhandled", async () => {
    const unhandled: unknown[] = [];
    const logged: unknown[][] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const originalError = console.error;
    process.on("unhandledRejection", onUnhandled);
    console.error = (...args: unknown[]) => logged.push(args);

    try {
        const bus = new EventBus<Events>(async () => {
            throw Object.assign(new Error(PRIVATE_ERROR_TEXT), { code: "EIO" });
        });
        bus.on("ping", async () => {
            throw new Error("listener failed");
        });

        bus.emit("ping", 1);
        await flushPromiseHandlers();

        assert.equal(logged.length, 1, "the rejected error hook was logged exactly once");
        assert.equal(logged[0]?.length, 1, "stderr receives one safe string instead of the Error object");
        const stderr = String(logged[0]?.[0]);
        assert.match(stderr, /EventBus onError hook failed/);
        assert.match(stderr, /code=EIO/);
        assert.doesNotMatch(stderr, /violet otter|stderr-secret|alice|private-message/);
        assert.deepEqual(unhandled, []);
    } finally {
        console.error = originalError;
        process.off("unhandledRejection", onUnhandled);
    }
});

test("drain waits for pending listeners and reports a clean settlement", async () => {
    const gate = deferred();
    const bus = new EventBus<Events>();
    bus.on("ping", async () => gate.promise);
    bus.emit("ping", 1);

    let finished = false;
    const draining = bus.drain({ timeoutMs: 1_000 }).then((result) => {
        finished = true;
        return result;
    });
    await Promise.resolve();
    assert.equal(finished, false, "drain remains pending with its listener");

    gate.resolve();
    assert.deepEqual(await draining, { status: "drained", pending: 0 });
});

test("drain observes a rejected listener through onError exactly once", async () => {
    const gate = deferred();
    const rejection = new Error("listener rejected while draining");
    const errors: unknown[] = [];
    const bus = new EventBus<Events>((_event, error) => errors.push(error));
    bus.on("ping", async () => {
        await gate.promise;
        throw rejection;
    });
    bus.emit("ping", 1);

    const draining = bus.drain({ timeoutMs: 1_000 });
    gate.resolve();

    assert.deepEqual(await draining, { status: "drained", pending: 0 });
    assert.deepEqual(errors, [rejection]);
});

test("drain includes new listener work emitted while earlier work settles", async () => {
    const firstGate = deferred();
    const secondGate = deferred();
    const calls: number[] = [];
    const bus = new EventBus<Events>();
    bus.on("ping", async (value) => {
        calls.push(value);
        if (value === 1) {
            await firstGate.promise;
            bus.emit("ping", 2);
            return;
        }
        await secondGate.promise;
    });
    bus.emit("ping", 1);

    let finished = false;
    const draining = bus.drain({ timeoutMs: 1_000 }).then((result) => {
        finished = true;
        return result;
    });
    firstGate.resolve();
    await flushPromiseHandlers();

    assert.deepEqual(calls, [1, 2]);
    assert.equal(finished, false, "work spawned by the first listener is included in the drain");
    secondGate.resolve();
    assert.deepEqual(await draining, { status: "drained", pending: 0 });
});

test("drain returns a bounded timeout and can later finish remaining work", async () => {
    const gate = deferred();
    const bus = new EventBus<Events>();
    bus.on("ping", async () => gate.promise);
    bus.emit("ping", 1);

    assert.deepEqual(await bus.drain({ timeoutMs: 20 }), { status: "timed-out", pending: 1 });

    gate.resolve();
    assert.deepEqual(await bus.drain({ timeoutMs: 1_000 }), { status: "drained", pending: 0 });
});

test("drain cancellation stops only the wait and cleans up its deadline handle", async () => {
    const gate = deferred();
    const controller = new AbortController();
    const bus = new EventBus<Events>();
    bus.on("ping", async () => gate.promise);
    bus.emit("ping", 1);

    const draining = bus.drain({ timeoutMs: 5_000, signal: controller.signal });
    controller.abort();
    assert.deepEqual(await draining, { status: "cancelled", pending: 1 });

    // Cancellation does not pretend it can stop arbitrary JavaScript promises.
    gate.resolve();
    assert.deepEqual(await bus.drain({ timeoutMs: 1_000 }), { status: "drained", pending: 0 });
});

test("once observes an async rejection and still unsubscribes before the next emit", async () => {
    const errors: unknown[] = [];
    const bus = new EventBus<Events>((_event, error) => errors.push(error));
    const rejection = new Error("one-time listener failed");
    let calls = 0;
    bus.once("ping", async () => {
        calls++;
        throw rejection;
    });

    bus.emit("ping", 1);
    bus.emit("ping", 2);
    await flushPromiseHandlers();

    assert.equal(calls, 1);
    assert.equal(bus.listenerCount("ping"), 0);
    assert.deepEqual(errors, [rejection]);
});

test("default onError swallows listener errors without escaping emit", () => {
    // No onError passed → the default handler console.errors instead of rethrowing.
    const bus = new EventBus<Events>();
    const originalError = console.error;
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => logged.push(args);
    let reachedSecond = false;
    try {
        bus.on("ping", () => {
            throw Object.assign(new Error(PRIVATE_ERROR_TEXT), { code: "EPIPE" });
        });
        bus.on("ping", () => {
            reachedSecond = true;
        });
        assert.doesNotThrow(() => bus.emit("ping", 1));
    } finally {
        console.error = originalError;
    }
    assert.equal(reachedSecond, true, "second listener still ran after first threw");
    assert.equal(logged.length, 1, "default onError logged exactly one error");
    const stderrArgs = logged[0] as unknown[];
    assert.equal(stderrArgs.length, 1, "stderr receives one safe string instead of the Error object");
    const stderr = String(stderrArgs[0]);
    assert.match(stderr, /EventBus listener failed/);
    assert.match(stderr, /code=EPIPE/);
    assert.doesNotMatch(stderr, /violet otter|stderr-secret|alice|private-message/);
});

test("clear() drops all listeners across every event", () => {
    const bus = new EventBus<Events>();
    let pings = 0;
    let hellos = 0;
    bus.on("ping", () => pings++);
    bus.on("hello", () => hellos++);
    assert.equal(bus.listenerCount("ping"), 1);
    assert.equal(bus.listenerCount("hello"), 1);
    bus.clear();
    assert.equal(bus.listenerCount("ping"), 0);
    assert.equal(bus.listenerCount("hello"), 0);
    bus.emit("ping", 1);
    bus.emit("hello", "a");
    assert.equal(pings, 0, "no ping listener fired after clear");
    assert.equal(hellos, 0, "no hello listener fired after clear");
});

test("emit snapshots listeners so mutation during dispatch is safe", () => {
    const bus = new EventBus<Events>();
    let runs = 0;
    bus.on("ping", () => {
        runs++;
        bus.on("ping", () => runs++); // added mid-dispatch; must not run this round
    });
    bus.emit("ping", 1);
    assert.equal(runs, 1);
});
