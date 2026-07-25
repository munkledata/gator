import { test } from "node:test";
import assert from "node:assert/strict";
import { safeEqual, RateLimiter } from "../src/api/auth";

test("safeEqual compares correctly (incl. unequal lengths)", () => {
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
    assert.equal(safeEqual("", ""), true);
    assert.equal(safeEqual("secret", ""), false);
});

test("RateLimiter locks after max failures and expires", () => {
    let clock = 0;
    const rl = new RateLimiter(3, 100, () => clock);
    assert.equal(rl.isLocked("k"), false);
    rl.recordFailure("k");
    rl.recordFailure("k");
    assert.equal(rl.isLocked("k"), false, "below threshold");
    rl.recordFailure("k");
    assert.equal(rl.isLocked("k"), true, "locked at threshold");

    clock = 150;
    assert.equal(rl.isLocked("k"), false, "lockout window elapsed");
});

test("reset clears the failure count", () => {
    const rl = new RateLimiter(1, 100, () => 0);
    rl.recordFailure("k");
    assert.equal(rl.isLocked("k"), true);
    rl.reset("k");
    assert.equal(rl.isLocked("k"), false);
});

test("limiter is per-key", () => {
    const rl = new RateLimiter(1, 100, () => 0);
    rl.recordFailure("a");
    assert.equal(rl.isLocked("a"), true);
    assert.equal(rl.isLocked("b"), false);
});

test("forgives and prunes a sub-threshold entry after the window (audit F27)", () => {
    let clock = 0;
    const rl = new RateLimiter(3, 100, () => clock);
    // One bad attempt that never reaches the lockout threshold.
    rl.recordFailure("k");
    assert.equal(rl.isLocked("k"), false);
    // After the forgiveness window, isLocked must drop the stale entry (not just return false).
    clock = 200;
    assert.equal(rl.isLocked("k"), false);
    // A fresh failure after forgiveness starts the count over (not 1->2 of an old streak).
    rl.recordFailure("k");
    rl.recordFailure("k");
    assert.equal(rl.isLocked("k"), false, "two fresh failures are still below the threshold of 3");
});

test("caps the map under a flood of distinct keys (audit F27)", () => {
    let clock = 0;
    // maxFailures=1 so a single failure locks a key: isLocked then reveals whether a key is
    // still TRACKED (locked) or was EVICTED by the cap (forgotten -> false). A larger threshold
    // would make isLocked false for every count=1 key, masking whether eviction happened at all.
    const rl = new RateLimiter(1, 60_000, () => clock, 100);
    for (let i = 0; i < 500; i++) {
        clock = i; // each key seen at a distinct time so the oldest-first eviction is deterministic
        rl.recordFailure(`ip-${i}`);
    }
    // The 60_000ms lockout window has NOT elapsed for any key (clock only reached 499), so nothing
    // is forgiven by expiry — the ONLY way an old key stops being tracked is the #maxEntries cap
    // evicting the oldest-seen. The newest keys must survive (still locked); the oldest are gone.
    // If the cap/#sweep were removed, ip-0 would remain locked and this test would fail.
    assert.equal(rl.isLocked("ip-499"), true, "newest key still tracked (locked)");
    assert.equal(rl.isLocked("ip-0"), false, "oldest key evicted by the map cap");
});
