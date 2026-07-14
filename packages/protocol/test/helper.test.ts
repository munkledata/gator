import { test } from "node:test";
import assert from "node:assert/strict";
import { HELPER_PROTOCOL_VERSION } from "../src/helper/index";

// helper/index.ts is otherwise compile-time-only (HelperHandshake / HelperRequest /
// HelperMessage are interfaces with no runtime footprint). The single runtime export is
// this negotiated protocol version, which the dylib and daemon must agree on byte-for-byte.
test("HELPER_PROTOCOL_VERSION is the framed-Unix-socket version 2", () => {
    assert.equal(HELPER_PROTOCOL_VERSION, 2);
    assert.equal(typeof HELPER_PROTOCOL_VERSION, "number");
});
