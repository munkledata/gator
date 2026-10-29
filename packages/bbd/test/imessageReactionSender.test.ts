import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageReactionSender,
    IMessageReactionUnavailableError
} from "../src/private-api/IMessageReactionSender";
import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type TransportRequest
} from "../src/private-api/PrivateApiTransport";

test("narrow iMessage reaction adapter dispatches only one classic command", async () => {
    const requests: TransportRequest[] = [];
    const adapter = new HelperIMessageReactionSender({
        isConnected: () => true,
        send: async request => {
            requests.push(request);
            return { identifier: "new-reaction-guid" };
        }
    });
    const input = {
        chatGuid: "iMessage;-;+15551234567",
        messageGuid: "target-guid",
        reactionType: "like",
        partIndex: 0
    };
    assert.deepEqual(await adapter.sendReaction(input), { identifier: "new-reaction-guid" });
    assert.deepEqual(requests, [
        {
            action: "send-narrow-reaction",
            data: {
                chatGuid: input.chatGuid,
                selectedMessageGuid: input.messageGuid,
                partIndex: 0,
                reactionType: "like"
            }
        }
    ]);
    await adapter.sendReaction({ ...input, reactionType: "-like" });
    assert.equal(requests.length, 2);
    for (const invalid of [
        { ...input, chatGuid: "iMessage;+;group" },
        { ...input, chatGuid: "SMS;-;+15551234567" },
        { ...input, messageGuid: "\n" },
        { ...input, partIndex: 1 },
        { ...input, reactionType: "emoji", emoji: "🎉" },
        { ...input, reactionType: "like", emoji: "🎉" }
    ]) {
        await assert.rejects(
            adapter.sendReaction(invalid),
            error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
        );
    }
    assert.equal(requests.length, 2, "invalid inputs never reach the helper socket");
});

test("narrow iMessage reaction adapter fails closed without a live connection", async () => {
    const adapter = new HelperIMessageReactionSender({
        isConnected: () => false,
        send: async () => assert.fail("must not dispatch")
    });
    await assert.rejects(
        adapter.sendReaction({
            chatGuid: "iMessage;-;+15551234567",
            messageGuid: "target-guid",
            reactionType: "love",
            partIndex: 0
        }),
        error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
    );
});

test("narrow iMessage reaction adapter maps a disconnect during the write to a typed 503", async () => {
    const input = {
        chatGuid: "iMessage;-;+15551234567",
        messageGuid: "target-guid",
        reactionType: "love",
        partIndex: 0
    };
    const dropped = new HelperIMessageReactionSender({
        isConnected: () => true,
        send: async () => {
            throw new PrivateApiTransportError("not_dispatched", "helper disconnected before request dispatch");
        }
    });
    await assert.rejects(dropped.sendReaction(input), error => {
        assert.ok(error instanceof IMessageReactionUnavailableError);
        assert.equal(error.status, 503);
        return true;
    });
    // A frame that was written keeps its own outcome; it is not relabelled as "unavailable".
    const written = new PrivateApiTransportError("outcome_unknown", "helper timed out");
    const unknown = new HelperIMessageReactionSender({
        isConnected: () => true,
        send: async () => {
            throw written;
        }
    });
    await assert.rejects(unknown.sendReaction(input), error => error === written);
    // The group-target guard's typed refusal is not relabelled as a retryable outage.
    const refusal = new PrivateApiGroupTargetRefusedError();
    const refused = new HelperIMessageReactionSender({
        isConnected: () => true,
        send: async () => {
            throw refusal;
        }
    });
    await assert.rejects(refused.sendReaction(input), error => error === refusal);
});
