import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RcsMediaCache, type RcsMediaSource } from "../src/rcs/RcsMediaCache";
import type { StoredRcsAttachment } from "../src/rcs/RcsCacheStore";
import { createConsoleLogger } from "../src/core/logger";

const logger = createConsoleLogger("t", { level: "fatal" });
const fakeSidecar: RcsMediaSource = { baseUrl: () => "http://127.0.0.1:9999", secret: "s3cr3t" };

const ATT: StoredRcsAttachment = {
    messageId: "m1",
    mediaID: "media-9",
    mimeType: "image/jpeg",
    fileName: "pic.jpg",
    sizeBytes: 5,
    decryptionKey: "a2V5"
};

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `bbd-mediacache-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function stubFetch(bytes: string) {
    const calls: string[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0]) => {
        calls.push(String(input));
        return new Response(Buffer.from(bytes), { status: 200 });
    }) as unknown as typeof fetch;
    return { impl, calls };
}

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
    const start = Number(process.hrtime.bigint() / 1_000_000n);
    while (!cond()) {
        if (Number(process.hrtime.bigint() / 1_000_000n) - start > ms) throw new Error("waitFor timeout");
        await new Promise(r => setTimeout(r, 5));
    }
}

test("prefetch eagerly fills the cache for a keyed attachment, and a 2nd prefetch is a no-op", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("BYTES");
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: id => (id === ATT.mediaID ? ATT : undefined),
        fetchImpl: impl,
        logger
    });
    try {
        cache.prefetch(ATT.mediaID);
        await waitFor(() => fs.readdirSync(cacheDir).filter(f => !f.endsWith(".tmp")).length === 1);
        assert.equal(calls.length, 1, "fetched exactly once");
        assert.ok(cache.isCached(ATT.mediaID), "reported cached");

        cache.prefetch(ATT.mediaID);
        await new Promise(r => setTimeout(r, 20));
        assert.equal(calls.length, 1, "already cached → no re-fetch");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("prefetch skips a KEYLESS attachment (can't fetch until the key arrives)", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("BYTES");
    const keyless: StoredRcsAttachment = { ...ATT, decryptionKey: undefined };
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => keyless,
        fetchImpl: impl,
        logger
    });
    try {
        cache.prefetch(ATT.mediaID);
        await new Promise(r => setTimeout(r, 20));
        assert.equal(calls.length, 0, "no sidecar fetch without a decryption key");
        assert.equal(fs.readdirSync(cacheDir).length, 0, "nothing cached");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("ensureCached serves a hit without re-fetching (lazy path shares the cache)", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("BYTES");
    const cache = new RcsMediaCache({ cacheDir, sidecar: fakeSidecar, lookup: () => ATT, fetchImpl: impl, logger });
    try {
        const first = await cache.ensureCached(ATT);
        assert.ok(first?.bytes, "miss returns freshly-fetched bytes");
        assert.equal(calls.length, 1);
        const second = await cache.ensureCached(ATT);
        assert.equal(second?.bytes, null, "hit returns null bytes (caller streams the file)");
        assert.equal(calls.length, 1, "hit did not re-fetch");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("ensureCached returns null and writes nothing when the sidecar responds non-2xx (media unavailable)", async () => {
    const cacheDir = tmpDir();
    const calls: string[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0]) => {
        calls.push(String(input));
        return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
    const cache = new RcsMediaCache({ cacheDir, sidecar: fakeSidecar, lookup: () => ATT, fetchImpl: impl, logger });
    try {
        const res = await cache.ensureCached(ATT);
        assert.equal(res, null, "non-2xx → unavailable → null");
        assert.equal(calls.length, 1, "attempted the fetch once");
        assert.equal(fs.readdirSync(cacheDir).length, 0, "nothing persisted for unavailable media");
        assert.equal(cache.isCached(ATT.mediaID), false, "not reported cached");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("prefetch swallows a fetch failure (logged, cache stays empty) and the lazy path still works after", async () => {
    const cacheDir = tmpDir();
    let mode: "throw" | "ok" = "throw";
    const calls: string[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0]) => {
        calls.push(String(input));
        if (mode === "throw") throw new Error("network down");
        return new Response(Buffer.from("BYTES"), { status: 200 });
    }) as unknown as typeof fetch;
    const cache = new RcsMediaCache({ cacheDir, sidecar: fakeSidecar, lookup: () => ATT, fetchImpl: impl, logger });
    try {
        assert.doesNotThrow(() => cache.prefetch(ATT.mediaID), "fire-and-forget prefetch never throws synchronously");
        await waitFor(() => calls.length === 1);
        // Give the rejected fetch's .finally a tick to settle the inflight/queue bookkeeping.
        await new Promise(r => setTimeout(r, 20));
        assert.equal(fs.readdirSync(cacheDir).length, 0, "failed prefetch persists nothing");
        assert.equal(cache.isCached(ATT.mediaID), false, "not cached after a failed prefetch");

        // Lazy path with a now-working fetch still populates the cache.
        mode = "ok";
        const res = await cache.ensureCached(ATT);
        assert.ok(res?.bytes, "lazy fetch recovers and returns bytes");
        assert.equal(fs.readdirSync(cacheDir).filter(f => !f.endsWith(".tmp")).length, 1, "lazy path filled the cache");
        assert.equal(cache.isCached(ATT.mediaID), true);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("prune evicts oldest files once the cache exceeds its size cap", () => {
    const cacheDir = tmpDir();
    const cache = new RcsMediaCache({ cacheDir, sidecar: fakeSidecar, lookup: () => undefined, logger, maxBytes: 20 });
    try {
        // three 10-byte files with ascending mtimes (a oldest → c newest); total 30 > cap 20.
        for (const [name, t] of [["a", 1000], ["b", 2000], ["c", 3000]] as const) {
            const p = path.join(cacheDir, name);
            fs.writeFileSync(p, Buffer.alloc(10));
            fs.utimesSync(p, new Date(t), new Date(t));
        }
        cache.prune();
        assert.deepEqual(fs.readdirSync(cacheDir).sort(), ["b", "c"], "oldest file evicted to fit under the cap");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

/**
 * Phase 1 regression guard: a media download that never answers must free its prefetch slot.
 *
 * `#fetchMediaBytes` used to `fetch` with no AbortSignal, and `fetch` waits forever. Each
 * `#runPrefetch` holds one of only `maxConcurrentPrefetch` (default 3) slots for the whole
 * await, so three wedged downloads permanently stalled every later prefetch — the same
 * silent, unrecoverable stall as the backfill guard, on a different queue.
 *
 * maxConcurrentPrefetch is pinned to 1 here so ONE hang is enough to prove the point.
 */
test("a wedged media download times out and frees its prefetch slot", async () => {
    const cacheDir = tmpDir();
    const HANG: StoredRcsAttachment = { ...ATT, mediaID: "media-hang" };
    const OK: StoredRcsAttachment = { ...ATT, mediaID: "media-ok" };

    const signalsSeen: Array<AbortSignal | undefined> = [];
    const impl = (async (input: Parameters<typeof fetch>[0], init?: { signal?: AbortSignal }) => {
        signalsSeen.push(init?.signal);
        if (String(input).includes("media-hang")) {
            return await new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                    const err = new Error("The operation was aborted due to timeout");
                    err.name = "TimeoutError";
                    reject(err);
                });
            });
        }
        return new Response(Buffer.from("BYTES"), { status: 200 });
    }) as unknown as typeof fetch;

    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: id => (id === HANG.mediaID ? HANG : id === OK.mediaID ? OK : undefined),
        fetchImpl: impl,
        logger,
        maxConcurrentPrefetch: 1,
        fetchTimeoutMs: 50
    });

    try {
        cache.prefetch(HANG.mediaID);
        cache.prefetch(OK.mediaID);

        // THE ASSERTION: the queued-behind download still completes.
        await waitFor(() => cache.isCached(OK.mediaID), 5000);
        assert.ok(cache.isCached(OK.mediaID), "the queued download must run after the wedged one is abandoned");
        assert.ok(!cache.isCached(HANG.mediaID), "a timed-out download must not write a partial file");
        assert.ok(
            signalsSeen.length > 0 && signalsSeen.every(s => s instanceof AbortSignal),
            "every media download must carry an AbortSignal — an unsignalled fetch waits forever"
        );

        // A timeout is "unavailable", not a throw: the lazy path returns null so the route
        // answers 404 rather than 500, and a later request can retry.
        assert.equal(await cache.ensureCached(HANG), null, "a timed-out lazy fetch reports unavailable, not an error");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});
