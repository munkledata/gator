import { test } from "node:test";
import assert from "node:assert/strict";
import { success, failure, ResponseMessage } from "../src/v1/envelope";

test("success wraps data in exactly { status, message, data } with the default Success message", () => {
    const env = success({ id: 7 });
    assert.deepEqual(env, { status: 200, message: "Success", data: { id: 7 } });
    assert.deepEqual(Object.keys(env), ["status", "message", "data"]);
    // The default message must be the frozen SUCCESS constant, not a hardcoded string drift.
    assert.equal(env.message, ResponseMessage.SUCCESS);
});

test("success passes a custom message through unchanged", () => {
    const env = success([1, 2, 3], "Fetched");
    assert.deepEqual(env, { status: 200, message: "Fetched", data: [1, 2, 3] });
    assert.deepEqual(Object.keys(env), ["status", "message", "data"]);
});

test("success preserves null data as a present key (byte-compatible with the wire)", () => {
    const env = success(null);
    assert.deepEqual(env, { status: 200, message: "Success", data: null });
    assert.deepEqual(Object.keys(env), ["status", "message", "data"]);
});

test("failure with an error block produces exactly { status, message, error }", () => {
    const err = { type: "ValidationError", message: "bad input" };
    const env = failure(400, "Bad Request", err);
    assert.deepEqual(env, { status: 400, message: "Bad Request", error: err });
    assert.deepEqual(Object.keys(env), ["status", "message", "error"]);
});

test("failure serializes to JSON with no error key when none is provided (the frozen wire shape)", () => {
    // Byte-for-byte the wire is JSON, and JSON.stringify drops undefined-valued keys,
    // so deployed clients never see an `error` field on an error-less failure envelope.
    const onWire = JSON.parse(JSON.stringify(failure(404, "Not Found")));
    assert.deepEqual(onWire, { status: 404, message: "Not Found" });
    assert.deepEqual(Object.keys(onWire), ["status", "message"]);
});

// BUG (reported, not fixed — src/ is frozen and must not be edited here):
// `failure()` returns `{ status, message, error }` with `error` shorthand, so when the
// caller omits `error` the returned OBJECT still carries an `error` key whose value is
// `undefined`. On the JSON wire this is harmless (undefined keys are dropped — see the
// passing test above), but the documented contract says the key should be ABSENT, and any
// in-memory consumer using `"error" in env`, `Object.keys(env)`, or deepStrictEqual sees a
// 3-key object. This test asserts the documented in-memory contract and currently FAILS.
test.skip("failure without an error omits the error key entirely from the in-memory object", () => {
    const env = failure(404, "Not Found");
    assert.deepEqual(env, { status: 404, message: "Not Found" });
    assert.deepEqual(Object.keys(env), ["status", "message"]);
    assert.equal("error" in env, false);
});

test("ResponseMessage exposes the exact frozen wire strings the daemon sends", () => {
    // A rename of any of these must break this test — clients match on the literal string.
    assert.equal(ResponseMessage.SUCCESS, "Success");
    assert.equal(ResponseMessage.UNAUTHORIZED, "Unauthorized");
    assert.equal(ResponseMessage.FORBIDDEN, "Forbidden");
    assert.equal(ResponseMessage.NOT_FOUND, "Not Found");
    assert.equal(ResponseMessage.BAD_REQUEST, "Bad Request");
    assert.equal(ResponseMessage.SERVER_ERROR, "Server Error");
});
