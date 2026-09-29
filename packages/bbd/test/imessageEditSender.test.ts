import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageEditSender,
    IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES,
    IMessageEditInvalidTargetError,
    IMessageEditOutcomeUnknownError,
    IMessageEditRejectedError,
    IMessageEditUnavailableError
} from "../src/private-api/IMessageEditSender";
import { PrivateApiTransportError, type TransportRequest, type TransportResponse } from "../src/private-api/PrivateApiTransport";

const validInput = {
    chatGuid: "iMessage;-;+15551234567",
    messageGuid: "target-message-guid",
    partIndex: 0,
    editedText: "Corrected text"
};

test("narrow iMessage edit emits only the fixed part-zero helper frame", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageEditSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: validInput.messageGuid };
            }
        },
        true
    );

    assert.deepEqual(await sender.editMessage(validInput), { guid: validInput.messageGuid });
    assert.deepEqual(requests, [
        {
            request: {
                action: "edit-narrow-message",
                data: {
                    chatGuid: validInput.chatGuid,
                    messageGuid: validInput.messageGuid,
                    editedMessage: validInput.editedText,
                    backwardsCompatibilityMessage: validInput.editedText,
                    partIndex: 0
                }
            },
            timeoutMs: 5_000
        }
    ]);
});

test("narrow iMessage edit rejects malformed or widened input before dispatch", async t => {
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        { name: "group chat", input: { ...validInput, chatGuid: "iMessage;+;group" } },
        { name: "blank target", input: { ...validInput, messageGuid: " " } },
        { name: "nonzero part", input: { ...validInput, partIndex: 1 } },
        { name: "blank edit", input: { ...validInput, editedText: " \n " } },
        { name: "NUL edit", input: { ...validInput, editedText: "bad\0text" } },
        {
            name: "oversized edit",
            input: { ...validInput, editedText: "a".repeat(IMESSAGE_EDIT_TEXT_MAX_UTF8_BYTES + 1) }
        },
        { name: "legacy widening", input: { ...validInput, backwardsCompatText: "different text" } }
    ];

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            let calls = 0;
            const sender = new HelperIMessageEditSender(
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
                () => sender.editMessage(fixture.input as typeof validInput),
                IMessageEditInvalidTargetError
            );
            assert.equal(calls, 0);
        });
    }
});

test("narrow iMessage edit distinguishes unavailable, rejected, and unknown outcomes without retry", async () => {
    let response: TransportResponse = { error: "definite helper rejection" };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageEditSender(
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

    await assert.rejects(sender.editMessage(validInput), IMessageEditRejectedError);
    response = { error: "edit dispatch outcome unknown" };
    await assert.rejects(sender.editMessage(validInput), IMessageEditOutcomeUnknownError);
    response = { identifier: "wrong-guid" };
    await assert.rejects(sender.editMessage(validInput), IMessageEditOutcomeUnknownError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.editMessage(validInput), IMessageEditUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.editMessage(validInput), IMessageEditOutcomeUnknownError);
    assert.equal(calls, 5, "every call attempts transport once and ambiguous outcomes are never retried");

    const disabled = new HelperIMessageEditSender({ isConnected: () => true, send: async () => ({}) }, false);
    await assert.rejects(disabled.editMessage(validInput), IMessageEditUnavailableError);
});
