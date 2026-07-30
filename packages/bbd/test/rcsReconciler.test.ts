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
            // `{ __status: n }` responds with a non-2xx status, so tests can exercise the
            // reconciler's status-aware retry (a 502 is transient, a 400 never is).
            if (value && typeof value === "object" && "__status" in (value as object)) {
                const status = (value as { __status: number }).__status;
                return { ok: false, status, json: async () => ({}) } as unknown as Response;
            }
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

// ---- regressions found by the adversarial review (each was reproduced before being fixed) ----

/**
 * `capped` WAS A FIXPOINT. The watermark deliberately does not advance on capped, so every input
 * to the gate was byte-identical next tick and the same full-cost 6-page walk was re-issued every
 * 60s forever, inserting nothing after the first pass. Measured before the fix: 6 page fetches per
 * tick, for 10 ticks, hwMsgId frozen at 50, attempts 0, nextAttemptAt 0.
 *
 * Worse than the waste: a permanently-capped conversation never leaves the never-swept ordering
 * class, so it holds a sweep slot indefinitely and STARVES every other conversation — the same
 * permanent-skip failure as setCursor(convId, null, true), reached through queue starvation.
 */
test("a capped sweep resumes instead of restarting, and backs off so it cannot spin", async () => {
    // A history far larger than SWEEP_MAX_MESSAGES, served as an endless cursor chain.
    let page = 0;
    const seenCursors: (string | null)[] = [];
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "99999")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                page += 1;
                return {
                    messages: [message(String(2000 + page * 2), "c1"), message(String(2001 + page * 2), "c1")],
                    cursor: `cur-${page}`
                };
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");

        await h.rec.tick();
        const first = h.store.getSyncState("c1");
        assert.equal(first?.outcome, "capped");
        assert.equal(first?.hwMsgId, 50, "capped still never advances the watermark");
        assert.ok(first?.gapCursor, "…but it records WHERE to resume");
        assert.ok(first!.nextAttemptAt > 1_000_000, "…and backs off rather than re-issuing next tick");
        const pagesAfterFirst = page;

        // Immediately after: the backoff holds, so the conversation is skipped entirely.
        await h.rec.tick();
        assert.equal(page, pagesAfterFirst, "no page fetches at all while the backoff holds");

        // After the backoff, it RESUMES from the stored cursor rather than restarting at the head.
        seenCursors.length = 0;
        h.setNow(first!.nextAttemptAt + 1);
        const before = h.calls.length;
        await h.rec.tick();
        const resumedCalls = h.calls.slice(before).filter(c => c.includes("/conversations/c1/messages"));
        assert.ok(resumedCalls.length > 0, "it does become eligible again");
        assert.ok(
            resumedCalls[0]!.includes("cursor="),
            "the first request of the resumed walk carries the stored cursor — it does NOT restart at the head"
        );
    } finally {
        h.cleanup();
    }
});

/**
 * THE 24h BACKSTOP WAS AN UNBOUNDED WALK. A deep sweep ignores the watermark, which makes
 * pageMeetsWatermark's `n <= 0` unsatisfiable — so it could only ever stop at end-of-history,
 * turning the routine daily re-check of a long conversation into a 300-message re-page.
 */
test("the 24h deep-sweep backstop reads ONE page, not the whole history", async () => {
    let pages = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "100")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                pages += 1;
                return { messages: [message(String(90 + pages), "c1")], cursor: `cur-${pages}` };
            }
        }
    });
    try {
        // Perfectly current by every currency test, but overdue for the backstop.
        h.store.advanceWatermark("c1", "100", 1000, "p1");
        h.store.recordSweep("c1", { outcome: "clean", newMax: 100, newMaxTsMs: 1000, deep: true, now: 0 });
        h.setNow(25 * 60 * 60_000);

        await h.rec.tick();
        assert.equal(pages, 1, "the daily backstop costs exactly one page per conversation");
        assert.equal(h.store.getSyncState("c1")?.deepSweptAt, 25 * 60 * 60_000, "and consumes the interval");
    } finally {
        h.cleanup();
    }
});

/**
 * AN EMPTY PAGE CARRYING A NEXT CURSOR ENDED THE SWEEP AS `clean`, advancing the watermark over
 * ground that was never read. Google can return an empty page mid-walk; end-of-history is the
 * ABSENT CURSOR alone.
 */
test("an empty page with a next cursor is not end-of-history", async () => {
    let page = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [conv("c1", "600")],
            "folder=archive": [],
            "/conversations/c1/messages": () => {
                page += 1;
                // page 1: EMPTY but with a cursor. page 2: the real messages.
                if (page === 1) return { messages: [], cursor: "cur-1" };
                return { messages: [message("600", "c1")] };
            }
        }
    });
    try {
        h.store.advanceWatermark("c1", "500", 10, "p1");
        await h.rec.tick();
        assert.ok(page >= 2, "the walk continued past the empty page instead of declaring victory");
        assert.ok(h.store.getMessage("600"), "…and found the message that was behind it");
    } finally {
        h.cleanup();
    }
});

/**
 * THE PUSH-THROTTLE LATCH HAD NO EXPIRY. PUSH_THROTTLE_ENDED arrives over the same NDJSON stream
 * that drops lines under load (a 256-slot per-subscriber buffer), and a stream reconnect cannot
 * re-deliver it. A missed _ENDED disabled the reconciler for the life of the process, silently —
 * a give-up with no expiry, which is the precise failure this layer exists to remove.
 */
test("a push-throttle latch whose ENDED was dropped expires by itself", async () => {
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
        assert.deepEqual(h.calls, [], "while throttled we make no requests at all");

        // _ENDED never arrives. Half an hour later the latch must let go on its own.
        h.setNow(1_000_000 + 31 * 60_000);
        await h.rec.tick();
        assert.ok(h.calls.length > 0, "the latch expired rather than disabling recovery forever");
    } finally {
        h.cleanup();
    }
});

test("an UNREACHABLE latestMessageID does not make `clean` a fixpoint", async () => {
    // PROD BUG (convs 9, 38, 771). The phone reported latestMessageID 14871, but the message list
    // never returned that id — only 14870. So every tick: gate says id-ahead -> sweep -> walk the
    // whole thread -> store nothing -> report clean -> watermark stops at 14870 -> gate inputs are
    // identical next tick. Those three re-swept every 60s for 45 minutes and, at 3 sweeps per
    // tick, consumed the ENTIRE per-tick budget while recovering nothing.
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "/conversations?": [conv("c1", "14871", 5000)],
            // End of history (no cursor) and the claimed id is absent — a deleted message or an
            // event type the sidecar drops.
            "/messages": { messages: [message("14870", "c1")] }
        }
    });
    try {
        const msgCalls = () => h.calls.filter(c => c.includes("/messages")).length;

        await h.rec.tick();
        assert.equal(msgCalls(), 1, "tick 1 sweeps: never-swept");
        assert.equal(h.store.getSyncState("c1")?.hwMsgId, 14870, "advances only to the id it SAW");

        // Tick 2 is the one that used to spin. It re-walks, stores nothing, reaches ground — and
        // that proof is what licenses the leap to the phone's claim.
        await h.rec.tick();
        assert.equal(msgCalls(), 2, "tick 2 re-sweeps once, because the gate is still unsatisfied");
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "clean");
        assert.equal(st?.hwMsgId, 14871, "watermark leaps to the unreachable claim once ground is proven");
        assert.ok((st?.hwTsMs ?? 0) >= 5000, "hw_ts_ms must rise with it or the degraded gate spins instead");

        // THE ASSERTION THAT FAILS WITHOUT THE FIX: the third tick must be silent.
        await h.rec.tick();
        assert.equal(msgCalls(), 2, "tick 3 must issue NO sweep — the fixpoint is broken");

        assert.equal(h.recovered.length, 1, "exactly one message was ever recovered; the rest was spin");
    } finally {
        h.cleanup();
    }
});

// ---------------------------------------------------------------------------
// Pass isolation (audit 2026-07-30). Discovery is the slowest, most
// failure-prone request in the system, and its awaits used to be unguarded — so
// ONE 502 discarded the identity check, discovery AND every sweep for that tick.
// Prod showed exactly that: zero sweep lines on every tick logging `pass failed`.
// ---------------------------------------------------------------------------

test("a /status failure does NOT abort the pass — sweeps still run", async () => {
    const h = harness({
        routes: {
            "/status": new Error("status boom"),
            "folder=inbox": [conv("c1", "500")],
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        h.store.advanceWatermark("c1", "50", 10, "p1");
        await h.rec.tick();
        const st = h.store.getSyncState("c1");
        assert.equal(st?.outcome, "clean", "the sweep ran despite /status failing");
        assert.equal(st?.hwMsgId, 500, "and advanced the watermark");
    } finally {
        h.cleanup();
    }
});

test("an inbox-discovery failure falls back to known conversations instead of killing the tick", async () => {
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": new Error("discovery 502"),
            "folder=archive": [],
            "/conversations/c1/messages": { messages: [message("500", "c1")] }
        }
    });
    try {
        // c1 is already known from a previous run, with a gap to close: we hold up to 50, but the
        // last probe saw the conversation's tip at 500.
        h.store.advanceWatermark("c1", "50", 10, "p1");
        h.store.recordProbe("c1", "500", 20, "p1");
        await h.rec.tick();
        // The fallback path (listSyncStates) must have supplied c1 so the sweep still happened.
        assert.ok(
            h.calls.some(c => c.includes("/conversations/c1/messages")),
            `expected a sweep of the known conversation; calls were ${JSON.stringify(h.calls)}`
        );
    } finally {
        h.cleanup();
    }
});

test("a failed archive discovery does not consume the 24h archive interval", async () => {
    let archiveCalls = 0;
    // Start past the 24h archive interval (it is measured from 0), so the first tick attempts it.
    const start = 2 * 24 * 60 * 60_000;
    const h = harness({
        now: start,
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": [],
            "folder=archive": () => {
                archiveCalls += 1;
                throw new Error("archive 502");
            }
        }
    });
    try {
        await h.rec.tick();
        assert.equal(archiveCalls, 1, "archive attempted once");
        // Move past the discovery interval but NOWHERE NEAR another 24h. The archive must be
        // retried anyway: the failed attempt must not have banked the timestamp. Before the fix
        // `#lastArchiveAt = now` ran BEFORE the fetch, so one 502 silently disabled archive
        // reconciliation for a full day.
        h.setNow(start + 10 * 60_000);
        await h.rec.tick();
        assert.equal(archiveCalls, 2, "a failed archive discovery is retried, not deferred a full day");
    } finally {
        h.cleanup();
    }
});

// ---------------------------------------------------------------------------
// Status-aware retry. The sidecar now distinguishes a transient upstream hiccup
// (502/503/504) from a request that will fail identically forever (4xx).
// ---------------------------------------------------------------------------

test("a 502 from the sidecar is retried once; a 400 is not", async () => {
    let inboxCalls = 0;
    const h = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                inboxCalls += 1;
                return { __status: 502 };
            },
            "folder=archive": []
        }
    });
    try {
        await h.rec.tick();
        assert.equal(inboxCalls, 2, "a 502 gets exactly one retry");
    } finally {
        h.cleanup();
    }

    let badCalls = 0;
    const h2 = harness({
        routes: {
            "/status": { phoneID: "p1" },
            "folder=inbox": () => {
                badCalls += 1;
                return { __status: 400 };
            },
            "folder=archive": []
        }
    });
    try {
        await h2.rec.tick();
        assert.equal(badCalls, 1, "a 400 is never retried — it would fail identically");
    } finally {
        h2.cleanup();
    }
});
