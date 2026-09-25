import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageReadStateSender,
    IMessageReadStateInvalidTargetError,
    IMessageReadStateOutcomeUnknownError,
    IMessageReadStateRejectedError,
    IMessageReadStateUnavailableError
} from "../src/private-api/IMessageReadStateSender";
import { PrivateApiTransportError, type TransportRequest, type TransportResponse } from "../src/private-api/PrivateApiTransport";

const guid = "iMessage;-;+15551234567";

test("iMessage read state is default-off and admits only bounded one-to-one GUIDs", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const transport = {
        isConnected: () => true,
        send: async (request: TransportRequest, timeoutMs?: number): Promise<TransportResponse> => {
            requests.push({ request, timeoutMs });
            return {};
        }
    };
    const disabled = new HelperIMessageReadStateSender(transport, false);
    assert.equal(disabled.isConnected(), false);
    await assert.rejects(disabled.setReadState(guid, true), IMessageReadStateUnavailableError);

    const sender = new HelperIMessageReadStateSender(transport, true);
    for (const invalid of [
        "iMessage;+;group",
        "SMS;-;+15551234567",
        "any;-;",
        `iMessage;-;${"a".repeat(1025)}`,
        "iMessage;-;\nrecipient"
    ]) {
        await assert.rejects(sender.setReadState(invalid, true), IMessageReadStateInvalidTargetError);
    }
    assert.deepEqual(requests, []);

    await sender.setReadState(guid, true);
    await sender.setReadState(guid, false);
    assert.deepEqual(requests, [
        { request: { action: "mark-chat-read", data: { chatGuid: guid } }, timeoutMs: 5_000 },
        { request: { action: "mark-chat-unread", data: { chatGuid: guid } }, timeoutMs: 5_000 }
    ]);
});

test("iMessage read-state errors distinguish no dispatch, rejection, and unknown outcome", async () => {
    let failure: unknown;
    let responseError = "private helper detail must not be exposed";
    let calls = 0;
    const transport = {
        isConnected: () => true,
        send: async (): Promise<TransportResponse> => {
            calls += 1;
            if (failure) throw failure;
            return { error: responseError };
        }
    };
    const sender = new HelperIMessageReadStateSender(transport, true);
    await assert.rejects(sender.setReadState(guid, true), IMessageReadStateRejectedError);
    assert.equal(calls, 1);
    responseError = "Read-state was not confirmed";
    await assert.rejects(sender.setReadState(guid, true), IMessageReadStateOutcomeUnknownError);
    assert.equal(calls, 2);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.setReadState(guid, true), IMessageReadStateUnavailableError);
    assert.equal(calls, 3);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.setReadState(guid, true), IMessageReadStateOutcomeUnknownError);
    assert.equal(calls, 4, "each call is dispatched at most once; ambiguous outcomes are never retried");
});
