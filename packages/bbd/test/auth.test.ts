import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPasswordAuth, safeEqual, RateLimiter } from "../src/api/auth";

class TrackingRateLimiter extends RateLimiter {
    readonly calls: string[] = [];

    override isLocked(key: string): boolean {
        this.calls.push(`isLocked:${key}`);
        return super.isLocked(key);
    }

    override recordFailure(key: string): void {
        this.calls.push(`recordFailure:${key}`);
        super.recordFailure(key);
    }

    override reset(key: string): void {
        this.calls.push(`reset:${key}`);
        super.reset(key);
    }
}

test("safeEqual compares correctly (incl. unequal lengths)", () => {
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
    assert.equal(safeEqual("", ""), true);
    assert.equal(safeEqual("secret", ""), false);
});

test("credential-less password checks neither consult nor mutate the limiter", () => {
    const limiter = new TrackingRateLimiter(1, 1_000, () => 0);

    for (let i = 0; i < 5; i++) {
        assert.equal(checkPasswordAuth(undefined, "secret", "client", limiter), "unauthorized");
    }
    assert.deepEqual(limiter.calls, [], "missing credentials do not call any limiter method");
    assert.equal(
        checkPasswordAuth("secret", "secret", "client", limiter),
        "ok",
        "anonymous requests do not consume the client's password budget"
    );

    limiter.recordFailure("client");
    limiter.calls.length = 0;
    assert.equal(
        checkPasswordAuth(undefined, "secret", "client", limiter),
        "unauthorized",
        "a missing credential is rejected without revealing or consulting lockout state"
    );
    assert.deepEqual(limiter.calls, [], "missing credentials do not inspect or reset an existing lockout");
    assert.equal(
        checkPasswordAuth("secret", "secret", "client", limiter),
        "locked",
        "the credential-less request did not reset an existing lockout"
    );
});

test("explicitly presented password values retain failure, reset, and lockout semantics", () => {
    const limiter = new RateLimiter(2, 1_000, () => 0);
    assert.equal(checkPasswordAuth("wrong", "secret", "client", limiter), "unauthorized");
    assert.equal(checkPasswordAuth("secret", "secret", "client", limiter), "ok", "a valid password resets failures");
    assert.equal(checkPasswordAuth("wrong", "secret", "client", limiter), "unauthorized");
    assert.equal(checkPasswordAuth("still-wrong", "secret", "client", limiter), "unauthorized");
    assert.equal(checkPasswordAuth("secret", "secret", "client", limiter), "locked");

    const emptyLimiter = new RateLimiter(1, 1_000, () => 0);
    assert.equal(checkPasswordAuth("", "secret", "empty-client", emptyLimiter), "unauthorized");
    assert.equal(
        checkPasswordAuth("secret", "secret", "empty-client", emptyLimiter),
        "locked",
        "an explicitly presented empty value still consumes the password budget"
    );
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

test("RateLimiter rejects invalid bounds instead of silently disabling lockout", () => {
    assert.throws(() => new RateLimiter(0), /maxFailures must be a positive safe integer/);
    assert.throws(() => new RateLimiter(1, 0), /lockoutMs must be a positive safe integer/);
    assert.throws(() => new RateLimiter(1, 100, () => 0, 0), /maxEntries must be a positive safe integer/);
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

test("a distinct-key flood never evicts an unexpired lockout", () => {
    let clock = 0;
    const rl = new RateLimiter(1, 60_000, () => clock, 100);
    rl.recordFailure("original-attacker");
    for (let i = 0; i < 500; i++) {
        clock = i + 1;
        rl.recordFailure(`ip-${i}`);
    }

    assert.equal(rl.isLocked("original-attacker"), true, "the original active lockout remains tracked");
    assert.equal(rl.isLocked("ip-499"), true, "an overflow identity cannot rotate around the shared lockout");
    assert.equal(rl.isLocked("another-new-ip"), true, "all untracked identities share the locked overflow");
});

test("untracked identities share one overflow budget without disturbing normal tracked isolation", () => {
    const rl = new RateLimiter(3, 1_000, () => 0, 2);
    rl.recordFailure("tracked-a");
    rl.recordFailure("tracked-b");

    rl.recordFailure("overflow-a");
    assert.equal(rl.isLocked("overflow-b"), false, "one shared overflow failure remains below threshold");
    rl.recordFailure("overflow-b");
    assert.equal(rl.isLocked("overflow-c"), false, "two shared overflow failures remain below threshold");
    rl.recordFailure("overflow-c");

    assert.equal(rl.isLocked("overflow-d"), true, "rotating the source cannot escape overflow lockout");
    assert.equal(rl.isLocked("tracked-a"), false, "a tracked client retains its independent budget");
    rl.reset("tracked-a");
    assert.equal(rl.isLocked("overflow-e"), true, "freeing a tracked slot does not clear active overflow");
});

test("the overflow lockout expires and expired tracked records can be reused", () => {
    let clock = 0;
    const rl = new RateLimiter(2, 100, () => clock, 1);
    rl.recordFailure("tracked");
    rl.recordFailure("overflow-a");
    rl.recordFailure("overflow-b");
    assert.equal(rl.isLocked("overflow-c"), true);

    clock = 101;
    assert.equal(rl.isLocked("overflow-c"), false, "overflow expires after its bounded idle window");
    rl.recordFailure("fresh");
    rl.recordFailure("fresh");
    assert.equal(rl.isLocked("fresh"), true, "the expired tracked slot is safely reused");
});

test("an expired tracked identity cannot bypass a newer active overflow lockout", () => {
    let clock = 0;
    const rl = new RateLimiter(2, 100, () => clock, 2);
    rl.recordFailure("tracked-a");
    rl.recordFailure("tracked-b");

    clock = 90;
    rl.recordFailure("overflow-a");
    rl.recordFailure("overflow-b");
    assert.equal(rl.isLocked("new-source"), true, "the shared overflow record is locked");

    clock = 101;
    assert.equal(
        rl.isLocked("tracked-a"),
        true,
        "expiring the older tracked record must fall through to the newer overflow lockout"
    );
    assert.equal(rl.isLocked("tracked-b"), true);

    clock = 190;
    assert.equal(rl.isLocked("tracked-a"), false, "the identity is forgiven only after overflow expires");
});

test("oversized source identifiers share overflow rather than consuming retained map keys", () => {
    const rl = new RateLimiter(2, 1_000, () => 0, 10);
    rl.recordFailure("A".repeat(1_000));
    rl.recordFailure("B".repeat(1_000));
    assert.equal(rl.isLocked("C".repeat(1_000)), true);
    assert.equal(rl.isLocked("ordinary-key"), true, "untracked normal keys see the same active overflow lockout");
});
