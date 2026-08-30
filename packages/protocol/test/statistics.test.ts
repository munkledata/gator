import { test } from "node:test";
import assert from "node:assert/strict";
import { STATS_RANGES, type StatsSnapshotV1 } from "../src/v1/index";

test("statistics ranges are a small stable wire enum", () => {
    assert.deepEqual(STATS_RANGES, ["all-time", "today", "7-days", "30-days", "365-days"]);
    assert.equal(new Set(STATS_RANGES).size, 5);
});

test("a statistics snapshot exposes the one cutoff shared by every value", () => {
    const snapshot: StatsSnapshotV1 = {
        range: "7-days",
        after: 1_786_000_000_000,
        messageCount: 101,
        imageCount: 21,
        videoCount: 3,
        topGroup: "Family",
        bestFriend: "+15551234567"
    };

    assert.equal(snapshot.range, "7-days");
    assert.equal(typeof snapshot.after, "number");
    assert.equal(snapshot.messageCount, 101);
});
