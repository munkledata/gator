import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RcsReconciler, type RcsReconcilerDeps } from "../src/rcs/RcsReconciler";
import { RcsCacheStore } from "../src/rcs/RcsCacheStore";
import { createConsoleLogger } from "../src/core/logger";
import type { RcsSidecarMessage } from "../src/rcs/rcsTypes";

const silent = createConsoleLogger("t", { level: "fatal" });

const conv = (id: string, latestMessageID?: string, ts = 1000) => ({
    conversationID: id,
    type: "RCS",
    name: id,
    participants: ["+1555"],
    isGroup: false,
    lastMessageSnippet: "hi",
    lastMessageTimestampMs: ts,
    unread: false,
    ...(latestMessageID === undefined ? {} : { latestMessageID })
});

const message = (id: string, convId: string, over: Partial<RcsSidecarMessage> = {}): RcsSidecarMessage => ({
    messageID: id,
    conversationID: convId,
    sender: "+1555",
    senderIsMe: false,
    text: `body ${id}`,
    timestampMs: Number(id) * 10,
    type: "RCS",
    status: "received",
    statusRaw: "INCOMING_COMPLETE",
    isOld: false,
    attachments: [],
    reactions: [],
    ...over
});

interface Harness {
    store: RcsCacheStore;
    rec: RcsReconciler;
    calls: string[];
    recovered: { id: string; isNew: boolean }[];
    cleanup: () => void;
    setNow: (n: number) => void;
}

/**
 * Build a reconciler over a real temp-file store and a fake sidecar. `routes` maps a URL
 * SUBSTRING to the JSON it answers with (or a thrower / hanger).
 */
function harness(opts: {
    routes: Record<string, unknown | (() => unknown)>;
    reconcileEnabled?: boolean;
    enabled?: boolean;
    running?: boolean;
    now?: number;
}): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-rcs-rec-"));
    const store = new RcsCacheStore(path.join(dir, "rcs.db"));
    const calls: string[] = [];
    const recovered: { id: string; isNew: boolean }[] = [];
    let now = opts.now ?? 1_000_000;

    const fetchImpl = (async (url: unknown, init?: { signal?: AbortSignal }) => {
        const u = String(url);
        calls.push(u.replace("http://sidecar", ""));
        assert.ok(init?.signal instanceof AbortSignal, `every reconciler request must be bounded: ${u}`);
        for (const [frag, body] of Object.entries(opts.routes)) {
            if (!u.includes(frag)) continue;
            const value = typeof body === "function" ? (body as () => unknown)() : body;
            if (value instanceof Error) throw value;
            if (value === "HANG") {
                return await new Promise<Response>((_res, rej) => {
                    init?.signal?.addEventListener("abort", () => {
                        const e = new Error("aborted");
                        e.name = "TimeoutError";
                        rej(e);
                    });
                });
            }
            return { ok: true, status: 200, json: async () => value } as unknown as Response;
        }
        return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;

    const deps: RcsReconcilerDeps = {
        source: { baseUrl: () => "http://sidecar", secret: "s", isRunning: () => opts.running ?? true },
        cache: store,
        logger: silent,
        enabled: () => opts.enabled ?? true,
        reconcileEnabled: () => opts.reconcileEnabled ?? true,
        fetchImpl,
        now: () => now,
        requestTimeoutMs: 50,
        onRecovered: (m, isNew) => recovered.push({ id: m.messageID, isNew })
    };
    return {
        store,
        rec: new RcsReconciler(deps),
        calls,
        recovered,
        setNow: (n: number) => {
            now = n;
        },
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
    };
}

test("the reconciler does NOTHING while its flag is off", async () => {
    const h = harness({ routes: { "/status": { phoneID: "p1" } }, reconcileEnabled: false });
    try {
        await h.rec.tick();
        assert.deepEqual(h.calls, [], "flag off must mean zero sidecar traffic — this is the rollback path");
    } finally {
        h.cleanup();
    }
});

test("the reconciler does nothing while rcs is disabled or the sidecar is down", async () => {
    for (const opts of [{ enabled: false }, { running: false }]) {
        const h = harness({ routes: { "/status": { phoneID: "p1" } }, ...opts });
        try {
            await h.rec.tick();
            assert.deepEqual(h.calls, []);
        } finally {
            h.cleanup();
        }
    }
});

test("THE ACCEPTANCE CASE: a conversation with a live snippet and zero stored messages is recovered", async () => {
    // This is prod's conversations 39 and 208 exactly — they have no rcs_sync_state row at all,
    // so a gate written as `state.hwMsgId === 0` would read undefined and skip them forever.
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("39", "749")],
            "folder=archive": [],
            "/conversations/39/messages": { messages: [message("748", "39"), message("749", "39")] }
        }
    });
    try {
        assert.equal(h.store.countMessages("39"), 0, "starts empty, like prod");
        await h.rec.tick();
        assert.equal(h.store.countMessages("39"), 2, "the empty conversation is populated");
        assert.equal(h.store.getMessage("749")?.text, "body 749");
        assert.deepEqual(
            h.recovered.map(r => r.id).sort(),
            ["748", "749"],
            "and each recovered message is fanned out"
        );
        const st = h.store.getSyncState("39");
        assert.equal(st?.outcome, "clean");
        assert.equal(st?.hwMsgId, 749, "the watermark now reflects what we actually hold");
    } finally {
        h.cleanup();
    }
});

test("a conversation whose latestMessageID matches the watermark is NOT swept", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "100")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [] }
        }
    });
    try {
        h.store.advanceWatermark("c1", "100", 1000, "p1");
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, now: 1_000_000, deep: true });
        await h.rec.tick();
        assert.equal(
            h.calls.some(c => c.includes("/conversations/c1/messages")),
            false,
            "a current conversation costs zero phone round-trips"
        );
    } finally {
        h.cleanup();
    }
});

test("a CAPPED sweep does not advance the watermark", async () => {
    // The core safety property: only a sweep that proved contiguity may move the mark. A capped
    // walk read a lot and proved nothing, so the next sweep must re-cover the same ground.
    let page = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "9999")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                page += 1;
                // Always new messages, always a next cursor → the walk can never reach a stop
                // condition and must hit the page cap.
                return {
                    messages: [message(String(1000 + page * 2), "c1"), message(String(1001 + page * 2), "c1")],
                    cursor: `cur-${page}`
                };
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "capped");
        assert.equal(st?.hwMsgId, 50, "a capped sweep must leave the watermark exactly where it was");
        assert.ok(h.store.countMessages("c1") > 0, "…while still keeping every message it did recover");
    } finally {
        h.cleanup();
    }
});

test("a failing sweep backs off, records the error, and stays retryable forever", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": new Error("phone offline")
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "error");
        assert.equal(st?.attempts, 1);
        assert.ok((st?.lastError ?? "").includes("phone offline"));
        assert.ok(st!.nextAttemptAt > 1_000_000, "backoff is set");
        assert.equal(st?.hwMsgId, 50, "a failed sweep must not advance the watermark either");

        // Still inside the backoff window: skipped, not retried.
        const before = h.calls.length;
        await h.rec.tick();
        assert.equal(
            h.calls.slice(before).some(c => c.includes("/conversations/c1/messages")),
            false,
            "backoff is honoured"
        );

        // …and it becomes eligible again. There is no terminal state — the whole point.
        h.setNow(st!.nextAttemptAt + 1);
        const before2 = h.calls.length;
        await h.rec.tick();
        assert.ok(
            h.calls.slice(before2).some(c => c.includes("/conversations/c1/messages")),
            "after the backoff it is retried — nothing here is ever permanently given up on"
        );
    } finally {
        h.cleanup();
    }
});

test("a wedged page aborts and does not stall the reconciler forever", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": "HANG"
        }
    });
    try {
        const t0 = Date.now();
        await h.rec.tick();
        assert.ok(Date.now() - t0 < 5000, "the tick returned rather than hanging");
        assert.equal(h.store.getSyncState("c1")?.outcome, "error");
        assert.equal(h.rec.sweeping, false, "the sweep lock is released, so later ticks still run");
    } finally {
        h.cleanup();
    }
});

test("a changed phone identity resets every watermark", async () => {
    // A re-pair gives a whole new message-id space. Keeping the old high numbers would suppress
    // sweeps for every conversation under a stale, meaningless watermark.
    let phone = "p1";
    const h = harness({
        routes: {
            "/status": () => ({ phoneID: phone }),
            "folder=inbox": [],
            "folder=archive": []
        }
    });
    try {
        h.store.advanceWatermark("c1", "900", 10, "p1");
        await h.rec.tick(); // learns p1
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 900, "same phone: watermark stands");

        phone = "p2"; // re-paired
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.hwMsgId, 0, "a new phone resets the watermark rather than comparing incomparable ids");
        assert.equal(st?.phoneId, "p2");
    } finally {
        h.cleanup();
    }
});

test("push throttling is a hard stop, not a backoff", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        h.rec.setThrottled(true);
        await h.rec.tick();
        assert.deepEqual(h.calls, [], "while Google is throttling us we make zero requests");

        h.rec.setThrottled(false);
        await h.rec.tick();
        assert.ok(h.calls.length > 0, "and resume cleanly afterwards");
    } finally {
        h.cleanup();
    }
});

test("a sweep never regresses a message the live stream already advanced", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": {
                messages: [message("500", "c1", { status: "sent", statusRaw: "OUTGOING_COMPLETE" })]
            }
        }
    });
    try {
        // The live stream already told us this was read.
        h.store.upsertMessage(message("500", "c1", { status: "read", statusRaw: "OUTGOING_DISPLAYED" }));
        h.store.advanceWatermark("c1", "400", 10, "p1");
        await h.rec.tick();
        assert.equal(
            h.store.getMessage("500")?.status,
            "read",
            "a recovery must never make a read receipt disappear"
        );
    } finally {
        h.cleanup();
    }
});

test("overlapping ticks cannot run concurrently", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const h = harness({
        routes: {
            "/status": () => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                inFlight -= 1;
                return { phoneID: "p1" };
            },
            "folder=inbox": [],
            "folder=archive": []
        }
    });
    try {
        await Promise.all([h.rec.tick(), h.rec.tick(), h.rec.tick()]);
        assert.equal(maxInFlight, 1, "the #sweeping lock serialises passes");
    } finally {
        h.cleanup();
    }
});

test("a sweep never resurrects a deleted message", async () => {
    // libgm's MESSAGE_DELETED (status 300) falls into shortStatus's `>= 100 -> received` bucket,
    // so a tombstone arrives looking like an ordinary received message with empty text. The phone
    // re-emits tombstones during a resync; inserting one we never had would materialise a blank
    // bubble as the visible result of a "recovery".
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "600")],
            "folder=archive": [],
            "/conversations/c1/messages": {
                messages: [
                    message("599", "c1", { statusRaw: "MESSAGE_DELETED", text: "" }),
                    message("600", "c1")
                ]
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "500", 10, "p1");
        await h.rec.tick();
        assert.equal(h.store.getMessage("599"), undefined, "the tombstone must NOT be stored");
        assert.ok(h.store.getMessage("600"), "…while the real message beside it still is");
        assert.deepEqual(h.recovered.map(r => r.id), ["600"], "and only the real one is fanned out");
    } finally {
        h.cleanup();
    }
});
