import { test } from "node:test";
import assert from "node:assert/strict";
import { HELPER_PROTOCOL_VERSION, type HelperHandshake } from "../src/helper/index";

// helper/index.ts is otherwise compile-time-only (HelperHandshake / HelperRequest /
// HelperMessage are interfaces with no runtime footprint). The single runtime export is
// this negotiated protocol version, which the dylib and daemon must agree on byte-for-byte.
test("helper protocol v3 requires an explicit Messages or FaceTime process role", () => {
    assert.equal(HELPER_PROTOCOL_VERSION, 3);
    assert.equal(typeof HELPER_PROTOCOL_VERSION, "number");

    const handshakes = [
        { protocolVersion: HELPER_PROTOCOL_VERSION, secret: "messages-secret", process: "messages" },
        { protocolVersion: HELPER_PROTOCOL_VERSION, secret: "facetime-secret", process: "facetime" }
    ] satisfies HelperHandshake[];
    assert.deepEqual(
        handshakes.map(handshake => handshake.process),
        ["messages", "facetime"]
    );
});
