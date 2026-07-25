import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIcloudOperations } from "../src/api/operations/icloudOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import type {
    PrivateApiTransport,
    TransportRequest,
    TransportResponse
} from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = {};
    // Optional per-action override; when unset for an action, `response` answers it.
    responseByAction: Partial<Record<string, TransportResponse>> = {};
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return this.responseByAction[req.action] ?? this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

class FakeRunner implements AppleScriptRunner {
    async run(): Promise<string> {
        return "";
    }
}

function setup(connected = true) {
    const transport = new FakeTransport();
    transport.connected = connected;
    const sender = new MessageSender(transport, new AppleScriptFallback(new FakeRunner(), silent), silent);
    const ops = buildIcloudOperations({ sender });
    return {
        transport,
        get: ops.find(o => o.name === "icloud-account-info")!,
        post: ops.find(o => o.name === "icloud-set-alias")!
    };
}

// A representative helper reply: the account dict nests under `data` (bbd's transport surfaces the
// helper's `data` field as TransportResponse.data), with snake_case keys and vetted_aliases as
// {Alias}-objects — exactly the shape `get-account-info` returns on-device.
const HELPER_ACCOUNT = {
    apple_id: "ada@icloud.com",
    account_name: "Ada Lovelace",
    active_alias: "+15551230000",
    aliases: ["+15551230000", "ada@icloud.com", "ada@example.com"],
    vetted_aliases: [{ Alias: "+15551230000" }, { Alias: "ada@icloud.com" }],
    login_status_message: "Logged in"
};

test("GET account: normalizes the helper's snake_case dict to the app's camelCase AccountInfo", async () => {
    const { transport, get } = setup();
    transport.response = { data: HELPER_ACCOUNT };

    const r = await executeOperation(get, { input: {}, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 200);
    assert.deepEqual(r.data, {
        appleId: "ada@icloud.com",
        displayName: "Ada Lovelace",
        activeAlias: "+15551230000",
        aliases: ["+15551230000", "ada@icloud.com", "ada@example.com"],
        vettedAliases: ["+15551230000", "ada@icloud.com"], // {Alias} objects flattened to strings
        loginStatusMessage: "Logged in"
    });
    assert.equal(transport.requests.length, 1);
    assert.equal(transport.requests[0]!.action, "get-account-info");
});

test("GET account: a reply missing keys normalizes to nulls + empty arrays (never undefined)", async () => {
    const { transport, get } = setup();
    transport.response = { data: {} }; // helper acked but sent an empty dict

    const r = await executeOperation(get, { input: {}, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 200);
    assert.deepEqual(r.data, {
        appleId: null,
        displayName: null,
        activeAlias: null,
        aliases: [],
        vettedAliases: [],
        loginStatusMessage: null
    });
});

test("GET account: errors cleanly when the helper isn't connected (500, no request sent)", async () => {
    const { transport, get } = setup(false);

    const r = await executeOperation(get, { input: {}, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /requires the Private API/);
    assert.equal(transport.requests.length, 0);
});

test("GET account: a connected helper that returns an error surfaces it as a 500", async () => {
    const { transport, get } = setup();
    transport.response = { error: "helper failed" }; // connected, but the helper rejected the call

    const r = await executeOperation(get, { input: {}, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /helper failed/);
    // Distinct from the disconnected case: the request WAS dispatched to the helper.
    assert.equal(transport.requests.length, 1);
    assert.equal(transport.requests[0]!.action, "get-account-info");
});

test("POST alias: the helper rejecting modify-active-alias surfaces as a 500 (after a good vet read)", async () => {
    const { transport, post } = setup();
    // Vet read succeeds so we reach the modify step; the modify step is rejected by the helper.
    transport.response = { data: HELPER_ACCOUNT };
    transport.responseByAction["modify-active-alias"] = { error: "alias change rejected on-device" };

    const r = await executeOperation(post, { input: { alias: "ada@icloud.com" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /alias change rejected on-device/);
    // Both steps were attempted: the account read (to vet) then the rejected modify.
    assert.equal(transport.requests.length, 2);
    assert.equal(transport.requests[0]!.action, "get-account-info");
    assert.equal(transport.requests[1]!.action, "modify-active-alias");
});

test("POST alias: a vetted alias is validated, set, and echoed back", async () => {
    const { transport, post } = setup();
    transport.response = { data: HELPER_ACCOUNT }; // same reply answers get-account-info + the ack

    const r = await executeOperation(post, { input: { alias: "ada@icloud.com" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { activeAlias: "ada@icloud.com" });
    // It fetches the account (to vet) THEN modifies — assert both actions in order.
    assert.equal(transport.requests.length, 2);
    assert.equal(transport.requests[0]!.action, "get-account-info");
    assert.equal(transport.requests[1]!.action, "modify-active-alias");
    assert.deepEqual(transport.requests[1]!.data, { alias: "ada@icloud.com" });
});

test("POST alias: a non-vetted alias is rejected (500) and never sent to the helper", async () => {
    const { transport, post } = setup();
    transport.response = { data: HELPER_ACCOUNT };

    const r = await executeOperation(post, { input: { alias: "not-mine@example.com" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /not enabled/);
    // Only the account read happened — no modify-active-alias was dispatched.
    assert.equal(transport.requests.length, 1);
    assert.equal(transport.requests[0]!.action, "get-account-info");
});

test("POST alias: an empty alias is a 400 (input validation)", async () => {
    const { post } = setup();
    const r = await executeOperation(post, { input: { alias: "" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 400);
});
