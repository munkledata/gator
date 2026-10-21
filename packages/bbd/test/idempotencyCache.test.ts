import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
    IdempotencyCache,
    IdempotencyCacheError,
    IdempotencyOutcomeUnknownError,
    type IdempotencyLease,
    type IdempotencyPersistence,
    type IdempotencyReserveResult,
    type StoredIdempotencyEntry
} from "../src/messaging/IdempotencyCache";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";

const wait = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function tempDb(): { dir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-idempotency-"));
    return { dir, dbPath: path.join(dir, "send-idempotency.db") };
}

class FaultPersistence<T> implements IdempotencyPersistence<T> {
    readonly entries = new Map<string, StoredIdempotencyEntry<T>>();
    failLoad = false;
    failLookup = false;
    failReserve = false;
    failProvisional = false;
    failSuccess = false;
    failSuccessAfterCommit = false;
    failFailure = false;
    failRemove = false;
    afterSuccessCommit?: (key: string) => void;
    lookupView?: (entry: StoredIdempotencyEntry<T> | undefined) => StoredIdempotencyEntry<T> | undefined;
    closeCalls = 0;
    lookupCalls = 0;
    readonly lookupNowMs: number[] = [];
    successCalls = 0;
    readonly successExpiresAt: number[] = [];
    failureCalls = 0;

    load(): StoredIdempotencyEntry<T>[] {
        if (this.failLoad) throw new Error("load failed");
        return [...this.entries.values()];
    }

    lookup(key: string, nowMs: number): StoredIdempotencyEntry<T> | undefined {
        this.lookupCalls += 1;
        this.lookupNowMs.push(nowMs);
        if (this.failLookup) throw new Error("lookup failed");
        const entry = this.entries.get(key);
        return this.lookupView ? this.lookupView(entry) : entry;
    }

    reserve(
        key: string,
        fingerprint: string,
        token: string,
        _nowMs: number,
        maxEntries: number
    ): IdempotencyReserveResult<T> {
        if (this.failReserve) throw new Error("reserve failed");
        const existing = this.entries.get(key);
        if (existing) return { kind: "existing", entry: existing };
        if (this.entries.size >= maxEntries) return { kind: "capacity" };
        this.entries.set(key, { key, fingerprint, token, state: "reserved", expiresAt: null });
        return { kind: "reserved" };
    }

    #owned(key: string, token: string): StoredIdempotencyEntry<T> {
        const current = this.entries.get(key);
        if (!current || current.token !== token) throw new Error("durable reservation is missing");
        return current;
    }

    settleProvisional(key: string, token: string, value: T): void {
        if (this.failProvisional) throw new Error("provisional settlement failed");
        const current = this.#owned(key, token);
        this.entries.set(key, { ...current, state: "provisional", value, expiresAt: null });
    }

    settleSuccess(key: string, token: string, value: T, expiresAt: number): void {
        this.successCalls += 1;
        this.successExpiresAt.push(expiresAt);
        if (this.failSuccess) throw new Error("success settlement failed");
        const current = this.#owned(key, token);
        this.entries.set(key, { ...current, state: "success", value, expiresAt });
        this.afterSuccessCommit?.(key);
        if (this.failSuccessAfterCommit) throw new Error("success settlement response lost");
    }

    settleFailure(
        key: string,
        fingerprint: string,
        token: string,
        expectedState: StoredIdempotencyEntry<T>["state"],
        expectedSuccessExpiresAt?: number
    ): void {
        this.failureCalls += 1;
        if (this.failFailure) throw new Error("failure settlement failed");
        const current = this.entries.get(key);
        if (!current) {
            this.entries.set(key, { key, fingerprint, token, state: "failure", expiresAt: null });
            return;
        }
        if (current.token !== token || current.fingerprint !== fingerprint) {
            throw new Error("different durable reservation");
        }
        if (
            current.state !== expectedState &&
            !(current.state === "success" && current.expiresAt === expectedSuccessExpiresAt)
        ) {
            throw new Error("durable reservation changed state");
        }
        this.entries.set(key, { ...current, state: "failure", value: undefined, expiresAt: null });
    }

    remove(key: string, token: string, expectedState: StoredIdempotencyEntry<T>["state"]): void {
        if (this.failRemove) throw new Error("remove failed");
        const current = this.#owned(key, token);
        if (current.state !== expectedState) throw new Error("durable reservation changed state");
        this.entries.delete(key);
    }

    close(): void {
        this.closeCalls += 1;
    }
}

test("construction failure closes its hidden persistence owner", () => {
    const persistence = new FaultPersistence<unknown>();
    persistence.failLoad = true;
    assert.throws(() => new IdempotencyCache({ persistence }), /load failed/);
    assert.equal(persistence.closeCalls, 1);
});

test("cache and SQLite persistence close idempotently", () => {
    const persistence = new FaultPersistence<unknown>();
    const cache = new IdempotencyCache({ persistence });
    cache.close();
    cache.close();
    assert.equal(persistence.closeCalls, 1);

    const { dir, dbPath } = tempDb();
    try {
        const store = new SqliteIdempotencyStore(dbPath);
        store.close();
        store.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("isPersistenceAvailable is false only while the durable store is not open", () => {
    assert.equal(new IdempotencyCache().isPersistenceAvailable(), true, "a memory-only cache has nothing to open");
    assert.equal(
        new IdempotencyCache({ persistence: new FaultPersistence<unknown>() }).isPersistenceAvailable(),
        true,
        "a store without isOpen counts as available"
    );

    const { dir, dbPath } = tempDb();
    try {
        const cache = new IdempotencyCache({ persistence: new SqliteIdempotencyStore(dbPath) });
        assert.equal(cache.isPersistenceAvailable(), true);
        cache.close();
        assert.equal(cache.isPersistenceAvailable(), false, "a closed store refuses every reservation");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("replays the first result for a duplicate key — work runs once", async () => {
    const cache = new IdempotencyCache<number>();
    let calls = 0;
    const work = async (): Promise<number> => {
        calls++;
        return 42;
    };
    assert.equal(await cache.run("k", "request-k", work), 42);
    assert.equal(await cache.run("k", "request-k", work), 42);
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
    const p1 = cache.run("k", "request-k", work);
    const p2 = cache.run("k", "request-k", work); // finds the in-flight promise, does NOT call work again
    release("done");
    assert.equal(await p1, "done");
    assert.equal(await p2, "done");
    assert.equal(calls, 1);
});

test("different keys execute independently", async () => {
    const cache = new IdempotencyCache<number>();
    let calls = 0;
    const work = async (): Promise<number> => ++calls;
    await cache.run("a", "request-a", work);
    await cache.run("b", "request-b", work);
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
    await assert.rejects(cache.run("k", "request-k", work), /boom/);
    assert.equal(await cache.run("k", "request-k", work), "ok"); // retried, not a cached failure
    assert.equal(calls, 2);
});

test("an owner retains an ambiguous rejection without automatic expiry", async () => {
    const cache = new IdempotencyCache<string>({ ttlMs: 15 });
    const ambiguous = new Error("send outcome unknown");
    let calls = 0;
    const work = async (lease: IdempotencyLease): Promise<string> => {
        calls++;
        lease.retainRejection();
        throw ambiguous;
    };

    await assert.rejects(cache.run("k", "request-k", work), IdempotencyOutcomeUnknownError);
    await assert.rejects(cache.run("k", "request-k", work), IdempotencyOutcomeUnknownError);
    assert.equal(calls, 1, "the same-key retry replays the first ambiguous failure");
    assert.equal(cache.size, 1);

    await wait(30);
    await assert.rejects(cache.run("k", "request-k", work), IdempotencyOutcomeUnknownError);
    assert.equal(calls, 1, "an unknown outcome never becomes automatically reusable");
});

test("a cached success expires after the TTL, then re-runs", async () => {
    const cache = new IdempotencyCache<number>({ ttlMs: 5 });
    let calls = 0;
    const work = async (): Promise<number> => ++calls;
    await cache.run("k", "request-k", work); // cached
    await wait(25); // TTL elapses → key evicted
    await cache.run("k", "request-k", work); // runs afresh
    assert.equal(calls, 2);
});

test("a generation lease drops its cached success immediately so the next call re-runs", async () => {
    // The RCS immediate-ack paths cache a synthetic success BEFORE the background relay runs;
    // when that relay fails they evict, so the client's same-key retry re-dispatches instead of
    // replaying the stale ack for the whole TTL.
    const cache = new IdempotencyCache<number>();
    let calls = 0;
    let lease!: IdempotencyLease;
    const work = async (currentLease: IdempotencyLease): Promise<number> => {
        lease = currentLease;
        return ++calls;
    };
    assert.equal(await cache.run("k", "request-k", work), 1);
    assert.equal(await cache.run("k", "request-k", work), 1); // cached
    lease.evict();
    assert.equal(await cache.run("k", "request-k", work), 2); // re-ran after scoped eviction
    assert.equal(calls, 2);
});

test("cache capacity fails closed instead of evicting a replayable success", async () => {
    const cache = new IdempotencyCache<number>({ maxEntries: 2, ttlMs: 20 });
    let calls = 0;
    await cache.run("a", "request-a", async () => ++calls);
    await cache.run("b", "request-b", async () => ++calls);
    assert.equal(cache.size, 2);

    await assert.rejects(
        cache.run("c", "request-c", async () => ++calls),
        IdempotencyCacheError
    );
    assert.equal(calls, 2, "work is not dispatched when cache admission fails");
    assert.equal(await cache.run("a", "request-a", async () => ++calls), 1, "an older retry is still deduplicated");

    await wait(35);
    assert.equal(cache.size, 0);
    assert.equal(await cache.run("c", "request-c", async () => ++calls), 3, "capacity recovers after expiry");
});

test("oversized keys are rejected before work and early eviction releases capacity", async () => {
    const cache = new IdempotencyCache<number>({ maxEntries: 1, maxKeyBytes: 4 });
    let calls = 0;
    await assert.rejects(cache.run("12345", "oversized", async () => ++calls), /exceeds the 4-byte limit/);
    assert.equal(calls, 0);
    assert.equal(cache.size, 0);

    let lease!: IdempotencyLease;
    await cache.run("used", "request-used", async currentLease => {
        lease = currentLease;
        return ++calls;
    });
    assert.equal(cache.size, 1);
    lease.evict();
    assert.equal(cache.size, 0);
    assert.equal(await cache.run("next", "request-next", async () => ++calls), 2);
});

test("cache options reject non-positive or unsafe bounds", () => {
    assert.throws(() => new IdempotencyCache({ ttlMs: 0 }), /ttlMs/);
    assert.throws(() => new IdempotencyCache({ maxEntries: 0 }), /maxEntries/);
    assert.throws(() => new IdempotencyCache({ maxKeyBytes: Number.MAX_SAFE_INTEGER + 1 }), /maxKeyBytes/);
});

test("a stale generation lease cannot evict a newer same-key result", async () => {
    const cache = new IdempotencyCache<number>({ ttlMs: 10 });
    let oldLease!: IdempotencyLease;
    assert.equal(
        await cache.run("same", "request-same", async lease => {
            oldLease = lease;
            return 1;
        }),
        1
    );
    await wait(25);

    let newLease!: IdempotencyLease;
    let calls = 0;
    assert.equal(
        await cache.run("same", "request-same", async lease => {
            newLease = lease;
            calls += 1;
            return 2;
        }),
        2
    );
    oldLease.evict();
    assert.equal(cache.size, 1, "the old token cannot remove the replacement generation");
    assert.equal(await cache.run("same", "request-same", async () => 3), 2);
    assert.equal(calls, 1, "the newer result remains replayable after the stale eviction");

    newLease.evict();
    assert.equal(cache.size, 0, "the current generation can still evict itself");
});

test("an authoritative failure releases only its exact attempt and a retry gets a new identity", async () => {
    const cache = new IdempotencyCache<number>();
    const attempts: string[] = [];
    let calls = 0;
    const work = async (lease: IdempotencyLease): Promise<number> => {
        attempts.push(lease.attemptGuid);
        return ++calls;
    };

    assert.equal(await cache.run("same", "request-same", work), 1);
    assert.equal(await cache.run("same", "request-same", work), 1);
    assert.equal(attempts.length, 1, "a duplicate request reuses the admitted physical attempt");

    cache.releaseFailedAttempt("same", attempts[0]!);
    assert.equal(await cache.run("same", "request-same", work), 2);
    assert.equal(attempts.length, 2);
    assert.notEqual(attempts[1], attempts[0], "a genuine retry owns a fresh attempt id");

    cache.releaseFailedAttempt("same", attempts[0]!);
    assert.equal(await cache.run("same", "request-same", work), 2);
    assert.equal(calls, 2, "a delayed old failure cannot evict the newer attempt");
});

test("exact failed-attempt release survives a durable cache reopen", async () => {
    const { dir, dbPath } = tempDb();
    let firstAttempt = "";
    try {
        const first = new IdempotencyCache<number>({
            ttlMs: 60_000,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        assert.equal(
            await first.run("durable", "request-durable", async lease => {
                firstAttempt = lease.attemptGuid;
                return 1;
            }),
            1
        );
        first.close();

        const reopened = new IdempotencyCache<number>({
            ttlMs: 60_000,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        try {
            reopened.releaseFailedAttempt(
                "durable",
                "22222222-2222-4222-8222-222222222222"
            );
            assert.equal(
                await reopened.run("durable", "request-durable", async () => 99),
                1,
                "a different attempt id cannot release the restored reservation"
            );

            reopened.releaseFailedAttempt("durable", firstAttempt);
            let retryAttempt = "";
            assert.equal(
                await reopened.run("durable", "request-durable", async lease => {
                    retryAttempt = lease.attemptGuid;
                    return 2;
                }),
                2
            );
            assert.notEqual(retryAttempt, firstAttempt);
        } finally {
            reopened.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("an in-flight exact release wins over a later ambiguous rejection and survives reopen", async () => {
    const { dir, dbPath } = tempDb();
    let firstAttempt = "";
    let rejectFirst!: () => void;
    let first: IdempotencyCache<string> | undefined;
    let reopened: IdempotencyCache<string> | undefined;
    try {
        first = new IdempotencyCache<string>({
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        const firstResult = first.run("race", "request-race", lease => {
            firstAttempt = lease.attemptGuid;
            return new Promise<string>((_resolve, reject) => {
                rejectFirst = () => {
                    lease.retainRejection();
                    reject(new Error("late ambiguous owner rejection"));
                };
            });
        });

        first.releaseFailedAttempt("race", firstAttempt);
        let retryAttempt = "";
        const retryResult = first.run("race", "request-race", async lease => {
            retryAttempt = lease.attemptGuid;
            return "retry admitted";
        });
        assert.notEqual(retryAttempt, firstAttempt, "an immediate retry owns a fresh physical attempt");

        rejectFirst();
        await assert.rejects(
            firstResult,
            error =>
                error instanceof Error &&
                !(error instanceof IdempotencyOutcomeUnknownError) &&
                error.message === "late ambiguous owner rejection"
        );
        assert.equal(await retryResult, "retry admitted");
        first.close();
        first = undefined;

        reopened = new IdempotencyCache<string>({
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        let reopenedCalls = 0;
        assert.equal(
            await reopened.run("race", "request-race", async () => {
                reopenedCalls += 1;
                return "unexpected redispatch";
            }),
            "retry admitted"
        );
        assert.equal(reopenedCalls, 0, "the successful retry is replayed after reopen");
    } finally {
        first?.close();
        reopened?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a successful send result survives a cache close and daemon-style reopen", async () => {
    const { dir, dbPath } = tempDb();
    let calls = 0;
    try {
        const first = new IdempotencyCache<{ guid: string }>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<{ guid: string }>(dbPath)
        });
        assert.deepEqual(await first.run("persisted-success", "send-success", async () => ({ guid: `guid-${++calls}` })), {
            guid: "guid-1"
        });
        first.close();

        const reopened = new IdempotencyCache<{ guid: string }>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<{ guid: string }>(dbPath)
        });
        assert.deepEqual(await reopened.run("persisted-success", "send-success", async () => ({ guid: `guid-${++calls}` })), {
            guid: "guid-1"
        });
        assert.equal(calls, 1, "restart replay does not execute user work again");
        assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
        reopened.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a retained ambiguous rejection survives restart as a non-retryable tombstone", async () => {
    const { dir, dbPath } = tempDb();
    let calls = 0;
    try {
        const first = new IdempotencyCache<string>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        await assert.rejects(
            first.run("persisted-failure", "send-failure", async lease => {
                calls++;
                lease.retainRejection();
                throw new Error("ack lost");
            }),
            error =>
                error instanceof IdempotencyOutcomeUnknownError &&
                error.cause instanceof Error &&
                error.cause.message === "ack lost"
        );
        first.close();

        const reopened = new IdempotencyCache<string>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        await assert.rejects(
            reopened.run("persisted-failure", "send-failure", async () => {
                calls++;
                return "unsafe";
            }),
            error => error instanceof IdempotencyOutcomeUnknownError && error.retryable === false
        );
        assert.equal(calls, 1);
        reopened.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("an in-flight reservation fails closed across a crash or second daemon", async () => {
    const { dir, dbPath } = tempDb();
    let calls = 0;
    let now = 1_000;
    try {
        const first = new IdempotencyCache<string>({
            ttlMs: 1_000,
            now: () => now,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        void first.run("crash-window", "send-crash-window", async () => {
            calls++;
            return new Promise<string>(() => {});
        });
        assert.equal(calls, 1);
        now = Number.MAX_SAFE_INTEGER - 10_000;

        // Constructed after the reservation to model either another daemon or the restarted one.
        const reopened = new IdempotencyCache<string>({
            ttlMs: 1_000,
            now: () => now,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        await assert.rejects(
            reopened.run("crash-window", "send-crash-window", async () => {
                calls++;
                return "unsafe";
            }),
            IdempotencyOutcomeUnknownError
        );
        assert.equal(calls, 1, "the crash-ambiguous reservation prevents a second dispatch");
        reopened.close();
        first.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("expired durable entries are pruned and become reusable after restart", async () => {
    const { dir, dbPath } = tempDb();
    let now = 1_000;
    let calls = 0;
    try {
        const first = new IdempotencyCache<number>({
            ttlMs: 10,
            now: () => now,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        assert.equal(await first.run("expires", "send-expires", async () => ++calls), 1);
        first.close();

        now = 1_011;
        const reopened = new IdempotencyCache<number>({
            ttlMs: 10,
            now: () => now,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        assert.equal(await reopened.run("expires", "send-expires", async () => ++calls), 2);
        reopened.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("same key with a different request fingerprint is a typed 409 and never runs work", async () => {
    const cache = new IdempotencyCache<number>();
    let calls = 0;
    assert.equal(await cache.run("shared", "text:one", async () => ++calls), 1);
    await assert.rejects(
        cache.run("shared", "attachment:two", async () => ++calls),
        error =>
            error instanceof IdempotencyCacheError &&
            error.type === "idempotency_key_reused" &&
            error.status === 409
    );
    assert.equal(calls, 1);
});

test("request fingerprint conflicts survive a durable reopen", async () => {
    const { dir, dbPath } = tempDb();
    let calls = 0;
    try {
        const first = new IdempotencyCache<number>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        assert.equal(await first.run("shared", "text:one", async () => ++calls), 1);
        first.close();

        const reopened = new IdempotencyCache<number>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        await assert.rejects(
            reopened.run("shared", "text:two", async () => ++calls),
            error => error instanceof IdempotencyCacheError && error.status === 409
        );
        assert.equal(calls, 1);
        reopened.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persistence load and open failures abort cache/store construction", () => {
    const failedLoad = new FaultPersistence<number>();
    failedLoad.failLoad = true;
    assert.throws(() => new IdempotencyCache({ persistence: failedLoad }), /load failed/);

    const { dir, dbPath } = tempDb();
    try {
        fs.writeFileSync(dbPath, "not a sqlite database", { mode: 0o600 });
        assert.throws(() => new SqliteIdempotencyStore(dbPath), /not a database|encrypted/i);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a post-work success settlement failure is non-retryable and retains a durable guard", async () => {
    const persistence = new FaultPersistence<number>();
    persistence.failSuccess = true;
    const cache = new IdempotencyCache<number>({ persistence });
    let calls = 0;

    await assert.rejects(
        cache.run("settle-fault", "request", async () => ++calls),
        error => error instanceof IdempotencyOutcomeUnknownError && error.retryable === false
    );
    assert.equal(calls, 1);
    assert.equal(persistence.entries.get("settle-fault")?.state, "failure");
    await assert.rejects(
        cache.run("settle-fault", "request", async () => ++calls),
        IdempotencyOutcomeUnknownError
    );
    assert.equal(calls, 1);
    assert.equal(persistence.lookupCalls, 1, "a failed success write receives one exact reconciliation read");
});

test("a committed success whose response is lost reconciles every success-settlement path", async t => {
    for (const path of [
        "ordinary",
        "deferred-before-owner",
        "deferred-after-owner",
        "provisional-promotion"
    ] as const) {
        await t.test(path, async () => {
            let now = 1_000;
            const persistence = new FaultPersistence<{ guid: string }>();
            persistence.lookupView = entry => structuredClone(entry);
            persistence.afterSuccessCommit = () => {
                now = 1_001;
            };
            const cache = new IdempotencyCache<{ guid: string }>({
                ttlMs: 50,
                persistence,
                now: () => now
            });
            let calls = 0;
            const expected = { guid: `${path}-guid` };

            try {
                let first: { guid: string };
                if (path === "ordinary") {
                    persistence.failSuccessAfterCommit = true;
                    first = await cache.run(path, "request", async () => {
                        calls += 1;
                        return expected;
                    });
                } else if (path === "deferred-before-owner") {
                    persistence.failSuccessAfterCommit = true;
                    first = await cache.run(path, "request", async lease => {
                        calls += 1;
                        lease.deferSettlement().confirmSuccess();
                        return expected;
                    });
                } else if (path === "deferred-after-owner") {
                    let deferred!: ReturnType<IdempotencyLease["deferSettlement"]>;
                    first = await cache.run(path, "request", async lease => {
                        calls += 1;
                        deferred = lease.deferSettlement();
                        return expected;
                    });
                    assert.equal(persistence.entries.get(path)?.state, "provisional");
                    persistence.failSuccessAfterCommit = true;
                    deferred.confirmSuccess();
                } else {
                    first = await cache.run(path, "request", async lease => {
                        calls += 1;
                        lease.deferSettlement();
                        return expected;
                    });
                    assert.equal(persistence.entries.get(path)?.state, "provisional");
                    persistence.failSuccessAfterCommit = true;
                    cache.confirmProvisionalSuccess(path, "request");
                }

                assert.deepEqual(first, expected);
                assert.equal(persistence.successCalls, 1, "success persistence is attempted exactly once");
                assert.equal(persistence.failureCalls, 0, "a reconciled success is never downgraded");
                assert.deepEqual(persistence.successExpiresAt, [1_050]);
                assert.equal(persistence.lookupCalls, 1, "only the thrown write response triggers a read");
                assert.deepEqual(
                    persistence.lookupNowMs,
                    [1_000],
                    "reconciliation reuses the pre-write clock sample"
                );
                assert.deepEqual(persistence.entries.get(path), {
                    key: path,
                    fingerprint: "request",
                    token: persistence.entries.get(path)!.token,
                    state: "success",
                    expiresAt: 1_050,
                    value: expected
                });
                assert.deepEqual(await cache.run(path, "request", async () => ({ guid: "unsafe" })), expected);
                assert.equal(calls, 1, "same-process replay cannot repeat the completed work");

                persistence.failSuccessAfterCommit = false;
                persistence.afterSuccessCommit = undefined;
                persistence.lookupView = undefined;
                now = 1_051;
                await wait(65);
                assert.deepEqual(
                    await cache.run(path, "request", async () => {
                        calls += 1;
                        return { guid: "fresh" };
                    }),
                    { guid: "fresh" }
                );
                assert.equal(calls, 2, "the reconciled result still expires normally");
            } finally {
                cache.close();
            }
        });
    }
});

test("a contradictory success readback remains fail-closed", async t => {
    type Value = { guid: string };
    const cases: Array<{
        name: string;
        lookupError?: boolean;
        view?: (entry: StoredIdempotencyEntry<Value> | undefined) => StoredIdempotencyEntry<Value> | undefined;
    }> = [
        {
            name: "missing",
            view: () => undefined
        },
        {
            name: "lookup-error",
            lookupError: true
        },
        {
            name: "key",
            view: entry => ({ ...entry!, key: "different" })
        },
        {
            name: "fingerprint",
            view: entry => ({ ...entry!, fingerprint: "different" })
        },
        {
            name: "token",
            view: entry => ({ ...entry!, token: "different" })
        },
        {
            name: "state",
            view: entry => ({ ...entry!, state: "provisional", expiresAt: null })
        },
        {
            name: "expiry",
            view: entry => ({ ...entry!, expiresAt: entry!.expiresAt! + 1 })
        },
        {
            name: "value",
            view: entry => ({ ...entry!, value: { guid: "different" } })
        }
    ];

    for (const scenario of cases) {
        await t.test(scenario.name, async () => {
            const persistence = new FaultPersistence<Value>();
            persistence.failSuccessAfterCommit = true;
            persistence.failLookup = scenario.lookupError ?? false;
            persistence.lookupView = scenario.view;
            const cache = new IdempotencyCache<Value>({ persistence, now: () => 1_000 });
            let calls = 0;
            try {
                await assert.rejects(
                    cache.run("ambiguous", "request", async () => {
                        calls += 1;
                        return { guid: "expected" };
                    }),
                    error =>
                        error instanceof IdempotencyOutcomeUnknownError &&
                        error.cause instanceof Error &&
                        error.cause.message === "success settlement response lost"
                );
                assert.equal(persistence.successCalls, 1);
                assert.equal(persistence.failureCalls, 1, "the exact generation installs one durable unknown guard");
                assert.equal(persistence.lookupCalls, 1, "a thrown write receives only one readback attempt");
                assert.deepEqual(persistence.lookupNowMs, [1_000]);
                assert.equal(persistence.entries.get("ambiguous")?.state, "failure");
                await assert.rejects(
                    cache.run("ambiguous", "request", async () => {
                        calls += 1;
                        return { guid: "unsafe" };
                    }),
                    IdempotencyOutcomeUnknownError
                );
                assert.equal(calls, 1, "an unproved success never repeats the external work");
            } finally {
                cache.close();
            }

            persistence.failLookup = false;
            persistence.failSuccessAfterCommit = false;
            persistence.lookupView = undefined;
            const reopened = new IdempotencyCache<Value>({
                persistence,
                now: () => Number.MAX_SAFE_INTEGER - 10_000
            });
            try {
                await assert.rejects(
                    reopened.run("ambiguous", "request", async () => {
                        calls += 1;
                        return { guid: "unsafe-after-restart" };
                    }),
                    IdempotencyOutcomeUnknownError
                );
                assert.equal(calls, 1, "the durable unknown guard prevents a restart duplicate after any TTL");
            } finally {
                reopened.close();
            }
        });
    }
});

test("an unreadable committed success survives a stale cache's expiry timer as a SQLite guard", async () => {
    const { dir, dbPath } = tempDb();
    let now = 1_000;
    let observerNow = 1_000;
    let calls = 0;
    let successWrites = 0;
    let reconciliationReads = 0;
    let failureWrites = 0;
    let first: IdempotencyCache<number> | undefined;
    let observer: IdempotencyCache<number> | undefined;
    let reopened: IdempotencyCache<number> | undefined;
    let durable: SqliteIdempotencyStore<number> | undefined;

    try {
        durable = new SqliteIdempotencyStore<number>(dbPath);
        const persistence: IdempotencyPersistence<number> = {
            load: (nowMs, maxEntries) => durable!.load(nowMs, maxEntries),
            lookup: () => {
                reconciliationReads += 1;
                throw new Error("success reconciliation read unavailable");
            },
            reserve: (key, fingerprint, token, nowMs, maxEntries) =>
                durable!.reserve(key, fingerprint, token, nowMs, maxEntries),
            settleProvisional: (key, token, value) => durable!.settleProvisional(key, token, value),
            settleSuccess: (key, token, value, expiresAt) => {
                successWrites += 1;
                durable!.settleSuccess(key, token, value, expiresAt);
                observer = new IdempotencyCache<number>({
                    ttlMs: 10,
                    persistence: new SqliteIdempotencyStore<number>(dbPath),
                    now: () => observerNow
                });
                throw new Error("success settlement response lost");
            },
            settleFailure: (key, fingerprint, token, expectedState, expectedSuccessExpiresAt) => {
                failureWrites += 1;
                durable!.settleFailure(key, fingerprint, token, expectedState, expectedSuccessExpiresAt);
            },
            remove: (key, token, expectedState) => durable!.remove(key, token, expectedState),
            close: () => durable!.close()
        };
        first = new IdempotencyCache<number>({ ttlMs: 10, persistence, now: () => now });
        await assert.rejects(
            first.run("ambiguous-success", "request", async () => ++calls),
            IdempotencyOutcomeUnknownError
        );
        assert.equal(calls, 1);
        assert.equal(successWrites, 1);
        assert.equal(reconciliationReads, 1);
        assert.equal(failureWrites, 1);
        const persisted = durable.lookup("ambiguous-success", now);
        assert.ok(persisted);
        assert.deepEqual(persisted, {
            key: "ambiguous-success",
            fingerprint: "request",
            token: persisted.token,
            state: "failure",
            expiresAt: null
        });

        observerNow = 1_011;
        await wait(25);
        assert.equal(
            durable.lookup("ambiguous-success", now)?.state,
            "failure",
            "the stale success timer cannot delete the newer failure state"
        );
        observer?.close();
        first.close();

        now = Number.MAX_SAFE_INTEGER - 10_000;
        reopened = new IdempotencyCache<number>({
            persistence: new SqliteIdempotencyStore<number>(dbPath),
            now: () => now
        });
        await assert.rejects(
            reopened.run("ambiguous-success", "request", async () => ++calls),
            IdempotencyOutcomeUnknownError
        );
        assert.equal(calls, 1, "restart and arbitrary clock advance cannot redispatch the unknown outcome");
    } finally {
        reopened?.close();
        observer?.close();
        first?.close();
        durable?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a post-work removal failure fails closed instead of replaying a retryable error", async () => {
    const persistence = new FaultPersistence<number>();
    persistence.failRemove = true;
    const cache = new IdempotencyCache<number>({ persistence });
    let calls = 0;

    await assert.rejects(
        cache.run("remove-fault", "request", async () => {
            calls += 1;
            throw new Error("proven pre-dispatch failure");
        }),
        IdempotencyOutcomeUnknownError
    );
    assert.equal(persistence.entries.get("remove-fault")?.state, "failure");
    await assert.rejects(
        cache.run("remove-fault", "request", async () => ++calls),
        IdempotencyOutcomeUnknownError
    );
    assert.equal(calls, 1);

    let releasedAttempt = "";
    let resolveReleased!: (value: number) => void;
    const releasedOwner = cache.run("release-remove-fault", "request", lease => {
        calls += 1;
        releasedAttempt = lease.attemptGuid;
        return new Promise<number>(resolve => {
            resolveReleased = resolve;
        });
    });
    cache.releaseFailedAttempt("release-remove-fault", releasedAttempt);
    assert.equal(persistence.entries.get("release-remove-fault")?.state, "failure");
    await assert.rejects(
        cache.run("release-remove-fault", "request", async () => ++calls),
        IdempotencyOutcomeUnknownError
    );
    assert.equal(calls, 2, "a retry cannot attach to or redispatch the released attempt");
    resolveReleased(2);
    await assert.rejects(releasedOwner, IdempotencyOutcomeUnknownError);
});

test("SQLite settlement and removal fence missing, stale-token, and stale-state writers", () => {
    const { dir, dbPath } = tempDb();
    try {
        const store = new SqliteIdempotencyStore<number>(dbPath);
        assert.deepEqual(store.reserve("lost", "request", "token", 1_000, 10), { kind: "reserved" });
        store.remove("lost", "token", "reserved");
        assert.throws(() => store.settleSuccess("lost", "token", 1, 2_000), /lost its durable reservation/);
        store.settleFailure("lost", "request", "token", "reserved");
        assert.equal(store.lookup("lost", 2_000)?.state, "failure");
        store.remove("lost", "token", "failure");
        assert.throws(() => store.remove("lost", "token", "failure"), /lost its durable reservation/);

        assert.deepEqual(store.reserve("committed", "request", "owner", 2_000, 10), { kind: "reserved" });
        store.settleSuccess("committed", "owner", 1, 3_000);
        assert.throws(
            () => store.remove("committed", "owner", "reserved"),
            /lost its durable reservation/
        );
        assert.equal(store.lookup("committed", 2_000)?.state, "success", "a stale state cannot remove success");
        assert.throws(
            () => store.settleFailure("committed", "request", "stale", "success"),
            /different reservation/
        );
        assert.equal(store.lookup("committed", 2_000)?.state, "success", "a stale token cannot demote success");
        assert.throws(
            () => store.settleFailure("committed", "request", "owner", "provisional", 3_001),
            /changed reservation/
        );
        assert.equal(store.lookup("committed", 2_000)?.state, "success", "a stale expiry cannot demote success");
        store.settleFailure("committed", "request", "owner", "provisional", 3_000);
        assert.deepEqual(store.lookup("committed", Number.MAX_SAFE_INTEGER - 10_000), {
            key: "committed",
            fingerprint: "request",
            token: "owner",
            state: "failure",
            expiresAt: null
        });
        store.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a zero-row success settlement recreates a durable nonexpiring failure guard", async () => {
    const { dir, dbPath } = tempDb();
    let resolveWork!: (value: number) => void;
    let calls = 0;
    try {
        const first = new IdempotencyCache<number>({
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        const result = first.run("deleted-reservation", "request", async () => {
            calls += 1;
            return new Promise<number>(resolve => {
                resolveWork = resolve;
            });
        });
        const external = new Database(dbPath);
        external.prepare("DELETE FROM send_idempotency WHERE key = ?").run("deleted-reservation");
        external.close();
        resolveWork(1);
        await assert.rejects(result, IdempotencyOutcomeUnknownError);
        first.close();

        const reopened = new IdempotencyCache<number>({
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        await assert.rejects(
            reopened.run("deleted-reservation", "request", async () => ++calls),
            IdempotencyOutcomeUnknownError
        );
        assert.equal(calls, 1);
        reopened.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("nonexpiring unknown rows remain capacity-bounded after arbitrarily large clock advance", async () => {
    const { dir, dbPath } = tempDb();
    let now = 1_000;
    try {
        const first = new IdempotencyCache<number>({
            ttlMs: 10,
            maxEntries: 1,
            now: () => now,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        await assert.rejects(
            first.run("unknown", "request", async lease => {
                lease.retainRejection();
                throw new Error("ack lost");
            }),
            IdempotencyOutcomeUnknownError
        );
        first.close();

        now = Number.MAX_SAFE_INTEGER - 10_000;
        const reopened = new IdempotencyCache<number>({
            ttlMs: 10,
            maxEntries: 1,
            now: () => now,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        await assert.rejects(
            reopened.run("new", "new-request", async () => 2),
            error =>
                error instanceof IdempotencyCacheError &&
                error.type === "idempotency_capacity_exhausted"
        );
        await assert.rejects(
            reopened.run("unknown", "request", async () => 3),
            IdempotencyOutcomeUnknownError
        );
        reopened.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a full durable ledger forgets its oldest confirmed send instead of refusing", async () => {
    const { dir, dbPath } = tempDb();
    let now = 1_000;
    try {
        const cache = new IdempotencyCache<number>({
            ttlMs: 1_000,
            maxEntries: 2,
            now: () => now,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        assert.equal(await cache.run("a", "request-a", async () => 1), 1);
        now += 10;
        assert.equal(await cache.run("b", "request-b", async () => 2), 2);

        // Before this fix the full ledger refused "c" with idempotency_capacity_exhausted.
        assert.equal(await cache.run("c", "request-c", async () => 3), 3);
        assert.equal(cache.size, 2, "the forgotten send leaves memory too");
        cache.close();

        const reopened = new SqliteIdempotencyStore<number>(dbPath);
        try {
            assert.equal(reopened.lookup("a", now), undefined, "the oldest confirmed send made room");
            assert.notEqual(reopened.lookup("b", now), undefined);
            assert.notEqual(reopened.lookup("c", now), undefined);
        } finally {
            reopened.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a full durable ledger forgets its oldest confirmed send even when a newer one expires sooner", async () => {
    // Real sends mix lifetimes: most sends from the app keep 90 days, but an iMessage group text sent
    // through /message/text keeps the 15-minute default. A group text confirmed seconds ago expires
    // before a 90-day send from months ago, yet it is the one a phone may still retry, so it must not
    // be the one forgotten.
    const { dir, dbPath } = tempDb();
    const dayMs = 24 * 60 * 60 * 1000;
    let now = 1_000_000;
    try {
        const cache = new IdempotencyCache<number>({
            ttlMs: 15 * 60_000,
            maxEntries: 3,
            now: () => now,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        let calls = 0;
        const sendKeptFor90Days = (key: string, value: number): Promise<number> =>
            cache.run(key, `request-${key}`, async lease => {
                calls += 1;
                lease.retainSuccessFor(90 * dayMs);
                return value;
            });
        const sendGroupText = (value: number): Promise<number> =>
            cache.run("group-text", "request-group-text", async () => {
                calls += 1;
                return value;
            });

        assert.equal(await sendKeptFor90Days("old-90-day", 1), 1);
        now += dayMs;
        assert.equal(await sendKeptFor90Days("newer-90-day", 2), 2);
        now += 80 * dayMs;
        assert.equal(await sendGroupText(3), 3);
        now += 5_000;
        // The ledger is full, so this send makes room by forgetting one confirmed send.
        assert.equal(await sendKeptFor90Days("next", 4), 4);
        assert.equal(calls, 4);

        // The group text's response was lost, so 30 seconds after sending it the phone retries
        // with the same key.
        now += 25_000;
        assert.equal(await sendGroupText(33), 3, "the retry replays the confirmed group text");
        assert.equal(calls, 4, "the retry does not send the group text again");
        assert.equal(cache.size, 3);
        cache.close();

        const reopened = new SqliteIdempotencyStore<number>(dbPath);
        try {
            assert.equal(reopened.lookup("old-90-day", now), undefined, "the oldest confirmed send made room");
            assert.notEqual(reopened.lookup("newer-90-day", now), undefined);
            assert.notEqual(reopened.lookup("group-text", now), undefined);
            assert.notEqual(reopened.lookup("next", now), undefined);
        } finally {
            reopened.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a full durable ledger never forgets an unfinished or unknown send to make room", async () => {
    const { dir, dbPath } = tempDb();
    const now = 1_000;
    try {
        const cache = new IdempotencyCache<number>({
            ttlMs: 1_000,
            maxEntries: 3,
            now: () => now,
            persistence: new SqliteIdempotencyStore<number>(dbPath)
        });
        // The unknown outcome is the oldest row, so it is first in line. It must still never be
        // chosen, because forgetting it could send that message twice.
        await assert.rejects(
            cache.run("unknown", "request-unknown", async lease => {
                lease.retainRejection();
                throw new Error("ack lost");
            }),
            IdempotencyOutcomeUnknownError
        );
        void cache.run("in-flight", "request-in-flight", () => new Promise<number>(() => {}));
        assert.equal(await cache.run("confirmed", "request-confirmed", async () => 1), 1);

        let calls = 0;
        void cache.run("next", "request-next", () => {
            calls += 1;
            return new Promise<number>(() => {});
        });
        assert.equal(calls, 1, "the only confirmed send made room");
        await assert.rejects(
            cache.run("refused", "request-refused", async () => {
                calls += 1;
                return 2;
            }),
            error => error instanceof IdempotencyCacheError && error.type === "idempotency_capacity_exhausted"
        );
        assert.equal(calls, 1, "with no confirmed send left, new work is refused before it starts");
        cache.close();

        const reopened = new SqliteIdempotencyStore<number>(dbPath);
        try {
            assert.equal(reopened.lookup("unknown", now)?.state, "failure");
            assert.equal(reopened.lookup("in-flight", now)?.state, "reserved");
            assert.equal(reopened.lookup("next", now)?.state, "reserved");
            assert.equal(reopened.lookup("confirmed", now), undefined);
        } finally {
            reopened.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a second live cache refreshes a restored reservation after its owner confirms success", async () => {
    const { dir, dbPath } = tempDb();
    let calls = 0;
    let resolveOwner!: (value: string) => void;
    try {
        const owner = new IdempotencyCache<string>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        const first = owner.run("live", "request", async () => {
            calls += 1;
            return new Promise<string>(resolve => {
                resolveOwner = resolve;
            });
        });
        const observer = new IdempotencyCache<string>({
            ttlMs: 1_000,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });

        resolveOwner("ack");
        assert.equal(await first, "ack");
        assert.equal(await observer.run("live", "request", async () => `unsafe-${++calls}`), "ack");
        assert.equal(calls, 1);
        observer.close();
        owner.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("deferred settlement handles terminal outcomes that arrive before owner resolution", async () => {
    const success = new IdempotencyCache<string>();
    assert.equal(
        await success.run("success", "request", async lease => {
            const deferred = lease.deferSettlement();
            deferred.confirmSuccess();
            return "ack";
        }),
        "ack"
    );
    assert.equal(await success.run("success", "request", async () => "unsafe"), "ack");

    const safeFailure = new IdempotencyCache<string>();
    await assert.rejects(
        safeFailure.run("safe", "request", async lease => {
            const deferred = lease.deferSettlement();
            deferred.provenNotDispatched(new Error("connection refused"));
            return "unused ack";
        }),
        /connection refused/
    );
    assert.equal(await safeFailure.run("safe", "request", async () => "retried"), "retried");

    const unknown = new IdempotencyCache<string>();
    await assert.rejects(
        unknown.run("unknown", "request", async lease => {
            const deferred = lease.deferSettlement();
            deferred.retainOutcomeUnknown(new Error("ack timed out"));
            return "unused ack";
        }),
        IdempotencyOutcomeUnknownError
    );
    await assert.rejects(
        unknown.run("unknown", "request", async () => "unsafe"),
        IdempotencyOutcomeUnknownError
    );

    const ownerFailure = new IdempotencyCache<string>();
    await assert.rejects(
        ownerFailure.run("owner-failure", "request", async lease => {
            lease.deferSettlement();
            throw new Error("could not construct provisional ack");
        }),
        IdempotencyOutcomeUnknownError
    );
    await assert.rejects(
        ownerFailure.run("owner-failure", "request", async () => "unsafe"),
        IdempotencyOutcomeUnknownError
    );
});

test("deferred settlement updates a provisional acknowledgement after owner resolution", async () => {
    const safeFailure = new IdempotencyCache<string>();
    let safe!: ReturnType<IdempotencyLease["deferSettlement"]>;
    let safeCalls = 0;
    assert.equal(
        await safeFailure.run("safe", "request", async lease => {
            safeCalls += 1;
            safe = lease.deferSettlement();
            return "provisional";
        }),
        "provisional"
    );
    assert.equal(await safeFailure.run("safe", "request", async () => "unsafe"), "provisional");
    safe.provenNotDispatched(new Error("refused"));
    assert.equal(
        await safeFailure.run("safe", "request", async () => {
            safeCalls += 1;
            return "retried";
        }),
        "retried"
    );
    assert.equal(safeCalls, 2);

    const unknown = new IdempotencyCache<string>();
    let ambiguous!: ReturnType<IdempotencyLease["deferSettlement"]>;
    assert.equal(
        await unknown.run("unknown", "request", async lease => {
            ambiguous = lease.deferSettlement();
            return "provisional";
        }),
        "provisional"
    );
    ambiguous.retainOutcomeUnknown(new Error("reset"));
    await assert.rejects(
        unknown.run("unknown", "request", async () => "unsafe"),
        IdempotencyOutcomeUnknownError
    );
});

test("a provisional acknowledgement survives restart until explicitly confirmed, then gains a TTL", async () => {
    const { dir, dbPath } = tempDb();
    let now = 1_000;
    let calls = 0;
    try {
        const first = new IdempotencyCache<string>({
            ttlMs: 10,
            now: () => now,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        assert.equal(
            await first.run("provisional", "request", async lease => {
                calls += 1;
                lease.deferSettlement();
                return "ack";
            }),
            "ack"
        );
        first.close();

        now = 1_000_000;
        const reopened = new IdempotencyCache<string>({
            ttlMs: 10,
            now: () => now,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        assert.equal(await reopened.run("provisional", "request", async () => `unsafe-${++calls}`), "ack");
        assert.equal(calls, 1, "a provisional row does not expire while detached outcome is unknown");
        reopened.confirmProvisionalSuccess("provisional", "request");
        reopened.close();

        now += 11;
        const expired = new IdempotencyCache<string>({
            ttlMs: 10,
            now: () => now,
            persistence: new SqliteIdempotencyStore<string>(dbPath)
        });
        assert.equal(await expired.run("provisional", "request", async () => `fresh-${++calls}`), "fresh-2");
        expired.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("external provisional promotion makes every retained deferred control inert", async () => {
    const persistence = new FaultPersistence<string>();
    const cache = new IdempotencyCache<string>({ persistence });
    let deferred!: ReturnType<IdempotencyLease["deferSettlement"]>;
    try {
        assert.equal(
            await cache.run("promoted", "request", async lease => {
                deferred = lease.deferSettlement();
                return "ack";
            }),
            "ack"
        );
        cache.confirmProvisionalSuccess("promoted", "request");
        assert.equal(persistence.entries.get("promoted")?.state, "success");

        deferred.retainOutcomeUnknown(new Error("stale unknown signal"));
        deferred.provenNotDispatched(new Error("stale safe-failure signal"));
        deferred.confirmSuccess();

        assert.equal(persistence.successCalls, 1, "the promoted success is not settled twice");
        assert.equal(persistence.failureCalls, 0, "a stale deferred signal cannot demote known success");
        assert.equal(persistence.entries.get("promoted")?.state, "success");
        assert.equal(await cache.run("promoted", "request", async () => "unsafe"), "ack");
    } finally {
        cache.close();
    }
});

test("a stale deferred controller cannot replace another cache's same-generation success", async t => {
    for (const outcome of ["success", "not-dispatched", "unknown"] as const) {
        await t.test(outcome, async () => {
            const { dir, dbPath } = tempDb();
            let owner: IdempotencyCache<string> | undefined;
            let promoter: IdempotencyCache<string> | undefined;
            let ownerStore: SqliteIdempotencyStore<string> | undefined;
            let deferred!: ReturnType<IdempotencyLease["deferSettlement"]>;
            const key = `cross-cache-${outcome}`;
            try {
                ownerStore = new SqliteIdempotencyStore<string>(dbPath);
                owner = new IdempotencyCache<string>({
                    ttlMs: 1_000,
                    persistence: ownerStore,
                    now: () => 1_000
                });
                assert.equal(
                    await owner.run(key, "request", async lease => {
                        deferred = lease.deferSettlement();
                        return "ack";
                    }),
                    "ack"
                );

                promoter = new IdempotencyCache<string>({
                    ttlMs: 1_000,
                    persistence: new SqliteIdempotencyStore<string>(dbPath),
                    now: () => 2_000
                });
                promoter.confirmProvisionalSuccess(key, "request");
                assert.equal(ownerStore.lookup(key, 2_000)?.expiresAt, 3_000);

                if (outcome === "success") deferred.confirmSuccess();
                else if (outcome === "not-dispatched") deferred.provenNotDispatched(new Error("stale signal"));
                else deferred.retainOutcomeUnknown(new Error("stale signal"));

                const persisted = ownerStore.lookup(key, 2_000);
                assert.equal(persisted?.state, "success");
                assert.equal(persisted?.expiresAt, 3_000);
                assert.equal(
                    await promoter.run(key, "request", async () => "unsafe"),
                    "ack",
                    "the first durable terminal state remains authoritative"
                );
            } finally {
                promoter?.close();
                owner?.close();
                ownerStore?.close();
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    }
});

test("failed provisional promotion leaves the replayable row nonexpiring", async () => {
    const persistence = new FaultPersistence<string>();
    const cache = new IdempotencyCache<string>({ ttlMs: 10, persistence });
    assert.equal(
        await cache.run("provisional", "request", async lease => {
            lease.deferSettlement();
            return "ack";
        }),
        "ack"
    );

    persistence.failSuccess = true;
    assert.throws(
        () => cache.confirmProvisionalSuccess("provisional", "request"),
        IdempotencyOutcomeUnknownError
    );
    assert.equal(persistence.entries.get("provisional")?.state, "provisional");
    assert.equal(await cache.run("provisional", "request", async () => "unsafe"), "ack");

    persistence.failSuccess = false;
    cache.confirmProvisionalSuccess("provisional", "request");
    assert.equal(persistence.entries.get("provisional")?.state, "success");
});

test("a provisional persistence fault rejects the first ack and remains fail-closed", async () => {
    const persistence = new FaultPersistence<string>();
    persistence.failProvisional = true;
    const cache = new IdempotencyCache<string>({ persistence });
    let calls = 0;
    await assert.rejects(
        cache.run("provisional-fault", "request", async lease => {
            calls += 1;
            lease.deferSettlement();
            return "ack";
        }),
        IdempotencyOutcomeUnknownError
    );
    assert.equal(calls, 1);
    await assert.rejects(
        cache.run("provisional-fault", "request", async () => `unsafe-${++calls}`),
        IdempotencyOutcomeUnknownError
    );
    assert.equal(calls, 1);
});

test("database creation repairs permissions and rejects symbolic or hard-linked targets", () => {
    const permissive = tempDb();
    try {
        fs.writeFileSync(permissive.dbPath, "", { mode: 0o666 });
        fs.chmodSync(permissive.dbPath, 0o666);
        const store = new SqliteIdempotencyStore(permissive.dbPath);
        assert.equal(fs.statSync(permissive.dbPath).mode & 0o777, 0o600);
        store.close();
    } finally {
        fs.rmSync(permissive.dir, { recursive: true, force: true });
    }

    const linked = tempDb();
    try {
        const target = path.join(linked.dir, "target");
        fs.writeFileSync(target, "unchanged", { mode: 0o644 });
        fs.symlinkSync(target, linked.dbPath);
        assert.throws(() => new SqliteIdempotencyStore(linked.dbPath));
        assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
        fs.rmSync(linked.dbPath);
        fs.linkSync(target, linked.dbPath);
        assert.throws(() => new SqliteIdempotencyStore(linked.dbPath), /single-link/);
        assert.equal(fs.readFileSync(target, "utf8"), "unchanged");
    } finally {
        fs.rmSync(linked.dir, { recursive: true, force: true });
    }
});

test("the prior expiring-tombstone schema migrates transactionally and fails closed on fingerprint reuse", async () => {
    const { dir, dbPath } = tempDb();
    try {
        const legacy = new Database(dbPath);
        legacy.exec(
            `CREATE TABLE send_idempotency (
                 key TEXT PRIMARY KEY,
                 token TEXT NOT NULL,
                 state TEXT NOT NULL,
                 value_json TEXT,
                 expires_at INTEGER NOT NULL
             );
             CREATE INDEX send_idempotency_expiry ON send_idempotency(expires_at);`
        );
        legacy
            .prepare("INSERT INTO send_idempotency VALUES (?, ?, ?, ?, ?)")
            .run("old-success", "token-success", "success", JSON.stringify({ guid: "old" }), 10_000);
        legacy
            .prepare("INSERT INTO send_idempotency VALUES (?, ?, ?, ?, ?)")
            .run("old-failure", "token-failure", "failure", null, 10_000);
        legacy.close();

        const store = new SqliteIdempotencyStore<{ guid: string }>(dbPath);
        const rows = store.load(1_000, 10);
        assert.equal(rows.find(row => row.key === "old-failure")?.expiresAt, null);
        assert.equal(rows.find(row => row.key === "old-success")?.expiresAt, 10_000);
        assert.ok(rows.every(row => row.fingerprint.length > 0));
        const cache = new IdempotencyCache<{ guid: string }>({ persistence: store, now: () => 1_000 });
        await assert.rejects(
            cache.run("old-success", "new-request", async () => ({ guid: "unsafe" })),
            error => error instanceof IdempotencyCacheError && error.status === 409
        );
        cache.close();

        const inspected = new Database(dbPath, { readonly: true });
        const expiresColumn = (inspected.pragma("table_info(send_idempotency)") as TableColumnForTest[])
            .find(column => column.name === "expires_at");
        assert.equal(expiresColumn?.notnull, 0);
        assert.equal(inspected.pragma("user_version", { simple: true }), 1);
        inspected.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

interface TableColumnForTest {
    name: string;
    notnull: number;
}

test("hasRecordedAttempt is false for a new key and true once the key has run", async () => {
    const cache = new IdempotencyCache<number>();
    try {
        assert.equal(cache.hasRecordedAttempt("upload-a", "request"), false);
        assert.equal(await cache.run("upload-a", "request", async () => 1), 1);
        assert.equal(cache.hasRecordedAttempt("upload-a", "request"), true);
        assert.equal(cache.hasRecordedAttempt("upload-b", "request"), false);
    } finally {
        cache.close();
    }
});

test("hasRecordedAttempt reports a mismatched request so run() can refuse it at once", async () => {
    const cache = new IdempotencyCache<number>();
    try {
        await cache.run("upload-a", "request", async () => 1);
        assert.equal(cache.hasRecordedAttempt("upload-a", "a different request"), true);
        await assert.rejects(
            cache.run("upload-a", "a different request", async () => 2),
            IdempotencyCacheError
        );
    } finally {
        cache.close();
    }
});

test("hasRecordedAttempt sees a durable record that is not in this cache's memory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idempotency-recorded-"));
    const dbPath = path.join(dir, "idempotency.db");
    const writer = new IdempotencyCache<number>({ persistence: new SqliteIdempotencyStore<number>(dbPath) });
    const reader = new IdempotencyCache<number>({ persistence: new SqliteIdempotencyStore<number>(dbPath) });
    try {
        assert.equal(reader.hasRecordedAttempt("upload-a", "request"), false);
        assert.equal(await writer.run("upload-a", "request", async () => 1), 1);
        assert.equal(reader.hasRecordedAttempt("upload-a", "request"), true, "found through the durable store");
    } finally {
        writer.close();
        reader.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
