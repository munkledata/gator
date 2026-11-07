import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settleTasks } from "node:timers/promises";
import type { RcsRefreshOutcome } from "../src/api/operations/rcsOperations";
import type { Logger } from "../src/core/logger";
import {
    createScheduledFirefoxRefresh,
    FIREFOX_NUDGE_COOLDOWN_MS,
    SCHEDULED_REFRESH_FIRST_DELAY_MS,
    SCHEDULED_REFRESH_INTERVAL_MS
} from "../src/rcs/composeRcsControlRuntime";

const MINUTE = 60_000;

/** Records each line as "<level> <message>". */
function recordingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    const push =
        (level: string) =>
        (message: string): void => {
            lines.push(`${level} ${message}`);
        };
    const logger = {
        trace: push("trace"),
        debug: push("debug"),
        info: push("info"),
        warn: push("warn"),
        error: push("error"),
        fatal: push("fatal"),
        child: () => logger
    } as unknown as Logger;
    return { logger, lines };
}

/**
 * A scheduled refresh whose results come from `results`, one per run (the last one repeats). The
 * mock clock starts at a fixed time so the nudge cooldown sees real-looking timestamps.
 */
function setup(
    t: TestContext,
    options: {
        results?: RcsRefreshOutcome[];
        refresh?: () => Promise<RcsRefreshOutcome>;
        enabled?: () => boolean;
        nudgeWorks?: boolean;
    } = {}
) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 10, 6, 12) });
    const { logger, lines } = recordingLogger();
    const results = options.results ?? [{ result: "applied", stale: false }];
    let refreshes = 0;
    let nudges = 0;
    const service = createScheduledFirefoxRefresh({
        refresh:
            options.refresh ??
            (async () => {
                const outcome = results[Math.min(refreshes, results.length - 1)]!;
                refreshes += 1;
                return outcome;
            }),
        enabled: options.enabled ?? (() => true),
        nudgeFirefox: async () => {
            nudges += 1;
            return options.nudgeWorks ?? true;
        },
        logger
    });
    /** Move the clock and let every promise the timers started finish. */
    const advance = async (ms: number): Promise<void> => {
        t.mock.timers.tick(ms);
        await settleTasks();
        await settleTasks();
    };
    return { service, lines, advance, refreshes: () => refreshes, nudges: () => nudges };
}

const warnings = (lines: readonly string[]): string[] => lines.filter(line => line.startsWith("warn "));

test("the scheduled refresh runs a minute after start, then every 5 minutes", async t => {
    assert.equal(SCHEDULED_REFRESH_FIRST_DELAY_MS, MINUTE);
    assert.equal(SCHEDULED_REFRESH_INTERVAL_MS, 5 * MINUTE);
    const h = setup(t);
    await h.service.start();

    await h.advance(MINUTE - 1);
    assert.equal(h.refreshes(), 0, "nothing runs before the first minute is up");
    await h.advance(1);
    assert.equal(h.refreshes(), 1);
    await h.advance(5 * MINUTE - 1);
    assert.equal(h.refreshes(), 1);
    await h.advance(1);
    assert.equal(h.refreshes(), 2);
    await h.advance(5 * MINUTE);
    assert.equal(h.refreshes(), 3);
    assert.deepEqual(h.lines, [
        "info rcs scheduled refresh; result=applied",
        "info rcs scheduled refresh; result=applied",
        "info rcs scheduled refresh; result=applied"
    ]);

    await h.service.stop?.();
    await h.advance(30 * MINUTE);
    assert.equal(h.refreshes(), 3, "stop clears the timer");
});

test("a run that falls due while the previous one is still going is skipped", async t => {
    let release!: (outcome: RcsRefreshOutcome) => void;
    let calls = 0;
    const h = setup(t, {
        refresh: () => {
            calls += 1;
            return calls === 1
                ? new Promise<RcsRefreshOutcome>(resolve => {
                      release = resolve;
                  })
                : Promise.resolve({ result: "applied", stale: false });
        }
    });
    await h.service.start();
    await h.advance(MINUTE);
    assert.equal(calls, 1);
    await h.advance(5 * MINUTE);
    await h.advance(5 * MINUTE);
    assert.equal(calls, 1, "two due runs are skipped while the first refresh has not finished");

    release({ result: "applied", stale: false });
    await h.advance(0);
    await h.advance(5 * MINUTE);
    assert.equal(calls, 2, "the cadence carries on once the slow refresh finishes");
    assert.deepEqual(h.lines, [
        "info rcs scheduled refresh; result=applied",
        "info rcs scheduled refresh; result=applied"
    ]);
    await h.service.stop?.();
});

test("each run logs one info line; a change between working and failing also warns once", async t => {
    const h = setup(t, {
        results: [
            { result: "applied", stale: false },
            { result: "applied", stale: false },
            { result: "missing-cookies", stale: false },
            { result: "missing-cookies", stale: false },
            { result: "unavailable", stale: false },
            { result: "staged", stale: false },
            { result: "applied", stale: false }
        ]
    });
    await h.service.start();
    await h.advance(MINUTE);
    for (let run = 1; run < 7; run += 1) await h.advance(5 * MINUTE);

    assert.equal(h.refreshes(), 7);
    assert.deepEqual(
        h.lines.filter(line => line.startsWith("info ")),
        [
            "info rcs scheduled refresh; result=applied",
            "info rcs scheduled refresh; result=applied",
            "info rcs scheduled refresh; result=missing-cookies",
            "info rcs scheduled refresh; result=missing-cookies",
            "info rcs scheduled refresh; result=unavailable",
            "info rcs scheduled refresh; result=staged",
            "info rcs scheduled refresh; result=applied"
        ]
    );
    assert.deepEqual(warnings(h.lines), [
        "warn rcs scheduled refresh failing; result=missing-cookies",
        "warn rcs scheduled refresh recovered; result=staged"
    ]);
    await h.service.stop?.();
});

test("a first run that fails warns, one that works stays quiet, and a thrown refresh counts as unavailable", async t => {
    const failing = setup(t, { results: [{ result: "unpaired", stale: false }] });
    await failing.service.start();
    await failing.advance(MINUTE);
    assert.deepEqual(failing.lines, [
        "info rcs scheduled refresh; result=unpaired",
        "warn rcs scheduled refresh failing; result=unpaired"
    ]);
    await failing.service.stop?.();
    t.mock.timers.reset();

    const throwing = setup(t, {
        refresh: () => Promise.reject(new Error("PRIVATE_REFRESH_PROSE /Users/alice/cookies.sqlite"))
    });
    await throwing.service.start();
    await throwing.advance(MINUTE);
    assert.deepEqual(throwing.lines, [
        "info rcs scheduled refresh; result=unavailable",
        "warn rcs scheduled refresh failing; result=unavailable"
    ]);
    await throwing.service.stop?.();
});

test("runs that fall due while RCS is off are skipped and write nothing", async t => {
    let enabled = false;
    const h = setup(t, { enabled: () => enabled });
    await h.service.start();
    await h.advance(MINUTE);
    await h.advance(5 * MINUTE);
    assert.equal(h.refreshes(), 0);
    assert.deepEqual(h.lines, []);

    enabled = true;
    await h.advance(5 * MINUTE);
    assert.equal(h.refreshes(), 1);
    assert.deepEqual(h.lines, ["info rcs scheduled refresh; result=applied"]);
    await h.service.stop?.();
    t.mock.timers.reset();

    let reads = 0;
    const broken = setup(t, {
        enabled: () => {
            reads += 1;
            if (reads === 1) throw new Error("config read failed");
            return true;
        }
    });
    await broken.service.start();
    await broken.advance(MINUTE);
    assert.equal(broken.refreshes(), 0, "a config read that throws skips the run instead of escaping the timer");
    await broken.advance(5 * MINUTE);
    assert.equal(broken.refreshes(), 1, "the next run goes ahead");
    await broken.service.stop?.();
});

test("stale Firefox cookies nudge Firefox at most once every 30 minutes", async t => {
    assert.equal(FIREFOX_NUDGE_COOLDOWN_MS, 30 * MINUTE);
    const h = setup(t, { results: [{ result: "applied", stale: true }] });
    await h.service.start();
    await h.advance(MINUTE);
    assert.equal(h.nudges(), 1);
    for (let run = 0; run < 5; run += 1) await h.advance(5 * MINUTE);
    assert.equal(h.nudges(), 1, "runs inside the 30-minute cooldown do not nudge again");
    await h.advance(5 * MINUTE);
    assert.equal(h.nudges(), 2, "the run 30 minutes after the last nudge nudges again");
    assert.deepEqual(warnings(h.lines), [
        "warn rcs scheduled refresh found stale Firefox cookies; nudge=applied",
        "warn rcs scheduled refresh found stale Firefox cookies; nudge=applied"
    ]);
    await h.service.stop?.();
    t.mock.timers.reset();

    const refused = setup(t, { results: [{ result: "missing-cookies", stale: true }], nudgeWorks: false });
    await refused.service.start();
    await refused.advance(MINUTE);
    assert.deepEqual(warnings(refused.lines), [
        "warn rcs scheduled refresh failing; result=missing-cookies",
        "warn rcs scheduled refresh found stale Firefox cookies; nudge=unavailable"
    ]);
    await refused.service.stop?.();
    t.mock.timers.reset();

    const fresh = setup(t, { results: [{ result: "applied", stale: false }] });
    await fresh.service.start();
    await fresh.advance(MINUTE);
    assert.equal(fresh.nudges(), 0, "fresh cookies never nudge");
    await fresh.service.stop?.();
});

test("stop waits for a run that already began and starts no new one", async t => {
    let release!: (outcome: RcsRefreshOutcome) => void;
    let calls = 0;
    const h = setup(t, {
        refresh: () => {
            calls += 1;
            return new Promise<RcsRefreshOutcome>(resolve => {
                release = resolve;
            });
        }
    });
    await h.service.start();
    await h.advance(MINUTE);
    assert.equal(calls, 1);

    let stopped = false;
    const stopping = Promise.resolve(h.service.stop?.()).then(() => {
        stopped = true;
    });
    await h.advance(0);
    assert.equal(stopped, false, "stop waits for the refresh under way");
    release({ result: "applied", stale: false });
    await stopping;
    assert.equal(stopped, true);
    await h.advance(30 * MINUTE);
    assert.equal(calls, 1);
});
