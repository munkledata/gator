import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { RcsMediaCache, type RcsMediaSource } from "../src/rcs/RcsMediaCache";
import type { StoredRcsAttachment } from "../src/rcs/RcsCacheStore";
import { createConsoleLogger } from "../src/core/logger";
import type { Logger } from "../src/core/logger";

const logger = createConsoleLogger("t", { level: "fatal" });
const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;
const fakeSidecar: RcsMediaSource = {
    baseUrl: () => "http://127.0.0.1:9999",
    secret: "s3cr3t"
};
const PRIVATE_LOG_CANARY =
    "the violet otter left at midnight /Users/alice/private.jpg " +
    "smb://user:password@private.example/share?token=url-token-canary Bearer bearer-token-canary";

function recordingLogger(): {
    logger: Logger;
    calls: Array<{ level: string; args: unknown[] }>;
} {
    const calls: Array<{ level: string; args: unknown[] }> = [];
    const record =
        (level: string) =>
        (...args: unknown[]): void => {
            calls.push({ level, args });
        };
    let captured!: Logger;
    captured = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => captured
    };
    return { logger: captured, calls };
}

function privateError(): Error {
    return Object.assign(new Error(PRIVATE_LOG_CANARY), {
        code: "PRIVATE_ERROR_CODE_CANARY",
        errno: 5
    });
}

function assertReviewedLogCalls(
    calls: Array<{ level: string; args: unknown[] }>,
    extraCanaries: readonly string[] = []
): void {
    assert.ok(calls.length > 0, "the intended logging path must be reached");
    assert.ok(
        calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"),
        "every Logger call receives exactly one reviewed string"
    );
    const serialized = JSON.stringify(calls);
    for (const canary of [
        "violet otter",
        "/Users/alice",
        "private.example",
        "password",
        "url-token-canary",
        "bearer-token-canary",
        "PRIVATE_ERROR_CODE_CANARY",
        ...extraCanaries
    ]) {
        assert.equal(serialized.includes(canary), false, `private log canary escaped: ${canary}`);
    }
}

const ATT: StoredRcsAttachment = {
    messageId: "m1",
    mediaID: "media-9",
    mimeType: "image/jpeg",
    fileName: "pic.jpg",
    sizeBytes: 5,
    decryptionKey: "a2V5"
};

function tmpDir(): string {
    const dir = path.join(
        os.tmpdir(),
        `bbd-mediacache-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    );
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

test("media cache migrates its directory/files and writes fresh entries owner-only", async () => {
    const cacheDir = tmpDir();
    const legacy = path.join(cacheDir, "legacy-entry");
    fs.chmodSync(cacheDir, 0o755);
    fs.writeFileSync(legacy, "legacy", { mode: 0o644 });
    const { impl } = stubFetch("PRIVATE");

    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: impl,
        logger
    });
    try {
        assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(legacy).mode & 0o777, 0o600);

        const result = await cache.ensureCached(ATT);
        assert.equal(result?.source, "memory");
        assert.equal(fs.statSync(cache.fileFor(ATT.messageId, ATT.mediaID)).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("media cache sends the admitted provider epoch on the sidecar media request", async () => {
    const cacheDir = tmpDir();
    const providerHeaders: Array<string | null> = [];
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            providerHeaders.push(new Headers(init?.headers).get("X-Gator-Provider-Epoch"));
            return new Response(Buffer.from("MEDIA"), { status: 200 });
        }) as typeof fetch,
        logger
    });
    try {
        const result = await cache.ensureCached(ATT, PROVIDER_EPOCH);
        assert.equal(result?.source, "memory");
        assert.deepEqual(providerHeaders, [PROVIDER_EPOCH]);
    } finally {
        cache.clear();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("media cache rejects a symlinked root without touching its target", () => {
    const root = tmpDir();
    const target = tmpDir();
    try {
        const canary = path.join(target, "canary");
        fs.writeFileSync(canary, "untouched", { mode: 0o644 });
        const linkedCache = path.join(root, "linked-cache");
        fs.symlinkSync(target, linkedCache);

        assert.throws(
            () =>
                new RcsMediaCache({
                    cacheDir: linkedCache,
                    sidecar: fakeSidecar,
                    lookup: () => ATT,
                    logger
                }),
            /not a real directory/
        );
        assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
        assert.equal(fs.statSync(canary).mode & 0o777, 0o644);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
});

test("unsafe cached symlinks and hardlinks are misses and never affect their canaries", async () => {
    const cacheDir = tmpDir();
    const targetDir = tmpDir();
    const { impl, calls } = stubFetch("SAFE-BYTES");
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: impl,
        logger
    });
    try {
        const symlinkCanary = path.join(targetDir, "symlink-canary");
        fs.writeFileSync(symlinkCanary, "SYMLINK-CANARY", { mode: 0o644 });
        fs.symlinkSync(symlinkCanary, cache.fileFor(ATT.messageId, ATT.mediaID));

        const result = await cache.ensureCached(ATT);
        assert.equal(result?.source, "memory", "an unsafe cache entry falls back to the fetched bytes");
        assert.equal(calls.length, 1);
        assert.equal(cache.isCached(ATT.messageId, ATT.mediaID), false);
        assert.equal(fs.readFileSync(symlinkCanary, "utf8"), "SYMLINK-CANARY");
        assert.equal(fs.statSync(symlinkCanary).mode & 0o777, 0o644);

        fs.unlinkSync(cache.fileFor(ATT.messageId, ATT.mediaID));
        const hardlinkCanary = path.join(targetDir, "hardlink-canary");
        fs.writeFileSync(hardlinkCanary, "HARDLINK-CANARY", { mode: 0o644 });
        fs.linkSync(hardlinkCanary, cache.fileFor(ATT.messageId, ATT.mediaID));

        assert.equal(cache.isCached(ATT.messageId, ATT.mediaID), false);
        const hardlinkResult = await cache.ensureCached(ATT);
        assert.equal(hardlinkResult?.source, "memory");
        assert.equal(fs.readFileSync(hardlinkCanary, "utf8"), "HARDLINK-CANARY");
        assert.equal(fs.statSync(hardlinkCanary).mode & 0o777, 0o644);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
        fs.rmSync(targetDir, { recursive: true, force: true });
    }
});

test("prefetch eagerly fills the cache for a keyed attachment, and a 2nd prefetch is a no-op", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("BYTES");
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: (messageId, mediaID) => (messageId === ATT.messageId && mediaID === ATT.mediaID ? ATT : undefined),
        fetchImpl: impl,
        logger
    });
    try {
        cache.prefetch(ATT.messageId, ATT.mediaID);
        await waitFor(() => fs.readdirSync(cacheDir).filter(f => !f.endsWith(".tmp")).length === 1);
        assert.equal(calls.length, 1, "fetched exactly once");
        assert.ok(cache.isCached(ATT.messageId, ATT.mediaID), "reported cached");

        cache.prefetch(ATT.messageId, ATT.mediaID);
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
        cache.prefetch(ATT.messageId, ATT.mediaID);
        await new Promise(r => setTimeout(r, 20));
        assert.equal(calls.length, 0, "no sidecar fetch without a decryption key");
        assert.equal(fs.readdirSync(cacheDir).length, 0, "nothing cached");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("prefetch rejects a lookup result owned by another message before any sidecar fetch", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("WRONG-OWNER");
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ({ ...ATT, messageId: "different-message" }),
        fetchImpl: impl,
        logger
    });
    try {
        cache.prefetch(ATT.messageId, ATT.mediaID, PROVIDER_EPOCH);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(calls.length, 0, "an ambiguous/mismatched owner never reaches the sidecar");
        assert.deepEqual(cache.info(), { count: 0, size: 0 });
    } finally {
        await cache.stop();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("ensureCached serves a hit without re-fetching (lazy path shares the cache)", async () => {
    const cacheDir = tmpDir();
    const { impl, calls } = stubFetch("BYTES");
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: impl,
        logger
    });
    try {
        const first = await cache.ensureCached(ATT);
        assert.equal(first?.source, "memory", "miss returns freshly-fetched bytes");
        if (first?.source === "memory") assert.equal(first.bytes.toString(), "BYTES");
        assert.equal(calls.length, 1);
        cache.revoke();
        assert.equal(
            cache.isCached(ATT.messageId, ATT.mediaID),
            true,
            "revocation preserves same-phone reusable disk bytes"
        );
        const second = await cache.ensureCached(ATT);
        assert.equal(second?.source, "disk", "hit returns an already-open disk stream");
        if (second?.source === "disk") {
            const chunks: Buffer[] = [];
            for await (const chunk of second.stream) chunks.push(chunk);
            assert.equal(Buffer.concat(chunks).toString(), "BYTES");
        }
        assert.equal(calls.length, 1, "hit did not re-fetch");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("same provider media ID under two messages keeps distinct fetches, keys, and cached bytes", async () => {
    const cacheDir = tmpDir();
    const first: StoredRcsAttachment = {
        ...ATT,
        messageId: "message-A",
        mediaID: "reused-media",
        decryptionKey: "key-A"
    };
    const second: StoredRcsAttachment = {
        ...ATT,
        messageId: "message-B",
        mediaID: "reused-media",
        decryptionKey: "key-B"
    };
    const attachments = new Map([
        [`${first.messageId}:${first.mediaID}`, first],
        [`${second.messageId}:${second.mediaID}`, second]
    ]);
    const requestedKeys: string[] = [];
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: (messageId, mediaID) => attachments.get(`${messageId}:${mediaID}`),
        fetchImpl: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            const body = JSON.parse(String(init?.body)) as { key: string };
            requestedKeys.push(body.key);
            return new Response(Buffer.from(body.key === "key-A" ? "BYTES-A" : "BYTES-B"), { status: 200 });
        }) as typeof fetch,
        logger,
        maxConcurrentPrefetch: 2
    });

    try {
        cache.prefetch(first.messageId, first.mediaID, PROVIDER_EPOCH);
        cache.prefetch(second.messageId, second.mediaID, PROVIDER_EPOCH);
        await waitFor(() => cache.info().count === 2);

        assert.notEqual(
            cache.fileFor(first.messageId, first.mediaID),
            cache.fileFor(second.messageId, second.mediaID),
            "the message owner participates in the disk key"
        );
        assert.deepEqual(requestedKeys.sort(), ["key-A", "key-B"], "each exact pair performs its own fetch");

        const firstHit = await cache.ensureCached(first, PROVIDER_EPOCH);
        const secondHit = await cache.ensureCached(second, PROVIDER_EPOCH);
        assert.equal(firstHit?.source, "disk");
        assert.equal(secondHit?.source, "disk");
        if (firstHit?.source !== "disk" || secondHit?.source !== "disk") {
            assert.fail("both exact attachment pairs should read their independently cached files");
        }
        const firstChunks: Buffer[] = [];
        for await (const chunk of firstHit.stream) firstChunks.push(chunk);
        const secondChunks: Buffer[] = [];
        for await (const chunk of secondHit.stream) secondChunks.push(chunk);
        assert.equal(Buffer.concat(firstChunks).toString(), "BYTES-A");
        assert.equal(Buffer.concat(secondChunks).toString(), "BYTES-B");
        assert.equal(requestedKeys.length, 2, "disk hits do not cross-serve or refetch either owner");
    } finally {
        await cache.stop();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("revoke is a write barrier for a lazy fetch that started before it", async () => {
    const cacheDir = tmpDir();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(resolve => {
        releaseFetch = resolve;
    });
    let fetchStarted = false;
    const impl = (async () => {
        fetchStarted = true;
        await fetchGate;
        return new Response(Buffer.from("LATE"), { status: 200 });
    }) as unknown as typeof fetch;
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: impl,
        logger
    });

    try {
        const pendingRead = cache.ensureCached(ATT);
        await waitFor(() => fetchStarted);

        cache.revoke();
        releaseFetch();

        const result = await pendingRead;
        assert.equal(result, null, "revoke retires the request that initiated the old-generation fetch");
        assert.deepEqual(cache.info(), { count: 0, size: 0 }, "the retired fetch must not populate the cache");
        assert.equal(cache.isCached(ATT.messageId, ATT.mediaID), false);
    } finally {
        releaseFetch();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("revoke cancels queued prefetches and blocks an active prefetch from writing later", async () => {
    const cacheDir = tmpDir();
    const active: StoredRcsAttachment = { ...ATT, mediaID: "media-active" };
    const queued: StoredRcsAttachment = { ...ATT, mediaID: "media-queued" };
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(resolve => {
        releaseFetch = resolve;
    });
    let bodyRead = false;
    const calls: string[] = [];
    const impl = (async (input: Parameters<typeof fetch>[0]) => {
        calls.push(String(input));
        await fetchGate;
        return {
            ok: true,
            arrayBuffer: async () => {
                bodyRead = true;
                return Uint8Array.from(Buffer.from("LATE")).buffer;
            }
        } as Response;
    }) as unknown as typeof fetch;
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: (messageId, mediaID) =>
            messageId === active.messageId && mediaID === active.mediaID
                ? active
                : messageId === queued.messageId && mediaID === queued.mediaID
                  ? queued
                  : undefined,
        fetchImpl: impl,
        logger,
        maxConcurrentPrefetch: 1
    });

    try {
        cache.prefetch(active.messageId, active.mediaID);
        cache.prefetch(queued.messageId, queued.mediaID);
        await waitFor(() => calls.length === 1);

        cache.revoke();
        releaseFetch();
        await cache.stop();

        assert.equal(calls.length, 1, "the queued pre-clear job never starts");
        assert.equal(bodyRead, false, "revocation avoids reading the retired response body");
        assert.deepEqual(cache.info(), { count: 0, size: 0 }, "the active retired job cannot write after revoke");
        assert.equal(cache.isCached(active.messageId, active.mediaID), false);
        assert.equal(cache.isCached(queued.messageId, queued.mediaID), false);
    } finally {
        releaseFetch();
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
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: impl,
        logger
    });
    try {
        const res = await cache.ensureCached(ATT);
        assert.equal(res, null, "non-2xx → unavailable → null");
        assert.equal(calls.length, 1, "attempted the fetch once");
        assert.equal(fs.readdirSync(cacheDir).length, 0, "nothing persisted for unavailable media");
        assert.equal(cache.isCached(ATT.messageId, ATT.mediaID), false, "not reported cached");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("media body reads reject no-progress and excessively fragmented streams", async () => {
    const cacheDir = tmpDir();
    const reads = [0, 0];
    const cancelled = [false, false];
    let responseIndex = 0;
    const impl = (async () => {
        const index = responseIndex++;
        return {
            ok: true,
            headers: new Headers(),
            body: {
                getReader: () => ({
                    read: async () => {
                        reads[index]! += 1;
                        return {
                            done: false as const,
                            value: index === 0 ? new Uint8Array(0) : new Uint8Array([1])
                        };
                    },
                    cancel: async () => {
                        cancelled[index] = true;
                    },
                    releaseLock: () => undefined
                })
            }
        } as unknown as Response;
    }) as unknown as typeof fetch;
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: impl,
        logger,
        maxResponseBytes: 32 * 1_024
    });

    try {
        assert.equal(await cache.ensureCached(ATT), null);
        assert.equal(await cache.ensureCached(ATT), null);
        assert.deepEqual(reads, [1, 16_385]);
        assert.deepEqual(cancelled, [true, true]);
        assert.deepEqual(cache.info(), { count: 0, size: 0 });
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
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => ATT,
        fetchImpl: impl,
        logger
    });
    try {
        assert.doesNotThrow(
            () => cache.prefetch(ATT.messageId, ATT.mediaID),
            "fire-and-forget prefetch never throws synchronously"
        );
        await waitFor(() => calls.length === 1);
        // Give the rejected fetch's .finally a tick to settle the inflight/queue bookkeeping.
        await new Promise(r => setTimeout(r, 20));
        assert.equal(fs.readdirSync(cacheDir).length, 0, "failed prefetch persists nothing");
        assert.equal(cache.isCached(ATT.messageId, ATT.mediaID), false, "not cached after a failed prefetch");

        // Lazy path with a now-working fetch still populates the cache.
        mode = "ok";
        const res = await cache.ensureCached(ATT);
        assert.equal(res?.source, "memory", "lazy fetch recovers and returns bytes");
        assert.equal(fs.readdirSync(cacheDir).filter(f => !f.endsWith(".tmp")).length, 1, "lazy path filled the cache");
        assert.equal(cache.isCached(ATT.messageId, ATT.mediaID), true);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("media prefetch logs only safe metadata when fetch errors contain private attachment data", async () => {
    const cacheDir = tmpDir();
    const captured = recordingLogger();
    const privateAttachment: StoredRcsAttachment = {
        messageId: "PRIVATE_MESSAGE_ID_CANARY",
        mediaID: "PRIVATE_MEDIA_ID_CANARY",
        mimeType: "PRIVATE_MIME_CANARY",
        fileName: "PRIVATE_FILENAME_CANARY",
        sizeBytes: 42,
        decryptionKey: "PRIVATE_DECRYPTION_KEY_CANARY"
    };
    let fetchCalls = 0;
    const fetchImpl = (async () => {
        fetchCalls += 1;
        throw privateError();
    }) as unknown as typeof fetch;
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: {
            baseUrl: () => "https://private.example/media?token=url-token-canary",
            secret: "bearer-token-canary"
        },
        lookup: () => privateAttachment,
        fetchImpl,
        logger: captured.logger
    });

    try {
        cache.prefetch(privateAttachment.messageId, privateAttachment.mediaID);
        await waitFor(() => fetchCalls === 1);
        await new Promise<void>(resolve => setImmediate(resolve));

        assert.equal(captured.calls.length, 1);
        assert.equal(captured.calls[0]?.level, "debug");
        assert.equal(captured.calls[0]?.args[0], "rcs media cache: prefetch failed; errno=5");
        assertReviewedLogCalls(captured.calls, [
            privateAttachment.messageId,
            privateAttachment.mediaID,
            privateAttachment.mimeType!,
            privateAttachment.fileName!,
            privateAttachment.decryptionKey!
        ]);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("media timeout logs the reviewed timeout only, never the URL, media id, key, or abort prose", async () => {
    const cacheDir = tmpDir();
    const captured = recordingLogger();
    const mediaID = "PRIVATE_TIMEOUT_MEDIA_ID_CANARY";
    const decryptionKey = "PRIVATE_TIMEOUT_KEY_CANARY";
    const timeoutMs = 20;
    const attachment: StoredRcsAttachment = { ...ATT, mediaID, decryptionKey };
    const fetchImpl = (async (_input: unknown, init?: { signal?: AbortSignal }) =>
        await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
                "abort",
                () => {
                    const error = privateError();
                    error.name = "TimeoutError";
                    reject(error);
                },
                { once: true }
            );
        })) as unknown as typeof fetch;
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: {
            baseUrl: () => "https://private.example/media?token=url-token-canary",
            secret: "bearer-token-canary"
        },
        lookup: () => attachment,
        fetchImpl,
        logger: captured.logger,
        fetchTimeoutMs: timeoutMs
    });

    try {
        assert.equal(await cache.ensureCached(attachment), null);
        assert.deepEqual(captured.calls, [
            {
                level: "warn",
                args: [`rcs media cache: fetch timed out; timeoutMs=${timeoutMs}`]
            }
        ]);
        assertReviewedLogCalls(captured.calls, [mediaID, decryptionKey]);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("media retention logs safe error metadata without arbitrary clock failure prose", () => {
    const cacheDir = tmpDir();
    const captured = recordingLogger();
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => undefined,
        logger: captured.logger,
        now: () => {
            throw privateError();
        }
    });

    try {
        assert.equal(cache.runRetention().failed, true);
        assert.deepEqual(captured.calls, [
            {
                level: "debug",
                args: ["rcs media cache: retention failed; errno=5"]
            }
        ]);
        assertReviewedLogCalls(captured.calls);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("prune evicts oldest files once the cache exceeds its size cap", () => {
    const cacheDir = tmpDir();
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => undefined,
        logger,
        maxBytes: 20,
        maxAgeMs: 10_000,
        now: () => 3000
    });
    try {
        // three 10-byte files with ascending mtimes (a oldest → c newest); total 30 > cap 20.
        for (const [name, t] of [
            ["a", 1000],
            ["b", 2000],
            ["c", 3000]
        ] as const) {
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

test("media retention applies strict age, then count, then byte ceilings", () => {
    const cacheDir = tmpDir();
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => undefined,
        logger,
        maxAgeMs: 1000,
        maxFiles: 3,
        maxBytes: 25,
        now: () => 10_000
    });
    try {
        for (const [name, mtime, size] of [
            ["expired", 8999, 5],
            ["boundary", 9000, 5],
            ["old", 9100, 10],
            ["middle", 9200, 10],
            ["new", 9300, 10]
        ] as const) {
            const file = path.join(cacheDir, name);
            fs.writeFileSync(file, Buffer.alloc(size));
            fs.utimesSync(file, new Date(mtime), new Date(mtime));
        }

        assert.deepEqual(cache.runRetention(), {
            ageRemoved: 1,
            countRemoved: 1,
            byteQuotaRemoved: 1,
            removed: 3,
            bytesFreed: 20,
            unsafeSkipped: 0,
            remainingFiles: 2,
            remainingBytes: 20,
            failed: false
        });
        assert.deepEqual(
            fs.readdirSync(cacheDir).sort(),
            ["middle", "new"],
            "8999 expires; 9000 survives age but loses count; 9100 then loses the byte quota"
        );
        assert.equal(cache.runRetention().removed, 0, "a second pass is deterministic and stable");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test(
    "media retention removes safe files without opening or following links, hardlinks, or FIFOs",
    {
        skip: process.platform === "win32" ? "mkfifo is unavailable on Windows" : false
    },
    () => {
        const cacheDir = tmpDir();
        const targetDir = tmpDir();
        const cache = new RcsMediaCache({
            cacheDir,
            sidecar: fakeSidecar,
            lookup: () => undefined,
            logger,
            maxAgeMs: 10,
            now: () => 100
        });
        const symlinkCanary = path.join(targetDir, "symlink-canary");
        const hardlinkCanary = path.join(targetDir, "hardlink-canary");
        fs.writeFileSync(symlinkCanary, "SYMLINK_UNTOUCHED", { mode: 0o644 });
        fs.writeFileSync(hardlinkCanary, "HARDLINK_UNTOUCHED", { mode: 0o644 });
        fs.symlinkSync(symlinkCanary, path.join(cacheDir, "unsafe-link"));
        fs.linkSync(hardlinkCanary, path.join(cacheDir, "unsafe-hardlink"));
        const fifo = path.join(cacheDir, "unsafe-fifo");
        execFileSync("mkfifo", [fifo]);
        const expired = path.join(cacheDir, "safe-expired");
        fs.writeFileSync(expired, "REMOVE");
        fs.utimesSync(expired, new Date(1), new Date(1));

        try {
            const result = cache.runRetention();
            assert.equal(result.ageRemoved, 1);
            assert.equal(result.unsafeSkipped, 3);
            assert.equal(result.failed, false);
            assert.equal(fs.existsSync(expired), false);
            assert.equal(fs.readFileSync(symlinkCanary, "utf8"), "SYMLINK_UNTOUCHED");
            assert.equal(fs.readFileSync(hardlinkCanary, "utf8"), "HARDLINK_UNTOUCHED");
            assert.equal(fs.statSync(symlinkCanary).mode & 0o777, 0o644);
            assert.equal(fs.statSync(hardlinkCanary).mode & 0o777, 0o644);
            assert.equal(fs.lstatSync(fifo).isFIFO(), true);
        } finally {
            fs.rmSync(cacheDir, { recursive: true, force: true });
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
    }
);

test("media retention contains clock failures and leaves cache data intact", () => {
    const cacheDir = tmpDir();
    const file = path.join(cacheDir, "keep-on-failure");
    fs.writeFileSync(file, "KEEP");
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => undefined,
        logger,
        now: () => Number.NaN
    });
    try {
        assert.equal(cache.runRetention().failed, true);
        assert.equal(fs.readFileSync(file, "utf8"), "KEEP");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("info and clear report the real on-disk cache and leave unrelated directories alone", () => {
    const cacheDir = tmpDir();
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => undefined,
        logger
    });
    try {
        fs.writeFileSync(path.join(cacheDir, "one"), Buffer.alloc(7));
        fs.writeFileSync(path.join(cacheDir, "two"), Buffer.alloc(11));
        fs.writeFileSync(path.join(cacheDir, "unfinished.tmp"), Buffer.alloc(13));
        fs.mkdirSync(path.join(cacheDir, "unrelated-directory"));

        assert.deepEqual(cache.info(), { count: 2, size: 18 }, "temporary writes are not advertised as cached media");
        assert.deepEqual(cache.clear(), {
            removed: 3,
            bytesFreed: 31,
            remaining: { count: 0, size: 0 }
        });
        assert.ok(fs.existsSync(path.join(cacheDir, "unrelated-directory")), "clear never recurses into directories");
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test("explicit media clear flushes its directory and surfaces an unconfirmed durable deletion", () => {
    const cacheDir = tmpDir();
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => undefined,
        logger
    });
    const originalFsync = fs.fsyncSync;
    let fsyncCalls = 0;
    try {
        fs.writeFileSync(path.join(cacheDir, "first-phone-media"), "PRIVATE");
        fs.fsyncSync = fd => {
            fsyncCalls += 1;
            originalFsync(fd);
        };
        assert.deepEqual(cache.clear(), {
            removed: 1,
            bytesFreed: Buffer.byteLength("PRIVATE"),
            remaining: { count: 0, size: 0 }
        });
        assert.equal(fsyncCalls, 1, "clear confirms the media-directory deletion before reporting success");

        fs.writeFileSync(path.join(cacheDir, "second-phone-media"), "PRIVATE");
        fs.fsyncSync = () => {
            fsyncCalls += 1;
            throw new Error("directory flush failed");
        };
        assert.throws(() => cache.clear(), /directory flush failed/);
        assert.equal(fsyncCalls, 2, "a failed durability acknowledgement is not skipped");
    } finally {
        fs.fsyncSync = originalFsync;
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
});

test(
    "explicit media clear removes safe bytes without following symlinks or opening FIFOs",
    {
        skip: process.platform === "win32" ? "mkfifo is unavailable on Windows" : false
    },
    () => {
        const cacheDir = tmpDir();
        const targetDir = tmpDir();
        const cache = new RcsMediaCache({
            cacheDir,
            sidecar: fakeSidecar,
            lookup: () => undefined,
            logger
        });
        const symlinkTarget = path.join(targetDir, "outside-canary");
        const symlink = path.join(cacheDir, "unsafe-link");
        const fifo = path.join(cacheDir, "unsafe-fifo");
        try {
            fs.writeFileSync(path.join(cacheDir, "decrypted-media"), "DECRYPTED_MEDIA_CANARY");
            fs.writeFileSync(symlinkTarget, "OUTSIDE_UNTOUCHED", { mode: 0o644 });
            fs.symlinkSync(symlinkTarget, symlink);
            execFileSync("mkfifo", [fifo]);

            assert.deepEqual(cache.clear(), {
                removed: 1,
                bytesFreed: Buffer.byteLength("DECRYPTED_MEDIA_CANARY"),
                remaining: { count: 0, size: 0 }
            });
            assert.equal(fs.existsSync(path.join(cacheDir, "decrypted-media")), false);
            assert.equal(fs.lstatSync(symlink).isSymbolicLink(), true);
            assert.equal(fs.lstatSync(fifo).isFIFO(), true);
            assert.equal(fs.readFileSync(symlinkTarget, "utf8"), "OUTSIDE_UNTOUCHED");
            assert.equal(fs.statSync(symlinkTarget).mode & 0o777, 0o644);
        } finally {
            fs.rmSync(cacheDir, { recursive: true, force: true });
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
    }
);

test("explicit media clear rejects a hardlink without changing its external inode", () => {
    const cacheDir = tmpDir();
    const targetDir = tmpDir();
    const cache = new RcsMediaCache({
        cacheDir,
        sidecar: fakeSidecar,
        lookup: () => undefined,
        logger
    });
    const target = path.join(targetDir, "outside-hardlink-canary");
    try {
        fs.writeFileSync(target, "HARDLINK_OUTSIDE_UNTOUCHED", { mode: 0o644 });
        fs.linkSync(target, path.join(cacheDir, "unsafe-hardlink"));

        assert.throws(() => cache.clear(), /single-link file/);
        assert.equal(fs.readFileSync(target, "utf8"), "HARDLINK_OUTSIDE_UNTOUCHED");
        assert.equal(fs.statSync(target).mode & 0o777, 0o644);
        assert.equal(fs.statSync(target).nlink, 2);
    } finally {
        fs.rmSync(cacheDir, { recursive: true, force: true });
        fs.rmSync(targetDir, { recursive: true, force: true });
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
        lookup: (messageId, mediaID) =>
            messageId === HANG.messageId && mediaID === HANG.mediaID
                ? HANG
                : messageId === OK.messageId && mediaID === OK.mediaID
                  ? OK
                  : undefined,
        fetchImpl: impl,
        logger,
        maxConcurrentPrefetch: 1,
        fetchTimeoutMs: 50
    });

    try {
        cache.prefetch(HANG.messageId, HANG.mediaID);
        cache.prefetch(OK.messageId, OK.mediaID);

        // THE ASSERTION: the queued-behind download still completes.
        await waitFor(() => cache.isCached(OK.messageId, OK.mediaID), 5000);
        assert.ok(
            cache.isCached(OK.messageId, OK.mediaID),
            "the queued download must run after the wedged one is abandoned"
        );
        assert.ok(!cache.isCached(HANG.messageId, HANG.mediaID), "a timed-out download must not write a partial file");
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
