import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHandleOperations } from "../src/api/operations/handleOperations";
import { executeOperation } from "../src/api/execute";
import { MessageSender } from "../src/messaging/MessageSender";
import { AppleScriptFallback, type AppleScriptRunner } from "../src/messaging/appleScriptFallback";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = {};
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return this.response;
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
    const ops = buildHandleOperations({ sender });
    return { transport, op: ops.find(o => o.name === "check-imessage-availability")! };
}

test("availability: email address routes with aliasType=email and passes available=true through", async () => {
    const { transport, op } = setup();
    // The real helper replies `{ transactionId, available }` — a TOP-LEVEL sibling —
    // which FramedUdsTransport surfaces as `extra` (see transport.test.ts).
    transport.response = { extra: { available: true } };

    const r = await executeOperation(op, { input: { address: "user@example.com" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { available: true });
    assert.equal(transport.requests.length, 1);
    assert.equal(transport.requests[0]!.action, "check-imessage-availability");
    assert.deepEqual(transport.requests[0]!.data, { address: "user@example.com", aliasType: "email" });
});

test("availability: phone address routes with aliasType=phone; false stays false", async () => {
    const { transport, op } = setup();
    transport.response = { extra: { available: false } };

    const r = await executeOperation(op, { input: { address: "+15551234567" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { available: false });
    assert.deepEqual(transport.requests[0]!.data, { address: "+15551234567", aliasType: "phone" });
});

test("availability: a reply missing the key normalizes to available=false (never undefined)", async () => {
    const { transport, op } = setup();
    transport.response = {}; // helper acked but sent no `available`

    const r = await executeOperation(op, { input: { address: "user@example.com" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { available: false });
});

test("availability errors cleanly when the helper isn't connected", async () => {
    const { transport, op } = setup(false);

    const r = await executeOperation(op, { input: { address: "user@example.com" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /requires the Private API/);
    assert.equal(transport.requests.length, 0);
});

test("availability: a helper-side error surfaces as a 500 envelope", async () => {
    const { transport, op } = setup();
    transport.response = { error: "IDS query failed" };

    const r = await executeOperation(op, { input: { address: "user@example.com" }, credential: "pw" }, ctx, auth);

    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /IDS query failed/);
});

test("availability validates input: missing address is a 400", async () => {
    const { op } = setup();
    const r = await executeOperation(op, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 400);
});
