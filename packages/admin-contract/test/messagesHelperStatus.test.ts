import assert from "node:assert/strict";
import { test } from "node:test";
import {
    AdminContractViolationError,
    createAdminContractClient,
    PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
    PrivateApiStatusSchema
} from "../src/index";

const states = ["unavailable", "not_listening", "waiting_for_authentication", "authenticated"] as const;

test("current Messages helper state is separate from unchanged legacy status and survives validation", async () => {
    for (const state of states) {
        const response = {
            ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE,
            messages_helper: { state }
        };
        assert.equal(PrivateApiStatusSchema.safeParse(response).success, true, state);
        const client = createAdminContractClient(async () => response);
        const snapshot = await client.getPrivateApiStatus();
        assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), response);
        assert.notEqual(snapshot.messages_helper, response.messages_helper);
        response.messages_helper.state = "unavailable";
        assert.equal(snapshot.messages_helper?.state, state, "the accepted result is detached from transport data");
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

test("server and browser reject malformed or private current-helper details identically", async () => {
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
        const error = await createAdminContractClient(async () => response)
            .getPrivateApiStatus()
            .catch((reason: unknown) => reason);
        assert.ok(error instanceof AdminContractViolationError);
        assert.doesNotMatch(String(error), /PRIVATE_HELPER/);
    }
});
