import { test } from "node:test";
import assert from "node:assert/strict";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";

const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

test("replays the first result for a duplicate key — work runs once", async () => {
    const cache = new IdempotencyCache<number>();
    let calls = 0;
    const work = async (): Promise<number> => {
        calls++;
        return 42;
    };
    assert.equal(await cache.run("k", work), 42);
    assert.equal(await cache.run("k", work), 42);
    assert.equal(calls, 1);
});

test("two concurrent in-flight duplicates share a single execution", async () => {
    const cache = new IdempotencyCache<string>();
    let calls = 0;
    let release!: (v: string) => void;
    const work = (): Promise<string> => {
        calls++;
        return new Promise<string>(res => {
            release = res;
        });
    };
    const p1 = cache.run("k", work);
    const p2 = cache.run("k", work); // finds the in-flight promise, does NOT call work again
    release("done");
    assert.equal(await p1, "done");
    assert.equal(await p2, "done");
    assert.equal(calls, 1);
});

test("different keys execute independently", async () => {
    const cache = new IdempotencyCache<number>();
    let calls = 0;
    const work = async (): Promise<number> => ++calls;
    await cache.run("a", work);
    await cache.run("b", work);
    assert.equal(calls, 2);
});

test("a failure is never cached — the next call retries", async () => {
    const cache = new IdempotencyCache<string>();
    let calls = 0;
    const work = async (): Promise<string> => {
        calls++;
        if (calls === 1) throw new Error("boom");
        return "ok";
    };
    await assert.rejects(cache.run("k", work), /boom/);
    assert.equal(await cache.run("k", work), "ok"); // retried, not a cached failure
    assert.equal(calls, 2);
});

test("a cached success expires after the TTL, then re-runs", async () => {
    const cache = new IdempotencyCache<number>({ ttlMs: 5 });
    let calls = 0;
    const work = async (): Promise<number> => ++calls;
    await cache.run("k", work); // cached
    await wait(25); // TTL elapses → key evicted
    await cache.run("k", work); // runs afresh
    assert.equal(calls, 2);
});

test("evict() drops a cached success immediately so the next call re-runs", async () => {
    // The RCS immediate-ack paths cache a synthetic success BEFORE the background relay runs;
    // when that relay fails they evict, so the client's same-key retry re-dispatches instead of
    // replaying the stale ack for the whole TTL.
    const cache = new IdempotencyCache<number>();
    let calls = 0;
    const work = async (): Promise<number> => ++calls;
    assert.equal(await cache.run("k", work), 1);
    assert.equal(await cache.run("k", work), 1); // cached
    cache.evict("k");
    assert.equal(await cache.run("k", work), 2); // re-ran after evict
    assert.equal(calls, 2);
});
