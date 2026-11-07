import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createAdminContractClient,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    PrivateApiStatusSchema
} from "../src/index";

const states = ["unavailable", "not_listening", "waiting_for_authentication", "authenticated"] as const;

test("current Messages helper state is separate from unchanged legacy status", async () => {
    for (const state of states) {
        const response = {
            ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
            messages_helper: { state }
        };
        assert.equal(PrivateApiStatusSchema.safeParse(response).success, true, state);
        const snapshot = await createAdminContractClient(async () => response).getPrivateApiStatus();
        assert.deepEqual(snapshot, response);
        assert.equal(snapshot.available, false, "the retired transport remains unavailable");
        assert.equal(snapshot.connected, false, "authentication does not promote the retired transport");
    }
});

test("old status responses may omit current helper state without inventing a connection result", async () => {
    const response = structuredClone(PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE);
    assert.equal(PrivateApiStatusSchema.safeParse(response).success, true);
    const result = await createAdminContractClient(async () => response).getPrivateApiStatus();
    assert.equal(Object.hasOwn(result, "messages_helper"), false);
});

// The daemon checks its answer against this schema before sending it, so the dashboard does not
// check it again.
test("the server rejects malformed or private current-helper details", () => {
    for (const messages_helper of [
        null,
        true,
        [],
        {},
        "authenticated",
        { state: null },
        { state: true },
        { state: "connected" },
        { state: "authenticated", credential: "PRIVATE_HELPER_CREDENTIAL_CANARY" },
        { state: "authenticated", helperPath: "PRIVATE_HELPER_PATH_CANARY" },
        { state: "authenticated", authenticated: true }
    ]) {
        const response = { ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE, messages_helper };
        assert.equal(PrivateApiStatusSchema.safeParse(response).success, false);
    }
});
