import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageRemoteDeleteSender,
    IMessageRemoteDeleteInvalidTargetError,
    IMessageRemoteDeleteOutcomeUnknownError,
    IMessageRemoteDeleteRejectedError,
    IMessageRemoteDeleteUnavailableError,
    type IMessageRemoteDeleteRequest
} from "../src/private-api/IMessageRemoteDeleteSender";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const validInput: IMessageRemoteDeleteRequest = {
    chatGuid: "iMessage;+;group-guid",
    messageGuid: "target-message-guid"
};

test("whole-message remote delete emits only the dedicated exact helper frame", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageRemoteDeleteSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: validInput.messageGuid, data: { deleted: true } };
            }
        },
        true
    );

    assert.deepEqual(await sender.deleteMessage(validInput), { guid: validInput.messageGuid });
    assert.deepEqual(requests, [
        {
            request: {
                action: "delete-narrow-whole-message",
                data: validInput
            },
            timeoutMs: 5_000
        }
    ]);
});

test("whole-message remote delete rejects malformed, part-level, and unsupported chat shapes", async t => {
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        { name: "unsupported any group", input: { ...validInput, chatGuid: "any;+;group" } },
        { name: "control in chat", input: { ...validInput, chatGuid: "iMessage;-;bad\nchat" } },
        { name: "blank target", input: { ...validInput, messageGuid: " " } },
        { name: "part deletion", input: { ...validInput, partIndex: 0 } }
    ];

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            let calls = 0;
            const sender = new HelperIMessageRemoteDeleteSender(
                {
                    isConnected: () => true,
                    send: async () => {
                        calls += 1;
                        return { identifier: validInput.messageGuid, data: { deleted: true } };
                    }
                },
                true
            );
            await assert.rejects(
                sender.deleteMessage(fixture.input as unknown as IMessageRemoteDeleteRequest),
                IMessageRemoteDeleteInvalidTargetError
            );
            assert.equal(calls, 0);
        });
    }
});

test("remote delete distinguishes pre-dispatch rejection from post-dispatch uncertainty without retry", async () => {
    let response: TransportResponse = {
        error: "invalid remote delete request",
        extra: { dispatchState: "not_dispatched" }
    };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageRemoteDeleteSender(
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

    await assert.rejects(sender.deleteMessage(validInput), IMessageRemoteDeleteRejectedError);
    response = { error: "remote delete outcome unknown", extra: { dispatchState: "outcome_unknown" } };
    await assert.rejects(sender.deleteMessage(validInput), IMessageRemoteDeleteOutcomeUnknownError);
    response = { identifier: validInput.messageGuid };
    await assert.rejects(sender.deleteMessage(validInput), IMessageRemoteDeleteOutcomeUnknownError);
    response = { identifier: "wrong-guid", data: { deleted: true } };
    await assert.rejects(sender.deleteMessage(validInput), IMessageRemoteDeleteOutcomeUnknownError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.deleteMessage(validInput), IMessageRemoteDeleteUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.deleteMessage(validInput), IMessageRemoteDeleteOutcomeUnknownError);
    assert.equal(calls, 6, "each user request dispatches at most once");

    const disabled = new HelperIMessageRemoteDeleteSender(
        { isConnected: () => true, send: async () => ({}) },
        false
    );
    await assert.rejects(disabled.deleteMessage(validInput), IMessageRemoteDeleteUnavailableError);
});
