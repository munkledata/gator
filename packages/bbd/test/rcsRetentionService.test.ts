import { test } from "node:test";
import assert from "node:assert/strict";
import { RcsRetentionService } from "../src/rcs/RcsRetentionService";

test("RCS retention runs both targets immediately and on one bounded idle timer", () => {
    const calls: string[] = [];
    const handle = { timer: "rcs-retention" };
    let tick: (() => void) | undefined;
    let scheduledMs = 0;
    let cleared: object | undefined;
    const service = new RcsRetentionService({
        database: { runRetention: () => calls.push("database") },
        media: { runRetention: () => calls.push("media") },
        intervalMs: 1234,
        scheduler: {
            setInterval(callback, intervalMs) {
                tick = callback;
                scheduledMs = intervalMs;
                return handle;
            },
            clearInterval(timer) {
                cleared = timer;
            }
        }
    });

    service.start();
    service.start();
    assert.deepEqual(calls, ["database", "media"], "start is idempotent and performs one immediate pass");
    assert.equal(scheduledMs, 1234);
    assert.ok(tick);
    tick();
    assert.deepEqual(calls, ["database", "media", "database", "media"]);

    service.stop();
    service.stop();
    assert.equal(cleared, handle, "stop clears the exact lifecycle-owned timer once");
    service.start();
    assert.equal(calls.length, 6, "a clean stop permits a later restart");
    service.stop();
});

test("RCS retention contains each target and timer-host failure independently", () => {
    let mediaRuns = 0;
    const service = new RcsRetentionService({
        database: {
            runRetention() {
                throw new Error("database unavailable");
            }
        },
        media: {
            runRetention() {
                mediaRuns += 1;
                throw new Error("media unavailable");
            }
        },
        scheduler: {
            setInterval() {
                throw new Error("timer unavailable");
            },
            clearInterval() {}
        }
    });

    assert.doesNotThrow(() => service.start());
    assert.equal(mediaRuns, 1, "database failure did not suppress media cleanup");
    assert.doesNotThrow(() => service.stop());
    assert.doesNotThrow(() => service.runOnce());
    assert.equal(mediaRuns, 2);

    const badClear = new RcsRetentionService({
        database: { runRetention() {} },
        media: { runRetention() {} },
        scheduler: {
            setInterval: () => ({ timer: "bad-clear" }),
            clearInterval() {
                throw new Error("clear failed");
            }
        }
    });
    badClear.start();
    assert.doesNotThrow(() => badClear.stop());
});

test("RCS metadata retention that skipped a newer table's prune reports degraded, not clean", () => {
    let skipped = 1;
    const service = new RcsRetentionService({
        database: { runRetention: () => ({ failed: false, optionalTablesSkipped: skipped }) },
        media: { runRetention: () => ({ failed: false, unsafeSkipped: 0 }) },
        intervalMs: 1234,
        scheduler: {
            setInterval: () => ({ timer: "rcs-retention" }),
            clearInterval: () => {}
        }
    });
    service.start();
    try {
        assert.deepEqual(service.health(), {
            ok: false,
            detail: "RCS metadata retention will retry",
            classification: { state: "degraded", requirement: "required" }
        });
        skipped = 0;
        service.runOnce();
        assert.equal(service.health().ok, true, "a pass with nothing skipped is clean again");
    } finally {
        service.stop();
    }
});
