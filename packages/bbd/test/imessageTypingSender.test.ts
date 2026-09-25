import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageTypingSender,
    IMessageTypingInvalidTargetError,
    IMessageTypingOutcomeUnknownError,
    IMessageTypingRejectedError,
    IMessageTypingUnavailableError
} from "../src/private-api/IMessageTypingSender";
import { PrivateApiTransportError, type TransportRequest, type TransportResponse } from "../src/private-api/PrivateApiTransport";

const guid = "iMessage;-;+15551234567";

test("iMessage typing is default-off and validates a bounded one-to-one GUID before dispatch", async () => {
    const requests: TransportRequest[] = [];
    const transport = {
        isConnected: () => true,
        send: async (request: TransportRequest): Promise<TransportResponse> => {
            requests.push(request);
            return {};
        }
    };
    const disabled = new HelperIMessageTypingSender(transport, false);
    assert.equal(disabled.isConnected(), false);
    await assert.rejects(disabled.setTyping(guid, true), IMessageTypingUnavailableError);

    const sender = new HelperIMessageTypingSender(transport, true);
    for (const invalid of ["iMessage;+;group", "SMS;-;+15551234567", "any;-;", `iMessage;-;${"a".repeat(1025)}`, "iMessage;-;\nrecipient"]) {
        await assert.rejects(sender.setTyping(invalid, true), IMessageTypingInvalidTargetError);
    }
    assert.deepEqual(requests, []);
    await sender.setTyping(guid, true);
    await sender.setTyping(guid, false);
    assert.deepEqual(requests, [
        { action: "start-typing", data: { chatGuid: guid } },
        { action: "stop-typing", data: { chatGuid: guid } }
    ]);
});

test("iMessage typing errors distinguish no dispatch, explicit rejection, and unknown outcome", async () => {
    let failure: unknown;
    const transport = {
        isConnected: () => true,
        send: async (): Promise<TransportResponse> => {
            if (failure) throw failure;
            return { error: "private helper detail must not be exposed" };
        }
    };
    const sender = new HelperIMessageTypingSender(transport, true);
    await assert.rejects(sender.setTyping(guid, true), IMessageTypingRejectedError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.setTyping(guid, true), IMessageTypingUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.setTyping(guid, true), IMessageTypingOutcomeUnknownError);
});
