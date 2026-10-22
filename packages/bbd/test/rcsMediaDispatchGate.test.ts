import { test } from "node:test";
import assert from "node:assert/strict";
import {
    RcsMediaDispatchError,
    RcsMediaDispatchGate,
    type RcsMediaDispatchRefusal
} from "../src/rcs/rcsMediaDispatchGate";

const isBusy = (error: unknown): boolean =>
    error instanceof RcsMediaDispatchError && error.type === "rcs_dispatch_busy" && error.status === 503;

/** A busy refusal for this reason; the reason is for bbd's log, the client sees only "busy". */
const refusedFor =
    (refusal: RcsMediaDispatchRefusal) =>
    (error: unknown): boolean =>
        isBusy(error) && (error as RcsMediaDispatchError).refusal === refusal;

/** Resolves with "pending" when the promise has not settled after the current turn. */
async function settledState(promise: Promise<unknown>): Promise<"resolved" | "rejected" | "pending"> {
    let state: "resolved" | "rejected" | "pending" = "pending";
    promise.then(
        () => {
            state = "resolved";
        },
        () => {
            state = "rejected";
        }
    );
    await new Promise(resolve => setImmediate(resolve));
    return state;
}

test("without a waiting line the gate refuses a busy upload at once, as before", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
    const first = await gate.reserve(4);
    await assert.rejects(gate.reserve(4), refusedFor("line_full"));
    assert.equal(gate.waiting, 0);
    first.release();
    assert.equal(gate.active, 0);
});

test("waiting uploads get the slot in arrival order as it frees", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64, maxWaiters: 2, maxWaitMs: 60_000 });
    const first = await gate.reserve(4);
    const second = gate.reserve(4);
    const third = gate.reserve(4);
    assert.equal(gate.waiting, 2);
    assert.equal(await settledState(second), "pending");

    first.release();
    const secondReservation = await second;
    assert.equal(await settledState(third), "pending", "the third still waits behind the second");
    assert.equal(gate.active, 1);
    assert.equal(gate.waiting, 1);

    const releaseSecond = secondReservation.take();
    releaseSecond();
    const thirdReservation = await third;
    assert.equal(gate.waiting, 0);
    thirdReservation.release();
    assert.equal(gate.active, 0);
    assert.equal(gate.reservedEncodedBytes, 0);
});

test("a full line refuses the next upload at once as busy", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64, maxWaiters: 1, maxWaitMs: 60_000 });
    const first = await gate.reserve(4);
    const second = gate.reserve(4);
    await assert.rejects(gate.reserve(4), refusedFor("line_full"));
    first.release();
    (await second).release();
    assert.equal(gate.active, 0);
});

test(
    "an upload that waits longer than the limit is refused as busy and leaves the line",
    { timeout: 2_000 },
    async () => {
        const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64, maxWaiters: 2, maxWaitMs: 20 });
        const first = await gate.reserve(4);
        const late = gate.reserve(4);
        assert.equal(gate.waiting, 1, "it waits before the limit refuses it");
        await assert.rejects(late, refusedFor("wait_limit"));
        assert.equal(gate.waiting, 0);
        assert.equal(gate.active, 1, "only the first upload is charged");
        first.release();
        assert.equal(gate.active, 0);
    }
);

test("an upload whose caller gives up leaves the line without being charged", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64, maxWaiters: 2, maxWaitMs: 60_000 });
    const first = await gate.reserve(4);
    const controller = new AbortController();
    const waiting = gate.reserve(4, controller.signal);
    const reason = new Error("client hung up");
    controller.abort(reason);
    await assert.rejects(waiting, error => error === reason);
    assert.equal(gate.waiting, 0);
    first.release();
    assert.equal(gate.active, 0);

    const already = new AbortController();
    already.abort(reason);
    await assert.rejects(gate.reserve(4, already.signal), error => error === reason);
    assert.equal(gate.active, 0, "an already-abandoned upload is never charged");
});

test("closing the gate turns away everyone waiting and every later upload", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64, maxWaiters: 2, maxWaitMs: 60_000 });
    const first = await gate.reserve(4);
    const waiting = gate.reserve(4);
    gate.close();
    assert.equal(await settledState(waiting), "rejected", "a waiting upload is refused at once, not at its limit");
    await assert.rejects(waiting, refusedFor("closed"));
    await assert.rejects(gate.reserve(4), refusedFor("closed"));
    assert.throws(() => gate.acquire(4), refusedFor("closed"));
    assert.equal(gate.waiting, 0);
    first.release();
    assert.equal(gate.active, 0, "capacity taken before closing still drains normally");
    await assert.rejects(gate.reserve(4), refusedFor("closed"));
    assert.throws(() => gate.acquire(4), refusedFor("closed"));
    assert.equal(gate.active, 0, "a closed gate refuses even with free capacity");
});

test(
    "closing the gate lets nobody in, even a waiter that would fit once the first leaves",
    { timeout: 2_000 },
    async () => {
        const gate = new RcsMediaDispatchGate({
            maxConcurrent: 2,
            maxEncodedBytes: 10,
            maxWaiters: 2,
            maxWaitMs: 60_000
        });
        const first = await gate.reserve(6);
        const large = gate.reserve(6);
        const small = gate.reserve(2);
        gate.close();
        await assert.rejects(large, refusedFor("closed"));
        await assert.rejects(small, refusedFor("closed"));
        assert.equal(gate.active, 1, "only the first upload is charged");
        first.release();
        assert.equal(gate.active, 0);
    }
);

test("nobody jumps the line, even when a smaller upload would fit", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 2, maxEncodedBytes: 10, maxWaiters: 2, maxWaitMs: 60_000 });
    const first = await gate.reserve(6);
    const large = gate.reserve(6);
    assert.throws(() => gate.acquire(2), refusedFor("busy"), "an immediate send cannot pass a waiting upload");
    const small = gate.reserve(2);
    assert.equal(await settledState(small), "pending", "a later upload queues behind the first waiter");

    first.release();
    const largeReservation = await large;
    const smallReservation = await small;
    assert.equal(gate.active, 2);
    largeReservation.release();
    smallReservation.release();
    assert.equal(gate.reservedEncodedBytes, 0);
});

test("when the first waiter leaves, the next one gets in if it fits", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 2, maxEncodedBytes: 10, maxWaiters: 2, maxWaitMs: 60_000 });
    const first = await gate.reserve(6);
    const controller = new AbortController();
    const large = gate.reserve(6, controller.signal);
    const small = gate.reserve(2);
    controller.abort(new Error("gone"));
    await assert.rejects(large);
    const smallReservation = await small;
    assert.equal(gate.active, 2);
    smallReservation.release();
    first.release();
    assert.equal(gate.active, 0);
});

test("a reservation is handed over once; giving it back after that does nothing", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 64 });
    const reservation = await gate.reserve(4);
    const release = reservation.take();
    reservation.release();
    assert.equal(gate.active, 1, "the sender now owns the capacity");
    assert.throws(() => reservation.take(), /no longer held/);
    release();
    release();
    assert.equal(gate.active, 0);

    const returned = await gate.reserve(4);
    returned.release();
    returned.release();
    assert.equal(gate.active, 0);
    assert.throws(() => returned.take(), /no longer held/);
});

test("an upload over the byte budget is refused at once and never waits", { timeout: 2_000 }, async () => {
    const gate = new RcsMediaDispatchGate({ maxConcurrent: 1, maxEncodedBytes: 8, maxWaiters: 2, maxWaitMs: 60_000 });
    await assert.rejects(
        gate.reserve(9),
        error => error instanceof RcsMediaDispatchError && error.type === "rcs_dispatch_too_large"
    );
    assert.equal(gate.waiting, 0);
});

test("the gate rejects nonsensical waiting limits", { timeout: 2_000 }, () => {
    assert.throws(() => new RcsMediaDispatchGate({ maxWaiters: -1 }), RangeError);
    assert.throws(() => new RcsMediaDispatchGate({ maxWaitMs: 0 }), RangeError);
    // Node fires a longer timer almost at once, which would refuse every waiter.
    assert.throws(() => new RcsMediaDispatchGate({ maxWaitMs: 2_147_483_648 }), RangeError);
    assert.doesNotThrow(() => new RcsMediaDispatchGate({ maxWaitMs: 2_147_483_647 }));
});
