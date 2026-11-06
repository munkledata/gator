import { test } from "node:test";
import assert from "node:assert/strict";
import {
    authorizeDevicePrincipal,
    checkApiCredentialAsync,
    checkPasswordAuth,
    safeEqual,
    RateLimiter
} from "../src/api/auth";
import type { DeviceCredentialAuthority } from "../src/api/authPrincipal";
import { composeBackendAccess } from "../src/bootstrap/composeBackendAccess";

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

test("reserved device bearers never fall through to shared-password authority", async () => {
    const token = `bbd_device_v1_${"A".repeat(43)}`;
    const limiter = new TrackingRateLimiter(1, 1_000, () => 0);
    const deviceCredentials = {
        authenticate: () => null,
        authorize: () => ({ result: "unauthorized" as const })
    };

    assert.deepEqual(await checkApiCredentialAsync(token, token, "client", limiter, deviceCredentials), {
        result: "unauthorized"
    });
    assert.deepEqual(limiter.calls, [], "device bearer failures do not enter the password limiter");
    assert.deepEqual(
        await checkApiCredentialAsync("legacy-password", "legacy-password", "client", limiter, deviceCredentials),
        { result: "ok", principal: { kind: "shared-password" } }
    );
    assert.throws(
        () =>
            composeBackendAccess({
                runtimeOptions: { password: token },
                configStore: { getConfig: () => ({ socketPort: 1234 }) }
            } as never),
        /reserved paired-device credential format/
    );
});

test("the async shared-password authority is fail-closed and keeps device tokens out of its oracle", async () => {
    const limiter = new TrackingRateLimiter(2, 1_000, () => 0);
    const candidates: Array<string | undefined> = [];
    const verify = async (candidate: string | undefined) => {
        candidates.push(candidate);
        return candidate === "correct" ? ("ok" as const) : ("unauthorized" as const);
    };
    const deviceCredentials = {
        authenticate: () => null,
        authorize: () => ({ result: "unauthorized" as const })
    };

    assert.deepEqual(
        await checkApiCredentialAsync(
            "correct",
            "ignored-plaintext",
            "client",
            limiter,
            deviceCredentials,
            false,
            verify
        ),
        { result: "ok", principal: { kind: "shared-password" } }
    );
    assert.deepEqual(
        await checkApiCredentialAsync("wrong", "wrong", "client", limiter, deviceCredentials, false, verify),
        { result: "unauthorized" }
    );
    const reserved = `bbd_device_v1_${"D".repeat(43)}`;
    assert.deepEqual(
        await checkApiCredentialAsync(reserved, reserved, "client", limiter, deviceCredentials, false, verify),
        { result: "unauthorized" }
    );
    assert.deepEqual(candidates, ["correct", "wrong"], "reserved device bearers never reach the password verifier");
});

test("a revoked bearer is admitted only by the explicit self-revocation gate", async () => {
    const token = `bbd_device_v1_${"R".repeat(43)}`;
    const deviceCredentials = {
        authenticate: () => null,
        authenticateForSelfRevocation: (presented: string | undefined) =>
            presented === token
                ? {
                      credentialId: "00000000-0000-4000-8000-000000000001",
                      deviceId: "00000000-0000-4000-8000-000000000002",
                      scopes: ["push:self" as const]
                  }
                : null,
        authorize: () => ({ result: "unauthorized" as const }),
        authorizeForSelfRevocation: () => ({ result: "ok" as const })
    };

    assert.deepEqual(await checkApiCredentialAsync(token, "password", "client", undefined, deviceCredentials), {
        result: "unauthorized"
    });
    const admitted = await checkApiCredentialAsync(token, "password", "client", undefined, deviceCredentials, true);
    assert.equal(admitted.result, "ok");
    assert.equal(
        admitted.result === "ok" && admitted.principal.kind === "device" && admitted.principal.revocationOnly,
        true
    );
    if (admitted.result !== "ok" || admitted.principal.kind !== "device") return;
    assert.equal(authorizeDevicePrincipal(admitted.principal, ["push:self"], deviceCredentials), "unauthorized");
    assert.equal(authorizeDevicePrincipal(admitted.principal, ["push:self"], deviceCredentials, true), "ok");
});

test("a device bearer, valid or revoked, never clears a shared-password lockout", async () => {
    const limiter = new TrackingRateLimiter(2, 60_000, () => 0);
    limiter.recordFailure("client");
    limiter.recordFailure("client");
    limiter.calls.length = 0;
    // Built at run time so the repository never holds anything that looks like a real bearer.
    const valid = `bbd_device_v1_${"V".repeat(43)}`;
    const revoked = `bbd_device_v1_${"R".repeat(43)}`;
    const identity = {
        credentialId: "00000000-0000-4000-8000-000000000001",
        deviceId: "00000000-0000-4000-8000-000000000002",
        scopes: ["push:self" as const]
    };
    const deviceCredentials: DeviceCredentialAuthority = {
        authenticate: presented => (presented === valid ? identity : null),
        authenticateForSelfRevocation: presented => (presented === revoked ? identity : null),
        authorize: () => ({ result: "ok" }),
        authorizeForSelfRevocation: () => ({ result: "ok" })
    };
    const passwordNeverAccepted = async () => "unauthorized" as const;

    assert.equal((await checkApiCredentialAsync(valid, "secret", "client", limiter, deviceCredentials)).result, "ok");
    assert.equal(
        (await checkApiCredentialAsync(revoked, "secret", "client", limiter, deviceCredentials, true)).result,
        "ok"
    );
    assert.equal(
        (
            await checkApiCredentialAsync(
                valid,
                "secret",
                "client",
                limiter,
                deviceCredentials,
                false,
                passwordNeverAccepted
            )
        ).result,
        "ok"
    );
    assert.equal(
        (
            await checkApiCredentialAsync(
                revoked,
                "secret",
                "client",
                limiter,
                deviceCredentials,
                true,
                passwordNeverAccepted
            )
        ).result,
        "ok"
    );

    assert.equal(
        limiter.calls.some(call => call.startsWith("reset:")),
        false,
        "device sign-in must not clear the address's password-guess record"
    );
    assert.equal(
        checkPasswordAuth("secret", "secret", "client", limiter),
        "locked",
        "a lost phone's revoked bearer cannot unlock password guessing"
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

test("checkApiCredentialAsync reports a busy authority as unavailable without recording a failure", async () => {
    const limiter = new RateLimiter(1);
    const busy = await checkApiCredentialAsync("candidate", "", "1.2.3.4", limiter, undefined, false, async () => "busy");
    assert.deepEqual(busy, { result: "unavailable" });
    assert.equal(limiter.isLocked("1.2.3.4"), false, "an unchecked candidate costs the caller nothing");
    const denied = await checkApiCredentialAsync(
        "candidate",
        "",
        "1.2.3.4",
        limiter,
        undefined,
        false,
        async () => "unauthorized"
    );
    assert.deepEqual(denied, { result: "unauthorized" });
    assert.equal(limiter.isLocked("1.2.3.4"), true, "a checked wrong candidate still counts");
});
