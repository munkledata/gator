import { test } from "node:test";
import assert from "node:assert/strict";
import {
    numericId,
    statusRank,
    needsSweep,
    backoffMs,
    pageMeetsWatermark,
    orderSweepQueue,
    DEEP_SWEEP_INTERVAL_MS,
    COOLDOWN_AFTER_ATTEMPTS,
    COOLDOWN_MS
} from "../src/rcs/rcsGap";
import type { RcsSyncState } from "../src/rcs/RcsCacheStore";

const NOW = 1_000_000_000;

const state = (over: Partial<RcsSyncState> = {}): RcsSyncState => ({
    convId: "c1",
    phoneId: "p1",
    hwMsgId: 100,
    hwTsMs: 5_000,
    convLatestId: "",
    convTsMs: 0,
    sweptAt: NOW,
    deepSweptAt: NOW,
    attempts: 0,
    nextAttemptAt: 0,
    outcome: "clean",
    lastError: null,
    gapCursor: null,
    ...over
});

const conv = (latestMessageID?: string, lastMessageTimestampMs = 0) => ({
    latestMessageID,
    lastMessageTimestampMs
});

test("numericId accepts only clean non-negative integers", () => {
    assert.equal(numericId("100"), 100);
    assert.equal(numericId("0"), 0);
    assert.equal(numericId(""), 0);
    assert.equal(numericId(undefined), 0);
    assert.equal(numericId(null), 0);
    assert.equal(numericId("12a"), 0);
    assert.equal(numericId("-5"), 0);
    assert.equal(numericId("1.5"), 0);
    assert.equal(numericId(" 12"), 0, "no whitespace coercion — Number(' 12') would be 12");
    assert.equal(numericId("99999999999999999999"), 0, "beyond safe-integer must not silently round");
});

test("statusRank never lets a sweep move a message backward", () => {
    // A sweep re-reads history and the phone may report a STALER view than the live stream
    // already gave us. Without a rank, a page saying "sent" would regress a bubble already
    // "read" and the user would watch read receipts vanish during a recovery.
    assert.ok(statusRank("read") > statusRank("delivered"));
    assert.ok(statusRank("delivered") > statusRank("received"));
    assert.ok(statusRank("received") > statusRank("sent"));
    assert.ok(statusRank("sent") > statusRank("sending"));
    // failed is terminal information about an outgoing message and outranks the ladder.
    assert.ok(statusRank("failed") > statusRank("read"));
    assert.equal(statusRank("nonsense"), 0, "an unknown status ranks below everything");
});

test("needsSweep: a MISSING sync row means never-swept, not a crash and not a skip", () => {
    // THE PROD CASE. Conversations 39 and 208 have a live snippet and zero stored messages, so
    // the Phase-2 seed (derived from rcs_messages GROUP BY conv_id) gave them no row at all.
    // A predicate written as `state.hwMsgId === 0` reads undefined and they stay empty forever.
    const d = needsSweep(conv("500"), undefined, NOW);
    assert.equal(d.sweep, true);
    assert.equal(d.reason, "never-swept");
    assert.equal(d.deep, true, "a never-swept conversation must ignore the watermark");
});

test("needsSweep: hwMsgId 0 is treated identically to a missing row", () => {
    const d = needsSweep(conv("500"), state({ hwMsgId: 0 }), NOW);
    assert.equal(d.sweep, true);
    assert.equal(d.reason, "never-swept");
});

test("needsSweep: the primary gate is the numeric id", () => {
    assert.equal(needsSweep(conv("101"), state({ hwMsgId: 100 }), NOW).reason, "id-ahead");
    assert.equal(needsSweep(conv("100"), state({ hwMsgId: 100 }), NOW).sweep, false, "equal = current");
    assert.equal(needsSweep(conv("99"), state({ hwMsgId: 100 }), NOW).sweep, false, "behind = stale phone view");
    assert.equal(needsSweep(conv("140"), state({ hwMsgId: 100 }), NOW).behind, 40, "behind drives ordering");
});

test("needsSweep: the timestamp fallback fires ONLY when there is no id, and says so", () => {
    // The timestamp is a far weaker signal (prod: id and time order agree on 912 of 4,495
    // adjacent pairs), so this branch must be identifiable in logs — a bridge permanently here
    // is not delivering latestMessageID and the gate is weaker than designed.
    const d = needsSweep(conv(undefined, 9_000), state({ hwTsMs: 5_000 }), NOW);
    assert.equal(d.sweep, true);
    assert.equal(d.reason, "timestamp-ahead");

    assert.equal(needsSweep(conv(undefined, 4_000), state({ hwTsMs: 5_000 }), NOW).sweep, false);

    // With an id present, the timestamp must NOT be consulted even when it disagrees.
    const withId = needsSweep(conv("100", 999_999), state({ hwMsgId: 100, hwTsMs: 5_000 }), NOW);
    assert.equal(withId.sweep, false, "a present id wins outright; the timestamp is not a tiebreak");
});

test("needsSweep: the 24h deep sweep fires even when every currency test says clean", () => {
    // This is the ONLY thing that can find prod's interior holes — ids 15858/15933/15934/15984
    // missing while newer ids in the same range arrived fine. For those conversations
    // latestMessageID matches the watermark exactly, so every gap gate reports "clean".
    const current = state({ hwMsgId: 100, deepSweptAt: NOW - DEEP_SWEEP_INTERVAL_MS - 1 });
    const d = needsSweep(conv("100"), current, NOW);
    assert.equal(d.sweep, true, "a conversation that looks perfectly current must still be re-walked");
    assert.equal(d.reason, "deep-sweep");
    assert.equal(d.deep, true, "the deep sweep ignores the watermark by definition");

    // Just under the interval: no sweep.
    const fresh = state({ hwMsgId: 100, deepSweptAt: NOW - DEEP_SWEEP_INTERVAL_MS + 1000 });
    assert.equal(needsSweep(conv("100"), fresh, NOW).sweep, false);
});

test("needsSweep: forward gaps and unfinished walks outrank overdue maintenance", () => {
    const overdue = state({ deepSweptAt: NOW - DEEP_SWEEP_INTERVAL_MS - 1 });
    assert.equal(needsSweep(conv("200"), overdue, NOW).reason, "id-ahead");
    assert.equal(needsSweep(conv(undefined, 9000), overdue, NOW).reason, "timestamp-ahead");
    const resumed = needsSweep(conv("200"), { ...overdue, hwMsgId: 200, gapCursor: "older" }, NOW);
    assert.equal(resumed.reason, "continuation");
    assert.equal(resumed.deep, false, "the saved watermark predates the walk, so the walk may stop when it reaches it");
});

test("needsSweep: backoff suppresses EVERY reason, including the deep sweep", () => {
    // A failing conversation must not be hammered merely because a day elapsed.
    const backedOff = state({
        hwMsgId: 0,
        deepSweptAt: 0,
        nextAttemptAt: NOW + 60_000
    });
    assert.equal(needsSweep(conv("500"), backedOff, NOW).sweep, false, "backoff outranks never-swept");
    assert.equal(needsSweep(conv("500"), backedOff, NOW + 60_001).sweep, true, "and releases on time");
});

test("backoffMs grows, ceilings, and NEVER signals give-up", () => {
    assert.equal(backoffMs(0), 0);
    assert.equal(backoffMs(1), 30_000);
    assert.equal(backoffMs(2), 60_000);
    assert.ok(backoffMs(5) > backoffMs(4), "monotonic");
    assert.equal(backoffMs(7), 32 * 60_000, "ceilinged below cooldown");
    assert.equal(backoffMs(COOLDOWN_AFTER_ATTEMPTS), COOLDOWN_MS);
    // The structural inverse of setCursor(convId, null, true): every value is finite and every
    // conversation becomes eligible again. There is no attempt count that means "abandon".
    for (let a = 0; a < 100; a += 1) {
        assert.ok(Number.isFinite(backoffMs(a)), `attempt ${a} must stay finite`);
        assert.ok(backoffMs(a) <= COOLDOWN_MS, `attempt ${a} must never exceed the cooldown`);
    }
});

test("pageMeetsWatermark requires BOTH nothing-new AND all-ids-below", () => {
    const page = [{ messageID: "98" }, { messageID: "99" }];

    assert.equal(pageMeetsWatermark(page, 100, 0), true, "read back into ground we hold → stop");

    // Inserted something: the walk must continue even though the ids are below the watermark,
    // because we demonstrably did NOT already have this ground.
    assert.equal(pageMeetsWatermark(page, 100, 1), false);

    // Ids above the watermark: the watermark is merely stale, keep walking.
    assert.equal(pageMeetsWatermark([{ messageID: "150" }], 100, 0), false);

    // An empty page proves nothing about contiguity — end-of-history is a SEPARATE condition
    // (no next cursor), deliberately not conflated with "we caught up".
    assert.equal(pageMeetsWatermark([], 100, 0), false);

    // A non-numeric id cannot be shown to be below the watermark, so it is not evidence of
    // contiguity: err toward sweeping again rather than toward stopping early.
    assert.equal(pageMeetsWatermark([{ messageID: "abc" }], 100, 0), false);
    assert.equal(pageMeetsWatermark([{ messageID: "99" }, { messageID: "abc" }], 100, 0), false);
});

test("orderSweepQueue puts never-swept first, then furthest behind", () => {
    const q = [
        { id: "a", decision: needsSweep(conv("110"), state({ hwMsgId: 100 }), NOW) },
        { id: "b", decision: needsSweep(conv("500"), undefined, NOW) },
        { id: "c", decision: needsSweep(conv("200"), state({ hwMsgId: 100 }), NOW) }
    ];
    assert.deepEqual(
        orderSweepQueue(q).map(x => x.id),
        ["b", "c", "a"],
        "never-swept wins; then the biggest gap"
    );
    // Pure: the input array is not mutated.
    assert.deepEqual(
        q.map(x => x.id),
        ["a", "b", "c"]
    );
});
