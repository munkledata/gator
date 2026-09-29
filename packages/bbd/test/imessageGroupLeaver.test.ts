import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageGroupLeaver,
    IMessageGroupLeaveInvalidTargetError,
    IMessageGroupLeaveOutcomeUnknownError,
    IMessageGroupLeaveRejectedError,
    IMessageGroupLeaveUnavailableError,
    proveExistingIMessageGroupLeaveRoster
} from "../src/private-api/IMessageGroupLeaver";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const guid = "iMessage;+;group-guid";
const expectedParticipants = ["+15555550101", "member@example.invalid"];

class FakeTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = { identifier: guid, extra: { operation: "leave" } };
    failure?: unknown;

    isConnected(): boolean {
        return this.connected;
    }

    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        if (this.failure !== undefined) throw this.failure;
        return this.response;
    }
}

test("narrow group leaver emits only the exact-roster command and reserves one strict future success ack", async () => {
    const transport = new FakeTransport();
    const leaver = new HelperIMessageGroupLeaver(transport, true);

    assert.deepEqual(await leaver.leaveGroup({ chatGuid: guid, expectedParticipants }), { guid });
    assert.deepEqual(transport.requests, [
        {
            action: "leave-narrow-group",
            data: { chatGuid: guid, expectedParticipants }
        }
    ]);

    for (const response of [
        { identifier: guid, extra: { operation: "leave", widened: true } },
        { identifier: "iMessage;+;other-group", extra: { operation: "leave" } }
    ] satisfies TransportResponse[]) {
        transport.response = response;
        await assert.rejects(
            leaver.leaveGroup({ chatGuid: guid, expectedParticipants }),
            IMessageGroupLeaveOutcomeUnknownError
        );
    }
});

test("current helper leave uncertainty is terminal while exact pre-dispatch failures remain definite", async () => {
    const transport = new FakeTransport();
    const leaver = new HelperIMessageGroupLeaver(transport, true);
    const input = { chatGuid: guid, expectedParticipants };

    for (const response of [
        { error: "invalid helper request", extra: { errorCode: "INVALID_HELPER_REQUEST" } },
        { error: "group leave is unavailable", extra: { dispatchState: "not_dispatched" } }
    ] satisfies TransportResponse[]) {
        transport.response = response;
        await assert.rejects(leaver.leaveGroup(input), IMessageGroupLeaveRejectedError);
    }

    transport.response = {
        error: "group leave dispatch outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    };
    await assert.rejects(leaver.leaveGroup(input), IMessageGroupLeaveOutcomeUnknownError);

    transport.response = {
        error: "group leave is unavailable",
        extra: { dispatchState: "not_dispatched", widened: true }
    };
    await assert.rejects(leaver.leaveGroup(input), IMessageGroupLeaveOutcomeUnknownError);

    transport.failure = new PrivateApiTransportError("not_dispatched", "helper disconnected");
    await assert.rejects(leaver.leaveGroup(input), IMessageGroupLeaveUnavailableError);
});

test("group-leave proof requires one exact style-43 iMessage group and a unique sorted roster", () => {
    const reader = {
        getChatByGuid: (requested: string) => ({ ROWID: 7, guid: requested, service_name: "iMessage", style: 43 }),
        getParticipants: () =>
            new Map([
                [
                    7,
                    [
                        { id: "member@example.invalid", service: "iMessage" },
                        { id: "+15555550101", service: "iMessage" }
                    ]
                ]
            ])
    };
    assert.deepEqual(proveExistingIMessageGroupLeaveRoster(reader, guid), expectedParticipants);

    const ambiguous = {
        ...reader,
        getParticipants: () =>
            new Map([
                [
                    7,
                    [
                        { id: "member@example.invalid", service: "iMessage" },
                        { id: "MEMBER@example.invalid", service: "iMessage" }
                    ]
                ]
            ])
    };
    assert.throws(() => proveExistingIMessageGroupLeaveRoster(ambiguous, guid), IMessageGroupLeaveUnavailableError);

    const oneToOne = {
        ...reader,
        getChatByGuid: (requested: string) => ({ ROWID: 7, guid: requested, service_name: "iMessage", style: 45 })
    };
    assert.throws(() => proveExistingIMessageGroupLeaveRoster(oneToOne, guid), IMessageGroupLeaveInvalidTargetError);
});
