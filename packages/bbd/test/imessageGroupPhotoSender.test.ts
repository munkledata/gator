import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageGroupPhotoSender,
    IMessageGroupPhotoInvalidTargetError,
    IMessageGroupPhotoOutcomeUnknownError,
    IMessageGroupPhotoRejectedError,
    IMessageGroupPhotoUnavailableError
} from "../src/private-api/IMessageGroupPhotoSender";
import type { TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";

const guid = "iMessage;+;group-guid";
const filePath = "/tmp/gator-icon-01234567-89ab-cdef-0123-456789abcdef/group-icon.png";

class FakeTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = { identifier: guid, extra: { operation: "set" } };

    isConnected(): boolean {
        return this.connected;
    }

    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return this.response;
    }
}

test("narrow group-photo sender emits only the fixed set/remove commands and requires exact acknowledgements", async () => {
    const transport = new FakeTransport();
    const sender = new HelperIMessageGroupPhotoSender(transport, true);

    assert.deepEqual(await sender.setGroupPhoto({ chatGuid: guid, filePath }), { guid, operation: "set" });
    transport.response = { identifier: guid, extra: { operation: "remove" } };
    assert.deepEqual(await sender.removeGroupPhoto({ chatGuid: guid }), { guid, operation: "remove" });
    assert.deepEqual(transport.requests, [
        { action: "set-narrow-group-photo", data: { chatGuid: guid, filePath } },
        { action: "remove-narrow-group-photo", data: { chatGuid: guid } }
    ]);
});

test("narrow group-photo sender distinguishes exact pre-dispatch and uncertain helper replies", async () => {
    const transport = new FakeTransport();
    const sender = new HelperIMessageGroupPhotoSender(transport, true);

    transport.response = { error: "group photo update is unavailable", extra: { dispatchState: "not_dispatched" } };
    await assert.rejects(sender.setGroupPhoto({ chatGuid: guid, filePath }), IMessageGroupPhotoUnavailableError);

    transport.response = {
        error: "group photo dispatch outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    };
    await assert.rejects(sender.setGroupPhoto({ chatGuid: guid, filePath }), IMessageGroupPhotoOutcomeUnknownError);

    transport.response = {
        error: "group photo update is unavailable",
        extra: { dispatchState: "not_dispatched", widened: true }
    };
    await assert.rejects(sender.setGroupPhoto({ chatGuid: guid, filePath }), IMessageGroupPhotoOutcomeUnknownError);

    transport.response = { error: "invalid helper request", extra: { errorCode: "INVALID_HELPER_REQUEST" } };
    await assert.rejects(sender.setGroupPhoto({ chatGuid: guid, filePath }), IMessageGroupPhotoRejectedError);

    transport.response = {
        error: "invalid helper request",
        extra: { errorCode: "INVALID_HELPER_REQUEST", widened: true }
    };
    await assert.rejects(sender.setGroupPhoto({ chatGuid: guid, filePath }), IMessageGroupPhotoOutcomeUnknownError);
});

test("narrow group-photo sender rejects widened targets and noncanonical staging paths before transport", async () => {
    const transport = new FakeTransport();
    const sender = new HelperIMessageGroupPhotoSender(transport, true);

    await assert.rejects(
        sender.setGroupPhoto({ chatGuid: "iMessage;-;recipient", filePath }),
        IMessageGroupPhotoInvalidTargetError
    );
    await assert.rejects(
        sender.setGroupPhoto({
            chatGuid: guid,
            filePath: "/tmp/gator-upload-01234567-89ab-cdef-0123-456789abcdef/group-icon.png"
        }),
        IMessageGroupPhotoInvalidTargetError
    );
    assert.equal(transport.requests.length, 0);
});
