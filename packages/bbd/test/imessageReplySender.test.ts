import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageReplySender,
    IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES
} from "../src/private-api/IMessageReplySender";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

class FakeTransport {
    connected = true;
    requests: TransportRequest[] = [];

    isConnected(): boolean {
        return this.connected;
    }

    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return { identifier: "new-message-guid" };
    }
}

const validInput = {
    chatGuid: "iMessage;-;+15551234567",
    messageGuid: "target-message-guid",
    partIndex: 0,
    text: "A plain reply"
};

test("reply sender emits only the fixed part-zero helper frame", async () => {
    const transport = new FakeTransport();
    const sender = new HelperIMessageReplySender(transport);

    assert.deepEqual(await sender.sendReply(validInput), { identifier: "new-message-guid" });
    assert.deepEqual(transport.requests, [
        {
            action: "send-narrow-reply",
            data: {
                chatGuid: validInput.chatGuid,
                selectedMessageGuid: validInput.messageGuid,
                partIndex: 0,
                message: validInput.text
            }
        }
    ]);
});

test("reply sender rejects malformed and widened inputs before transport", async t => {
    const cases: Array<{ name: string; input: Record<string, unknown> }> = [
        { name: "group chat", input: { ...validInput, chatGuid: "iMessage;+;group" } },
        { name: "control in chat", input: { ...validInput, chatGuid: "iMessage;-;bad\nchat" } },
        { name: "blank target", input: { ...validInput, messageGuid: " " } },
        { name: "control in target", input: { ...validInput, messageGuid: "bad\ntarget" } },
        { name: "nonzero part", input: { ...validInput, partIndex: 1 } },
        { name: "blank text", input: { ...validInput, text: " \n " } },
        { name: "NUL text", input: { ...validInput, text: "bad\0text" } },
        { name: "oversized text", input: { ...validInput, text: "a".repeat(IMESSAGE_REPLY_TEXT_MAX_UTF8_BYTES + 1) } },
        { name: "extra field", input: { ...validInput, effectId: "not-admitted" } }
    ];

    for (const fixture of cases) {
        await t.test(fixture.name, async () => {
            const transport = new FakeTransport();
            const sender = new HelperIMessageReplySender(transport);
            await assert.rejects(
                () => sender.sendReply(fixture.input as typeof validInput),
                error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
            );
            assert.equal(transport.requests.length, 0);
        });
    }
});

test("reply sender fails closed while the helper is disconnected", async () => {
    const transport = new FakeTransport();
    transport.connected = false;
    const sender = new HelperIMessageReplySender(transport);

    await assert.rejects(
        () => sender.sendReply(validInput),
        error => error instanceof PrivateApiTransportError && error.dispatchState === "not_dispatched"
    );
    assert.equal(transport.requests.length, 0);
});
