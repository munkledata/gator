import assert from "node:assert/strict";
import test from "node:test";
import { composeRcsDeliveryErrorForwarder } from "../src/bootstrap/composeBackendBackgroundRuntime";

test("RCS delivery-error runtime forwarding preserves the exact attempt generation", () => {
    const released: unknown[][] = [];
    const emitted: unknown[][] = [];
    const forward = composeRcsDeliveryErrorForwarder({
        releaseFailedRcsAttempt: (...args) => released.push(args),
        emitRcsSendError: (...args) => emitted.push(args)
    });

    forward("temp-1", "RCS;-;conversation-1", 1, "attempt-1", 7);

    assert.deepEqual(released, [["temp-1", "attempt-1"]]);
    assert.deepEqual(emitted, [["temp-1", "RCS;-;conversation-1", 1, false, "attempt-1", 7]]);
});
