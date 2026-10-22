import { test } from "node:test";
import assert from "node:assert/strict";
import {
    RCS_LIVE_FRAME_REFUSALS,
    RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS,
    RcsOwnFrameDiagnostics,
    ownFrameTmpIdShape,
    rcsTmpIdShape,
    rcsOwnFrameSendCounters,
    recordStoredOwnFrame,
    type RcsOwnFrameCacheReads,
    type RcsOwnFrameDiagnosticsOptions
} from "../src/rcs/rcsOwnFrameDiagnostics";
import { createRcsAttemptCorrelation, parseRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";

const HOUR = RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS;
const OWN = { senderIsMe: true, tmpID: undefined };
const OTHERS = { senderIsMe: false, tmpID: undefined };

function clocked(
    start = 1_000_000,
    options: Omit<RcsOwnFrameDiagnosticsOptions, "now"> = {}
): { diagnostics: RcsOwnFrameDiagnostics; advance: (ms: number) => void } {
    let now = start;
    return {
        diagnostics: new RcsOwnFrameDiagnostics({ now: () => now, ...options }),
        advance: ms => {
            now += ms;
        }
    };
}

test("the window is one hour, and the armed line says so", () => {
    assert.equal(HOUR, 60 * 60_000);
    assert.equal(new RcsOwnFrameDiagnostics().armedLine(), "rcs-diagnostic: own message frames armed; window=60m");
});

test("tmpID shapes name what came back without keeping it", () => {
    const envelope = createRcsAttemptCorrelation("temp-1", "11111111-1111-4111-8111-111111111111", 1).wireTmpId;
    let asked = 0;
    const minted = (answer: boolean) => () => {
        asked += 1;
        return answer;
    };
    assert.equal(rcsTmpIdShape(undefined, undefined, minted(true)), "none");
    assert.equal(rcsTmpIdShape("", undefined, minted(true)), "none");
    assert.equal(rcsTmpIdShape("tmp_000000000001", envelope, minted(false)), "short-resolved");
    assert.equal(rcsTmpIdShape(envelope, envelope, minted(true)), "envelope");
    assert.equal(rcsTmpIdShape("temp-legacy", "temp-legacy", minted(true)), "other");
    assert.equal(asked, 0, "the second lookup happens only for a short id that did not resolve");
    assert.equal(rcsTmpIdShape("tmp_000000000001", undefined, minted(true)), "short-minted-unmatched");
    assert.equal(rcsTmpIdShape("tmp_000000000001", undefined, minted(false)), "short-foreign");
    assert.equal(asked, 2);
});

test("nothing is reported before the window ends, or for a window with nothing worth writing", () => {
    const { diagnostics, advance } = clocked();
    diagnostics.recordOwnFrame("live", { shape: "none", isOld: false, linked: false });
    advance(HOUR - 1);
    assert.equal(diagnostics.takeSummary(), undefined, "not before the hour");

    const quiet = clocked();
    quiet.advance(2 * HOUR);
    assert.equal(quiet.diagnostics.takeSummary(), undefined, "a quiet window writes nothing");

    const others = clocked();
    others.diagnostics.recordRefusedLiveFrame("status", OTHERS);
    others.diagnostics.recordRefusedLiveFrame("identity", OTHERS);
    others.advance(HOUR);
    assert.equal(others.diagnostics.takeSummary(), undefined, "only other people's refused frames write nothing");
});

test("one summary per window counts own frames by source and shape, and refused frames all and ours", () => {
    let minted = 4;
    let fallbacks = 1;
    const { diagnostics, advance } = clocked(1_000_000, {
        mintedSinceStart: () => minted,
        fallbacksSinceStart: () => fallbacks
    });
    minted = 7;
    fallbacks = 3;
    diagnostics.recordOwnFrame("live", { shape: "short-resolved", isOld: false, linked: true });
    diagnostics.recordOwnFrame("live", { shape: "short-minted-unmatched", isOld: false, linked: false });
    diagnostics.recordOwnFrame("live", { shape: "short-foreign", isOld: true, linked: false });
    diagnostics.recordOwnFrame("live", { shape: "none", isOld: false, linked: true });
    diagnostics.recordOwnFrame("backfill", { shape: "other", isOld: true, linked: false });
    diagnostics.recordRefusedLiveFrame("status", { senderIsMe: true, tmpID: "tmp_000000000002" });
    diagnostics.recordRefusedLiveFrame("identity", OTHERS);
    // Someone else's frame with a short tmpID is not counted as one of ours.
    diagnostics.recordRefusedLiveFrame("status", { senderIsMe: false, tmpID: "tmp_000000000005" });
    diagnostics.recordRefusedLiveFrame("identity", { senderIsMe: true, tmpID: "not-short" });
    advance(HOUR + 60_000);

    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=61m; minted=3; fallbacks=2; " +
            "live=4 none=1 short-resolved=1 short-minted-unmatched=1 short-foreign=1 envelope=0 other=0 replays=1 linked=2; " +
            "sweep=0; " +
            "backfill=1 none=0 short-resolved=0 short-minted-unmatched=0 short-foreign=0 envelope=0 other=1 replays=1 linked=0; " +
            "refused=4 fromMe=2 fromMeShort=1 status=2/1 identity=2/1"
    );
    assert.equal(diagnostics.takeSummary(), undefined, "the counts start again");

    diagnostics.recordOwnFrame("sweep", { shape: "envelope", isOld: false, linked: true });
    advance(HOUR);
    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; minted=0; fallbacks=0; live=0; " +
            "sweep=1 none=0 short-resolved=0 short-minted-unmatched=0 short-foreign=0 envelope=1 other=0 replays=0 linked=1; " +
            "backfill=0; refused=0"
    );
});

test("a window with sends but no frames back is written, so a missing echo shows", () => {
    let minted = 0;
    const { diagnostics, advance } = clocked(1_000_000, { mintedSinceStart: () => minted });
    minted = 2;
    advance(HOUR);
    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; minted=2; fallbacks=0; live=0; sweep=0; backfill=0; refused=0"
    );
});

test("production's send counters read minted and fallbacks each from its own getter, live", () => {
    const cache = { shortTmpIdsMinted: 2, shortTmpIdFallbacks: 1 };
    const counters = rcsOwnFrameSendCounters(cache);
    assert.deepEqual([counters.mintedSinceStart(), counters.fallbacksSinceStart()], [2, 1]);
    cache.shortTmpIdsMinted = 5;
    cache.shortTmpIdFallbacks = 3;
    assert.deepEqual([counters.mintedSinceStart(), counters.fallbacksSinceStart()], [5, 3]);
});

test("a window whose sends all used the long tmpID is written, so a broken short-id table shows", () => {
    let fallbacks = 5;
    const { diagnostics, advance } = clocked(1_000_000, { fallbacksSinceStart: () => fallbacks });
    fallbacks = 7;
    advance(HOUR);
    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; minted=0; fallbacks=2; live=0; sweep=0; backfill=0; refused=0"
    );
    advance(HOUR);
    assert.equal(diagnostics.takeSummary(), undefined, "the next window counts from where this one ended");
});

test("refused frames of our own, or that may have been ours, are written on their own", () => {
    const own = clocked();
    own.diagnostics.recordRefusedLiveFrame("phoneID", OWN);
    own.advance(HOUR);
    assert.equal(
        own.diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; minted=0; fallbacks=0; live=0; sweep=0; backfill=0; " +
            "refused=1 fromMe=1 fromMeShort=0 phoneID=1/1"
    );

    for (const reason of ["record", "senderIsMe", "error"] as const) {
        const unknown = clocked();
        unknown.diagnostics.recordRefusedLiveFrame(reason, { senderIsMe: "maybe", tmpID: undefined });
        unknown.advance(HOUR);
        assert.match(
            unknown.diagnostics.takeSummary() ?? "",
            new RegExp(`; refused=1 fromMe=0 fromMeShort=0 ${reason}=1/0$`)
        );
    }
});

test("every refusal reason has its own name in the line", () => {
    const { diagnostics, advance } = clocked();
    for (const reason of RCS_LIVE_FRAME_REFUSALS) diagnostics.recordRefusedLiveFrame(reason, OWN);
    advance(HOUR);
    const summary = diagnostics.takeSummary() ?? "";
    assert.equal(RCS_LIVE_FRAME_REFUSALS.length, 19);
    for (const reason of RCS_LIVE_FRAME_REFUSALS) assert.ok(summary.includes(` ${reason}=1/1`), reason);
    assert.ok(
        summary.endsWith(
            `; refused=19 fromMe=19 fromMeShort=0 ${RCS_LIVE_FRAME_REFUSALS.map(reason => `${reason}=1/1`).join(" ")}`
        )
    );
});

test("a clock set back drops the counts and starts a full new window", () => {
    let now = 10 * HOUR;
    const diagnostics = new RcsOwnFrameDiagnostics({ now: () => now });
    diagnostics.recordOwnFrame("live", { shape: "none", isOld: false, linked: false });
    now = HOUR;
    assert.equal(diagnostics.takeSummary(), undefined);
    now = 2 * HOUR;
    assert.equal(diagnostics.takeSummary(), undefined, "the count from before the change was dropped");
    diagnostics.recordOwnFrame("live", { shape: "envelope", isOld: false, linked: true });
    now = 3 * HOUR - 1;
    assert.equal(diagnostics.takeSummary(), undefined, "the new window is a full hour");
    now = 3 * HOUR;
    assert.match(
        diagnostics.takeSummary() ?? "",
        /; live=1 none=0 short-resolved=0 short-minted-unmatched=0 short-foreign=0 envelope=1 /
    );
});

test("counts stop at a bounded maximum", () => {
    let now = 0;
    let minted = 0;
    let fallbacks = 0;
    const diagnostics = new RcsOwnFrameDiagnostics({
        now: () => now,
        countMax: 3,
        mintedSinceStart: () => minted,
        fallbacksSinceStart: () => fallbacks
    });
    for (let i = 0; i < 5; i++) {
        diagnostics.recordOwnFrame("live", { shape: "none", isOld: true, linked: true });
        diagnostics.recordRefusedLiveFrame("text", { senderIsMe: true, tmpID: "tmp_000000000003" });
    }
    minted = 9;
    fallbacks = 8;
    now = HOUR;
    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; minted=3; fallbacks=3; " +
            "live=3 none=3 short-resolved=0 short-minted-unmatched=0 short-foreign=0 envelope=0 other=0 replays=3 linked=3; " +
            "sweep=0; backfill=0; refused=3 fromMe=3 fromMeShort=3 text=3/3"
    );
});

test("send counts that cannot be read count as none", () => {
    const { diagnostics, advance } = clocked(1_000_000, {
        mintedSinceStart: () => {
            throw new Error("cache closed");
        },
        fallbacksSinceStart: () => Number.NaN
    });
    diagnostics.recordOwnFrame("live", { shape: "none", isOld: false, linked: false });
    advance(HOUR);
    assert.match(diagnostics.takeSummary() ?? "", /; minted=0; fallbacks=0; live=1 /);
});

function fakeCache(over: Partial<RcsOwnFrameCacheReads> & { reads?: string[] } = {}): RcsOwnFrameCacheReads {
    const reads = over.reads ?? [];
    return {
        resolveOutboundTmpId:
            over.resolveOutboundTmpId ??
            (() => {
                reads.push("resolve");
                return undefined;
            }),
        wasOutboundTmpIdMinted:
            over.wasOutboundTmpIdMinted ??
            (() => {
                reads.push("minted");
                return false;
            }),
        getOutboundAttempt:
            over.getOutboundAttempt ??
            (() => {
                reads.push("attempt");
                return undefined;
            })
    };
}

test("counting a stored frame never throws into ingestion, and reads nothing without a counter", () => {
    const frame = { messageID: "m1", conversationID: "c1", tmpID: "tmp_000000000001", phoneID: "phone-A" };
    const reads: string[] = [];
    const cache = fakeCache({
        reads,
        getOutboundAttempt: () => {
            reads.push("attempt");
            throw new Error("database closed");
        }
    });
    recordStoredOwnFrame(undefined, "live", cache, frame, "epoch");
    assert.deepEqual(reads, [], "no counter, no reads");

    let now = 0;
    const diagnostics = new RcsOwnFrameDiagnostics({ now: () => now });
    assert.doesNotThrow(() => recordStoredOwnFrame(diagnostics, "live", cache, frame, "epoch"));
    assert.deepEqual(reads, ["attempt"]);
    now = HOUR;
    assert.equal(diagnostics.takeSummary(), undefined, "a frame whose reads failed is not counted");
});

test("a stored frame counts as linked only when the exact attempt the app receives is stored", () => {
    const exact = parseRcsAttemptCorrelation(
        createRcsAttemptCorrelation("temp-exact", "22222222-2222-4222-8222-222222222222", 3).wireTmpId
    );
    const noGeneration = parseRcsAttemptCorrelation(
        createRcsAttemptCorrelation("temp-v1", "22222222-2222-4222-8222-222222222222").wireTmpId
    );
    assert.ok(exact?.clientAttemptGeneration !== undefined && noGeneration?.attemptGuid !== undefined);
    let now = 0;
    const diagnostics = new RcsOwnFrameDiagnostics({ now: () => now });
    for (const stored of [exact, noGeneration, { tempGuid: "temp-legacy" }, undefined]) {
        recordStoredOwnFrame(
            diagnostics,
            "sweep",
            fakeCache({ getOutboundAttempt: () => stored }),
            { messageID: "m", conversationID: "c", phoneID: "phone-A" },
            "epoch"
        );
    }
    now = HOUR;
    assert.match(diagnostics.takeSummary() ?? "", /; sweep=4 none=4 .* linked=1; /);
});

test("the live path's own lookup is reused, and the minted check runs only for an unresolved short id", () => {
    const reads: string[] = [];
    const cache = fakeCache({
        reads,
        wasOutboundTmpIdMinted: () => {
            reads.push("minted");
            return true;
        }
    });
    const frame = { conversationID: "c1", tmpID: "tmp_000000000004" };
    assert.equal(ownFrameTmpIdShape(cache, frame, "epoch", { wire: "resolved-envelope" }), "short-resolved");
    assert.deepEqual(reads, [], "no second lookup");
    assert.equal(ownFrameTmpIdShape(cache, frame, "epoch", { wire: undefined }), "short-minted-unmatched");
    assert.deepEqual(reads, ["minted"]);
    assert.equal(ownFrameTmpIdShape(cache, frame, "epoch"), "short-minted-unmatched");
    assert.deepEqual(reads, ["minted", "resolve", "minted"], "without the caller's lookup it happens here");
});
