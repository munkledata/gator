import { test } from "node:test";
import assert from "node:assert/strict";
import { RcsRetentionService } from "../src/rcs/RcsRetentionService";

const SILENT_LOGGER = { warn: () => {} };

test("RCS retention runs both targets immediately and on one bounded idle timer", () => {
    const calls: string[] = [];
    const handle = { timer: "rcs-retention" };
    let tick: (() => void) | undefined;
    let scheduledMs = 0;
    let cleared: object | undefined;
    const service = new RcsRetentionService({
        logger: SILENT_LOGGER,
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
        logger: SILENT_LOGGER,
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
        logger: SILENT_LOGGER,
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

test("RCS metadata retention that skipped a newer table's prune is degraded, and says so once", () => {
    let result: object = { failed: false, optionalTablesSkipped: 1 };
    const warnings: string[] = [];
    const service = new RcsRetentionService({
        database: { runRetention: () => result },
        media: { runRetention: () => ({ failed: false, unsafeSkipped: 0 }) },
        intervalMs: 1234,
        scheduler: {
            setInterval: () => ({ timer: "rcs-retention" }),
            clearInterval: () => {}
        },
        logger: { warn: line => warnings.push(line) }
    });
    service.start();
    try {
        assert.deepEqual(service.health(), {
            ok: false,
            detail: "RCS metadata retention will retry",
            classification: { state: "degraded", requirement: "required" }
        });
        assert.deepEqual(warnings, ["rcs retention: a newer table could not be pruned; skipped=1"]);
        result = { failed: false, optionalTablesSkipped: 2 };
        service.runOnce();
        assert.equal(warnings.length, 1, "a skip that goes on is not logged again");
        result = { failed: true, optionalTablesSkipped: 0 };
        service.runOnce();
        assert.equal(warnings.length, 1, "a failed pass does not say the tables are pruned again");
        result = { failed: false, optionalTablesSkipped: 0 };
        service.runOnce();
        assert.equal(service.health().ok, true, "a pass with nothing skipped is clean again");
        assert.deepEqual(warnings.slice(1), ["rcs retention: newer tables are pruned again"]);
        result = { failed: false };
        service.runOnce();
        assert.equal(service.health().ok, true, "a result without the count is clean, as before");
        assert.equal(warnings.length, 2);
    } finally {
        service.stop();
    }
});

test("RCS retention keeps running when its logger throws", () => {
    let mediaRuns = 0;
    const service = new RcsRetentionService({
        database: { runRetention: () => ({ failed: false, optionalTablesSkipped: 1 }) },
        media: {
            runRetention: () => {
                mediaRuns += 1;
                return { failed: false, unsafeSkipped: 0 };
            }
        },
        scheduler: {
            setInterval: () => ({ timer: "rcs-retention" }),
            clearInterval: () => {}
        },
        logger: {
            warn() {
                throw new Error("log sink failed");
            }
        }
    });
    assert.doesNotThrow(() => service.start());
    assert.equal(mediaRuns, 1, "media cleanup still ran");
    service.stop();
});
