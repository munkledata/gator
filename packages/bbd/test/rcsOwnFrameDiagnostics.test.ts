import { test } from "node:test";
import assert from "node:assert/strict";
import {
    RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS,
    RcsOwnFrameDiagnostics,
    rcsTmpIdShape,
    recordStoredOwnFrame
} from "../src/rcs/rcsOwnFrameDiagnostics";
import { createRcsAttemptCorrelation } from "../src/rcs/rcsAttemptCorrelation";

const HOUR = RCS_OWN_FRAME_DIAGNOSTIC_WINDOW_MS;

function clocked(start = 1_000_000): { diagnostics: RcsOwnFrameDiagnostics; advance: (ms: number) => void } {
    let now = start;
    return {
        diagnostics: new RcsOwnFrameDiagnostics({ now: () => now }),
        advance: ms => {
            now += ms;
        }
    };
}

test("the window is one hour", () => {
    assert.equal(HOUR, 60 * 60_000);
});

test("tmpID shapes name what Google echoed without keeping it", () => {
    const envelope = createRcsAttemptCorrelation("temp-1", "11111111-1111-4111-8111-111111111111", 1).wireTmpId;
    assert.equal(rcsTmpIdShape(undefined, undefined), "none");
    assert.equal(rcsTmpIdShape("", undefined), "none");
    assert.equal(rcsTmpIdShape("tmp_000000000001", envelope), "short-resolved");
    assert.equal(rcsTmpIdShape("tmp_000000000001", undefined), "short-unknown");
    assert.equal(rcsTmpIdShape(envelope, envelope), "envelope");
    assert.equal(rcsTmpIdShape("temp-legacy", undefined), "other");
});

test("nothing is reported before the window ends, or for a quiet window", () => {
    const { diagnostics, advance } = clocked();
    diagnostics.recordOwnFrame("live", { shape: "none", phoneId: true, linked: false });
    advance(HOUR - 1);
    assert.equal(diagnostics.takeSummary(), undefined, "not before the hour");

    const quiet = clocked();
    quiet.advance(2 * HOUR);
    assert.equal(quiet.diagnostics.takeSummary(), undefined, "a quiet window logs nothing");
});

test("one summary per window counts own frames by source, shape, phone id and link, and refused frames by field", () => {
    const { diagnostics, advance } = clocked();
    diagnostics.recordOwnFrame("live", { shape: "short-resolved", phoneId: true, linked: true });
    diagnostics.recordOwnFrame("live", { shape: "short-resolved", phoneId: true, linked: false });
    diagnostics.recordOwnFrame("live", { shape: "none", phoneId: true, linked: false });
    diagnostics.recordOwnFrame("backfill", { shape: "other", phoneId: false, linked: false });
    diagnostics.recordRefusedLiveFrame("status", true);
    diagnostics.recordRefusedLiveFrame("identity", false);
    diagnostics.recordRefusedLiveFrame("status", false);
    advance(HOUR + 60_000);

    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=61m; " +
            "live=3 none=1 short-resolved=2 short-unknown=0 envelope=0 other=0 phoneID=3 linked=1; " +
            "sweep=0; " +
            "backfill=1 none=0 short-resolved=0 short-unknown=0 envelope=0 other=1 phoneID=0 linked=0; " +
            "refused=3 fromMe=1 status=2 identity=1"
    );
    assert.equal(diagnostics.takeSummary(), undefined, "the counts start again");

    diagnostics.recordOwnFrame("sweep", { shape: "envelope", phoneId: false, linked: true });
    advance(HOUR);
    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; live=0; " +
            "sweep=1 none=0 short-resolved=0 short-unknown=0 envelope=1 other=0 phoneID=0 linked=1; " +
            "backfill=0; refused=0"
    );
});

test("refused frames alone are reported too", () => {
    const { diagnostics, advance } = clocked();
    diagnostics.recordRefusedLiveFrame("phoneID", true);
    advance(HOUR);
    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; live=0; sweep=0; backfill=0; refused=1 fromMe=1 phoneID=1"
    );
});

test("a clock set back starts a new window instead of reporting early", () => {
    let now = 10 * HOUR;
    const diagnostics = new RcsOwnFrameDiagnostics({ now: () => now });
    diagnostics.recordOwnFrame("live", { shape: "none", phoneId: true, linked: false });
    now = HOUR;
    assert.equal(diagnostics.takeSummary(), undefined);
    now = 2 * HOUR - 1;
    assert.equal(diagnostics.takeSummary(), undefined, "the new window is a full hour");
    now = 2 * HOUR;
    assert.match(diagnostics.takeSummary() ?? "", /; live=1 none=1 /);
});

test("counts stop at a bounded maximum", () => {
    let now = 0;
    const diagnostics = new RcsOwnFrameDiagnostics({ now: () => now, countMax: 3 });
    for (let i = 0; i < 5; i++) {
        diagnostics.recordOwnFrame("live", { shape: "none", phoneId: true, linked: true });
        diagnostics.recordRefusedLiveFrame("text", true);
    }
    now = HOUR;
    assert.equal(
        diagnostics.takeSummary(),
        "rcs-diagnostic: own message frames; window=60m; " +
            "live=3 none=3 short-resolved=0 short-unknown=0 envelope=0 other=0 phoneID=3 linked=3; " +
            "sweep=0; backfill=0; refused=3 fromMe=3 text=3"
    );
});

test("counting a stored frame never throws into ingestion, and reads nothing without a counter", () => {
    const frame = { messageID: "m1", conversationID: "c1", tmpID: "tmp_000000000001", phoneID: "phone-A" };
    const reads: string[] = [];
    const cache = {
        resolveOutboundTmpId: () => {
            reads.push("resolve");
            return "resolved";
        },
        getOutboundAttempt: () => {
            reads.push("attempt");
            throw new Error("database closed");
        }
    };
    recordStoredOwnFrame(undefined, "live", cache, frame, "epoch");
    assert.deepEqual(reads, [], "no counter, no reads");

    let now = 0;
    const diagnostics = new RcsOwnFrameDiagnostics({ now: () => now });
    assert.doesNotThrow(() => recordStoredOwnFrame(diagnostics, "live", cache, frame, "epoch"));
    assert.deepEqual(reads, ["resolve", "attempt"]);
    now = HOUR;
    assert.equal(diagnostics.takeSummary(), undefined, "a frame whose reads failed is not counted");
});
