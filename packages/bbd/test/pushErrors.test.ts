import { test } from "node:test";
import assert from "node:assert/strict";
import { PushHttpError, isDeadTargetError, pushErrorStatus } from "../src/notifications/pushErrors";

test("isDeadTargetError: ONLY 404 and 410 prune; every other status is kept", () => {
    for (const dead of [404, 410]) {
        assert.equal(isDeadTargetError(new PushHttpError("x", dead)), true, `${dead} is a dead target`);
    }
    // The dangerous false-positives: a config/auth/rate/transient error must NOT delete a live device.
    for (const keep of [400, 401, 403, 408, 429, 500, 502, 503]) {
        assert.equal(isDeadTargetError(new PushHttpError("x", keep)), false, `${keep} must be kept`);
    }
});

test("a PLAIN Error is NEVER a dead target, even if its text contains 'HTTP 404/410'", () => {
    // THE mass-delete guard: FCM's OAuth token-mint failure throws a plain Error like
    // "Google OAuth token request failed: HTTP 404: ..." when a proxy/WAF answers the token
    // endpoint with 404. That is NOT a dead device — and it fails identically for EVERY device, so
    // classifying it as dead would hard-delete the whole device table. Only the typed PushHttpError
    // (thrown at the real send-response check) may ever prune.
    assert.equal(isDeadTargetError(new Error("Google OAuth token request failed: HTTP 404: not found")), false);
    assert.equal(isDeadTargetError(new Error("Web Push send failed: HTTP 410: gone")), false);
    assert.equal(isDeadTargetError(new Error("ECONNRESET")), false);
    assert.equal(isDeadTargetError("some non-error value"), false);
    assert.equal(isDeadTargetError(undefined), false);
});

test("pushErrorStatus reads the status ONLY from the typed PushHttpError", () => {
    assert.equal(pushErrorStatus(new PushHttpError("x", 410)), 410);
    // A plain Error with an embedded status is intentionally NOT parsed (see the guard above).
    assert.equal(pushErrorStatus(new Error("... HTTP 404: ...")), undefined);
    assert.equal(pushErrorStatus(new Error("no status here")), undefined);
});
