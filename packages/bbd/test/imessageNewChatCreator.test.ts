import assert from "node:assert/strict";
import { test } from "node:test";
import { HelperIMessageNewChatCreator } from "../src/private-api/IMessageNewChatCreator";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

test("new-chat creator dispatches one fixed plain iMessage command", async () => {
    const requests: TransportRequest[] = [];
    const creator = new HelperIMessageNewChatCreator({
        isConnected: () => true,
        send: async request => {
            requests.push(request);
            return { data: { chatGuid: "iMessage;-;+15551234567" } };
        }
    });

    const response = await creator.createChat({
        addresses: ["+15551234567"],
        service: "iMessage",
        message: "Hello",
        tempGuid: "first-attempt"
    });
    assert.deepEqual(response, { data: { chatGuid: "iMessage;-;+15551234567" } });
    assert.deepEqual(requests, [
        {
            action: "create-chat",
            data: {
                addresses: ["+15551234567"],
                service: "iMessage",
                message: "Hello",
                tempGuid: "first-attempt"
            }
        }
    ]);

    for (const invalid of [
        { addresses: ["+15551234567", "+15557654321"], service: "iMessage", message: "Hello", tempGuid: "group" },
        { addresses: ["5551234567"], service: "iMessage", message: "Hello", tempGuid: "local-number" },
        { addresses: ["+15551234567"], service: "SMS", message: "Hello", tempGuid: "sms" },
        { addresses: ["+15551234567"], message: "Hello" },
        { addresses: ["+15551234567"], service: "iMessage", message: "", tempGuid: "empty" },
        { addresses: ["+15551234567"], service: "iMessage", message: "  ", tempGuid: "blank" },
        { addresses: ["+15551234567"], service: "iMessage", message: "Hello", tempGuid: "  " },
        { addresses: ["+15551234567"], service: "iMessage", message: "x".repeat(65_537), tempGuid: "large" },
        { addresses: ["+15551234567"], service: "iMessage", message: "Hello", tempGuid: "extra", effectId: "effect" }
    ]) {
        await assert.rejects(
            creator.createChat(invalid),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
    }
    assert.equal(requests.length, 1, "invalid input never reaches the helper");
});

test("new-chat creator fails closed before dispatch when helper is disconnected", async () => {
    let sent = false;
    const creator = new HelperIMessageNewChatCreator({
        isConnected: () => false,
        send: async (): Promise<TransportResponse> => {
            sent = true;
            return {};
        }
    });
    await assert.rejects(
        creator.createChat({
            addresses: ["a@example.com"],
            service: "iMessage",
            message: "Hello",
            tempGuid: "offline"
        }),
        error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
    );
    assert.equal(sent, false);
});
