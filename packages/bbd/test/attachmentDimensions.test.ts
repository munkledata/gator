import { test } from "node:test";
import assert from "node:assert/strict";
import {
    ATTACHMENT_DIMENSION_HYDRATION_TIMEOUT_MS,
    AttachmentDimensionService
} from "../src/data/imessage/attachmentDimensions";
import { serializeMessage } from "../src/serialize/messageSerializer";

/** Fake file resolver + dimension reader that record their calls, so we can assert caching/gating. */
function fakes() {
    const resolveCalls: string[] = [];
    const dimCalls: string[] = [];
    const files: Record<string, { width: number; height: number } | null> = {};
    const resolver = {
        resolve(guid: string) {
            resolveCalls.push(guid);
            return guid in files ? { path: `/att/${guid}`, mimeType: "image/jpeg" } : null;
        }
    };
    const reader = {
        async dimensions(filePath: string) {
            const guid = filePath.split("/").pop()!;
            dimCalls.push(guid);
            return files[guid] ?? null;
        }
    };
    return { resolver, reader, files, resolveCalls, dimCalls };
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

test("resolves image dimensions and never touches non-image attachments", async () => {
    const f = fakes();
    f.files["a"] = { width: 100, height: 200 };
    const svc = new AttachmentDimensionService(f.resolver, f.reader);
    const out = await svc.dimensionsFor([
        { guid: "a", mime_type: "image/jpeg" },
        { guid: "b", mime_type: "video/mp4" }, // not an image → never resolved
        { guid: "c", mime_type: "image/png" } // image but no file → absent from result
    ]);
    assert.deepEqual(out.get("a"), { width: 100, height: 200 });
    assert.equal(out.has("b"), false);
    assert.equal(out.has("c"), false);
    assert.deepEqual(f.resolveCalls.sort(), ["a", "c"]); // only image guids resolved, never "b"
});

test("retries missing files while keeping positive dimensions cached", async () => {
    const f = fakes();
    f.files["a"] = { width: 10, height: 20 };
    const svc = new AttachmentDimensionService(f.resolver, f.reader);
    const rows = [
        { guid: "a", mime_type: "image/jpeg" },
        { guid: "z", mime_type: "image/jpeg" } // image, but its file has not arrived yet
    ];
    const first = await svc.dimensionsFor(rows);
    assert.deepEqual(first.get("a"), { width: 10, height: 20 });
    assert.equal(first.has("z"), false);

    f.files["z"] = { width: 30, height: 40 };
    const second = await svc.dimensionsFor(rows);
    assert.deepEqual(second.get("a"), { width: 10, height: 20 });
    assert.deepEqual(second.get("z"), { width: 30, height: 40 });

    const third = await svc.dimensionsFor(rows);
    assert.deepEqual(third.get("z"), { width: 30, height: 40 });
    assert.equal(f.resolveCalls.filter(guid => guid === "a").length, 1);
    assert.equal(f.resolveCalls.filter(guid => guid === "z").length, 2);
    assert.equal(f.dimCalls.filter(guid => guid === "a").length, 1);
    assert.equal(f.dimCalls.filter(guid => guid === "z").length, 1);
});

test("bounds positive dimensions with least-recently-used eviction", async () => {
    const f = fakes();
    f.files["a"] = { width: 10, height: 20 };
    f.files["b"] = { width: 30, height: 40 };
    f.files["c"] = { width: 50, height: 60 };
    const svc = new AttachmentDimensionService(f.resolver, f.reader, { maxCacheEntries: 2 });
    const row = (guid: string) => [{ guid, mime_type: "image/jpeg" }];

    await svc.dimensionsFor([...row("a"), ...row("b")]);
    await svc.dimensionsFor(row("a")); // refresh a, making b the least recently used entry
    await svc.dimensionsFor(row("c")); // evict b
    await svc.dimensionsFor([...row("a"), ...row("b")]);

    assert.equal(f.dimCalls.filter(guid => guid === "a").length, 1, "a remains hot in the cache");
    assert.equal(f.dimCalls.filter(guid => guid === "b").length, 2, "the oldest entry is re-read after eviction");
    assert.equal(f.dimCalls.filter(guid => guid === "c").length, 1);
});

test("overlapping calls share one successful lookup and later calls use its positive cache", async () => {
    const read = deferred<{ width: number; height: number } | null>();
    const readStarted = deferred<void>();
    let resolveCalls = 0;
    let readCalls = 0;
    const svc = new AttachmentDimensionService(
        {
            resolve(guid) {
                resolveCalls += 1;
                return { path: `/att/${guid}`, mimeType: "image/jpeg" };
            }
        },
        {
            dimensions() {
                readCalls += 1;
                readStarted.resolve();
                return read.promise;
            }
        }
    );
    const rows = [{ guid: "a", mime_type: "image/jpeg" }];

    const first = svc.dimensionsFor(rows);
    const second = svc.dimensionsFor(rows);
    await readStarted.promise;
    assert.equal(resolveCalls, 1);
    assert.equal(readCalls, 1);

    read.resolve({ width: 80, height: 60 });
    assert.deepEqual((await first).get("a"), { width: 80, height: 60 });
    assert.deepEqual((await second).get("a"), { width: 80, height: 60 });
    assert.deepEqual((await svc.dimensionsFor(rows)).get("a"), { width: 80, height: 60 });
    assert.equal(resolveCalls, 1);
    assert.equal(readCalls, 1);
});

test("a caller deadline releases its wait while retries join the physical read and late success fills the cache", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const read = deferred<{ width: number; height: number } | null>();
    const readStarted = deferred<void>();
    let resolveCalls = 0;
    let readCalls = 0;
    const svc = new AttachmentDimensionService(
        {
            resolve(guid) {
                resolveCalls += 1;
                return { path: `/att/${guid}`, mimeType: "image/jpeg" };
            }
        },
        {
            dimensions() {
                readCalls += 1;
                readStarted.resolve();
                return read.promise;
            }
        }
    );
    const rows = [{ guid: "slow", mime_type: "image/png" }];

    const first = svc.dimensionsFor(rows);
    let firstSettled = false;
    void first.then(() => {
        firstSettled = true;
    });
    await readStarted.promise;

    t.mock.timers.tick(ATTACHMENT_DIMENSION_HYDRATION_TIMEOUT_MS - 1);
    await Promise.resolve();
    assert.equal(firstSettled, false);
    t.mock.timers.tick(1);
    const firstResult = await first;
    assert.equal(firstResult.has("slow"), false);

    const retry = svc.dimensionsFor(rows);
    assert.equal(resolveCalls, 1);
    assert.equal(readCalls, 1, "the retry joins the exact pending GUID instead of reopening the reader");

    read.resolve({ width: 80, height: 60 });
    assert.deepEqual((await retry).get("slow"), { width: 80, height: 60 });
    assert.equal(firstResult.has("slow"), false, "the timed-out caller's returned map remains stable");
    assert.deepEqual((await svc.dimensionsFor(rows)).get("slow"), { width: 80, height: 60 });
    assert.equal(resolveCalls, 1);
    assert.equal(readCalls, 1);
});

test("overlapping null lookups are shared once and a later call can recover", async () => {
    const firstRead = deferred<{ width: number; height: number } | null>();
    const firstReadStarted = deferred<void>();
    let resolveCalls = 0;
    let readCalls = 0;
    const svc = new AttachmentDimensionService(
        {
            resolve(guid) {
                resolveCalls += 1;
                return { path: `/att/${guid}`, mimeType: "image/jpeg" };
            }
        },
        {
            dimensions() {
                readCalls += 1;
                if (readCalls === 1) {
                    firstReadStarted.resolve();
                    return firstRead.promise;
                }
                return Promise.resolve({ width: 30, height: 40 });
            }
        }
    );
    const rows = [{ guid: "late", mime_type: "image/png" }];

    const first = svc.dimensionsFor(rows);
    const second = svc.dimensionsFor(rows);
    await firstReadStarted.promise;
    firstRead.resolve(null);
    assert.equal((await first).has("late"), false);
    assert.equal((await second).has("late"), false);
    assert.equal(resolveCalls, 1);
    assert.equal(readCalls, 1);

    assert.deepEqual((await svc.dimensionsFor(rows)).get("late"), { width: 30, height: 40 });
    assert.deepEqual((await svc.dimensionsFor(rows)).get("late"), { width: 30, height: 40 });
    assert.equal(resolveCalls, 2);
    assert.equal(readCalls, 2);
});

test("overlapping lookup failures share one rejection and release the GUID for retry", async () => {
    const firstRead = deferred<{ width: number; height: number } | null>();
    const firstReadStarted = deferred<void>();
    const failure = new Error("dimension read failed");
    let resolveCalls = 0;
    let readCalls = 0;
    const svc = new AttachmentDimensionService(
        {
            resolve(guid) {
                resolveCalls += 1;
                return { path: `/att/${guid}`, mimeType: "image/jpeg" };
            }
        },
        {
            dimensions() {
                readCalls += 1;
                if (readCalls === 1) {
                    firstReadStarted.resolve();
                    return firstRead.promise;
                }
                return Promise.resolve({ width: 12, height: 34 });
            }
        }
    );
    const rows = [{ guid: "retry", mime_type: "image/gif" }];

    const first = svc.dimensionsFor(rows);
    const second = svc.dimensionsFor(rows);
    await firstReadStarted.promise;
    firstRead.reject(failure);
    const outcomes = await Promise.allSettled([first, second]);
    assert.deepEqual(outcomes.map(outcome => outcome.status), ["rejected", "rejected"]);
    for (const outcome of outcomes) {
        if (outcome.status === "rejected") assert.equal(outcome.reason, failure);
    }
    assert.equal(resolveCalls, 1);
    assert.equal(readCalls, 1);

    assert.deepEqual((await svc.dimensionsFor(rows)).get("retry"), { width: 12, height: 34 });
    assert.equal(resolveCalls, 2);
    assert.equal(readCalls, 2);
});

test("different GUIDs remain independently readable while one lookup is pending", async () => {
    const reads = new Map([
        ["a", deferred<{ width: number; height: number } | null>()],
        ["b", deferred<{ width: number; height: number } | null>()]
    ]);
    const bothStarted = deferred<void>();
    const readCalls: string[] = [];
    const svc = new AttachmentDimensionService(
        {
            resolve(guid) {
                return { path: `/att/${guid}`, mimeType: "image/jpeg" };
            }
        },
        {
            dimensions(filePath) {
                const guid = filePath.split("/").pop()!;
                readCalls.push(guid);
                if (readCalls.length === 2) bothStarted.resolve();
                return reads.get(guid)!.promise;
            }
        }
    );

    const first = svc.dimensionsFor([{ guid: "a", mime_type: "image/jpeg" }]);
    const second = svc.dimensionsFor([{ guid: "b", mime_type: "image/jpeg" }]);
    await bothStarted.promise;
    assert.deepEqual(readCalls.sort(), ["a", "b"]);

    reads.get("b")!.resolve({ width: 2, height: 3 });
    assert.deepEqual((await second).get("b"), { width: 2, height: 3 });
    reads.get("a")!.resolve({ width: 4, height: 5 });
    assert.deepEqual((await first).get("a"), { width: 4, height: 5 });
});

test("a queued miss rechecks the positive cache before starting its lookup", async () => {
    const blocker = deferred<{ width: number; height: number } | null>();
    const blockerStarted = deferred<void>();
    const readCalls: string[] = [];
    const svc = new AttachmentDimensionService(
        {
            resolve(guid) {
                return { path: `/att/${guid}`, mimeType: "image/jpeg" };
            }
        },
        {
            dimensions(filePath) {
                const guid = filePath.split("/").pop()!;
                readCalls.push(guid);
                if (guid === "blocker") {
                    blockerStarted.resolve();
                    return blocker.promise;
                }
                return Promise.resolve({ width: 8, height: 9 });
            }
        },
        { concurrency: 1 }
    );
    const first = svc.dimensionsFor([
        { guid: "blocker", mime_type: "image/jpeg" },
        { guid: "shared", mime_type: "image/jpeg" }
    ]);
    await blockerStarted.promise;

    const second = await svc.dimensionsFor([{ guid: "shared", mime_type: "image/jpeg" }]);
    assert.deepEqual(second.get("shared"), { width: 8, height: 9 });
    assert.deepEqual(readCalls, ["blocker", "shared"]);

    blocker.resolve({ width: 1, height: 2 });
    const firstResult = await first;
    assert.deepEqual(firstResult.get("blocker"), { width: 1, height: 2 });
    assert.deepEqual(firstResult.get("shared"), { width: 8, height: 9 });
    assert.deepEqual(readCalls, ["blocker", "shared"]);
});

test("dedups duplicate guids within a single page", async () => {
    const f = fakes();
    f.files["a"] = { width: 5, height: 6 };
    const svc = new AttachmentDimensionService(f.resolver, f.reader);
    const out = await svc.dimensionsFor([
        { guid: "a", mime_type: "image/jpeg" },
        { guid: "a", mime_type: "image/jpeg" }
    ]);
    assert.deepEqual(out.get("a"), { width: 5, height: 6 });
    assert.equal(f.resolveCalls.length, 1);
});

test("serializeMessage applies per-attachment dimensions from the extra map", () => {
    const dims = new Map([["att-9", { width: 32, height: 64 }]]);
    const msg = serializeMessage(
        { guid: "m1" },
        { attachments: [{ guid: "att-9", mime_type: "image/png" }], attachmentDimensions: dims }
    );
    assert.equal(msg.attachments?.[0]?.width, 32);
    assert.equal(msg.attachments?.[0]?.height, 64);
    // An attachment absent from the map serializes with null dimensions.
    const msg2 = serializeMessage({ guid: "m2" }, { attachments: [{ guid: "other", mime_type: "image/png" }], attachmentDimensions: dims });
    assert.equal(msg2.attachments?.[0]?.width, null);
    assert.equal(msg2.attachments?.[0]?.height, null);
});
