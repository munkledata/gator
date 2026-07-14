import { test } from "node:test";
import assert from "node:assert/strict";
import { callPrivateApi } from "../src/private-api/call";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";

class FakeTransport implements PrivateApiTransport {
    connected = true;
    lastRequest?: TransportRequest;
    response: TransportResponse = { identifier: "GUID-1" };
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.lastRequest = req;
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

test("callPrivateApi forwards action + data and returns the response", async () => {
    const t = new FakeTransport();
    const res = await callPrivateApi(t, "leave-chat", { chatGuid: "c" });
    assert.equal(res.identifier, "GUID-1");
    assert.equal(t.lastRequest?.action, "leave-chat");
    assert.deepEqual(t.lastRequest?.data, { chatGuid: "c" });
});

test("data defaults to an empty object when omitted", async () => {
    const t = new FakeTransport();
    await callPrivateApi(t, "ping");
    assert.deepEqual(t.lastRequest?.data, {});
});

test("a disconnected helper throws a clean, action-named message (no send attempted)", async () => {
    const t = new FakeTransport();
    t.connected = false;
    await assert.rejects(() => callPrivateApi(t, "start-facetime"), /"start-facetime" requires the Private API/);
    assert.equal(t.lastRequest, undefined);
});

test("a helper-reported error surfaces as a throw", async () => {
    const t = new FakeTransport();
    t.response = { error: "no such chat" };
    await assert.rejects(() => callPrivateApi(t, "leave-chat", { chatGuid: "c" }), /no such chat/);
});
