import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageUnsendSender,
    IMessageUnsendInvalidTargetError,
    IMessageUnsendOutcomeUnknownError,
    IMessageUnsendRejectedError,
    IMessageUnsendUnavailableError
} from "../src/private-api/IMessageUnsendSender";
import { PrivateApiTransportError, type TransportRequest, type TransportResponse } from "../src/private-api/PrivateApiTransport";

const validInput = {
    chatGuid: "iMessage;-;+15551234567",
    messageGuid: "target-message-guid",
    partIndex: 0
};

test("narrow iMessage unsend emits only the fixed part-zero helper frame", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageUnsendSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: validInput.messageGuid };
            }
        },
        true
    );

    assert.deepEqual(await sender.unsendMessage(validInput), { guid: validInput.messageGuid });
    assert.deepEqual(requests, [
        {
            request: {
                action: "unsend-narrow-message",
                data: {
                    chatGuid: validInput.chatGuid,
                    messageGuid: validInput.messageGuid,
                    partIndex: 0
                }
            },
            timeoutMs: 5_000
        }
    ]);
});

test("narrow iMessage unsend rejects malformed or widened input before dispatch", async t => {
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        { name: "group chat", input: { ...validInput, chatGuid: "iMessage;+;group" } },
        { name: "control in chat", input: { ...validInput, chatGuid: "iMessage;-;bad\nchat" } },
        { name: "blank target", input: { ...validInput, messageGuid: " " } },
        { name: "control in target", input: { ...validInput, messageGuid: "bad\ntarget" } },
        { name: "nonzero part", input: { ...validInput, partIndex: 1 } },
        { name: "boolean part", input: { ...validInput, partIndex: false } },
        { name: "extra field", input: { ...validInput, reason: "not admitted" } }
    ];

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            let calls = 0;
            const sender = new HelperIMessageUnsendSender(
                {
                    isConnected: () => true,
                    send: async (): Promise<TransportResponse> => {
                        calls += 1;
                        return { identifier: validInput.messageGuid };
                    }
                },
                true
            );
            await assert.rejects(
                () => sender.unsendMessage(fixture.input as typeof validInput),
                IMessageUnsendInvalidTargetError
            );
            assert.equal(calls, 0);
        });
    }
});

test("narrow iMessage unsend distinguishes unavailable, rejected, and unknown outcomes without retry", async () => {
    let response: TransportResponse = { error: "definite helper rejection" };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageUnsendSender(
        {
            isConnected: () => true,
            send: async () => {
                calls += 1;
                if (failure) throw failure;
                return response;
            }
        },
        true
    );

    await assert.rejects(sender.unsendMessage(validInput), IMessageUnsendRejectedError);
    response = { error: "unsend dispatch outcome unknown" };
    await assert.rejects(sender.unsendMessage(validInput), IMessageUnsendOutcomeUnknownError);
    response = { identifier: "wrong-guid" };
    await assert.rejects(sender.unsendMessage(validInput), IMessageUnsendOutcomeUnknownError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.unsendMessage(validInput), IMessageUnsendUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.unsendMessage(validInput), IMessageUnsendOutcomeUnknownError);
    assert.equal(calls, 5, "every call attempts transport once and ambiguous outcomes are never retried");

    const disabled = new HelperIMessageUnsendSender({ isConnected: () => true, send: async () => ({}) }, false);
    await assert.rejects(disabled.unsendMessage(validInput), IMessageUnsendUnavailableError);
});
