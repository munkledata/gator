import assert from "node:assert/strict";
import { test } from "node:test";
import {
    assertIMessageGroupParticipantRemovalCandidate,
    HelperIMessageGroupParticipantRemover,
    IMessageGroupParticipantRemoveInvalidTargetError,
    IMessageGroupParticipantRemoveOutcomeUnknownError,
    IMessageGroupParticipantRemoveRejectedError,
    IMessageGroupParticipantRemoveUnavailableError,
    proveExistingIMessageGroupParticipantRemovalRoster
} from "../src/private-api/IMessageGroupParticipantRemover";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const guid = "iMessage;+;group-guid";
const address = "target.member@example.invalid";
const expectedParticipants = ["+15555550101", "member@example.invalid", "target.member@example.invalid"];

class FakeTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = { identifier: guid, extra: { operation: "remove", address } };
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

test("narrow participant remover emits only the fixed exact-roster command and requires its exact ack", async () => {
    const transport = new FakeTransport();
    const remover = new HelperIMessageGroupParticipantRemover(transport, true);

    assert.deepEqual(await remover.removeParticipant({ chatGuid: guid, address, expectedParticipants }), {
        guid,
        address
    });
    assert.deepEqual(transport.requests, [
        {
            action: "remove-narrow-group-participant",
            data: { chatGuid: guid, address, expectedParticipants }
        }
    ]);

    transport.response = { identifier: guid, extra: { operation: "remove", address, widened: true } };
    await assert.rejects(
        remover.removeParticipant({ chatGuid: guid, address, expectedParticipants }),
        IMessageGroupParticipantRemoveOutcomeUnknownError
    );
    transport.response = { identifier: guid, extra: { operation: "remove", address: "other@example.invalid" } };
    await assert.rejects(
        remover.removeParticipant({ chatGuid: guid, address, expectedParticipants }),
        IMessageGroupParticipantRemoveOutcomeUnknownError
    );
});

test("narrow participant remover distinguishes only exact definite refusals from unknown outcomes", async () => {
    const transport = new FakeTransport();
    const remover = new HelperIMessageGroupParticipantRemover(transport, true);
    const input = { chatGuid: guid, address, expectedParticipants };

    for (const response of [
        { error: "invalid helper request", extra: { errorCode: "INVALID_HELPER_REQUEST" } },
        { error: "group participant roster does not match", extra: { dispatchState: "not_dispatched" } }
    ] satisfies TransportResponse[]) {
        transport.response = response;
        await assert.rejects(remover.removeParticipant(input), IMessageGroupParticipantRemoveRejectedError);
    }

    transport.response = {
        error: "group participant roster does not match",
        extra: { dispatchState: "not_dispatched", widened: true }
    };
    await assert.rejects(remover.removeParticipant(input), IMessageGroupParticipantRemoveOutcomeUnknownError);

    transport.failure = new PrivateApiTransportError("not_dispatched", "helper disconnected");
    await assert.rejects(remover.removeParticipant(input), IMessageGroupParticipantRemoveUnavailableError);
});

test("participant-removal proof requires three members and rejects absent or local targets", () => {
    const reader = {
        getChatByGuid: (requested: string) => ({ ROWID: 7, guid: requested, service_name: "iMessage", style: 43 }),
        getParticipants: () =>
            new Map([
                [
                    7,
                    [
                        { id: "target.member@example.invalid", service: "iMessage" },
                        { id: "member@example.invalid", service: "iMessage" },
                        { id: "+15555550101", service: "iMessage" }
                    ]
                ]
            ])
    };
    const roster = proveExistingIMessageGroupParticipantRemovalRoster(reader, guid);
    assert.deepEqual(roster, expectedParticipants);
    assert.doesNotThrow(() =>
        assertIMessageGroupParticipantRemovalCandidate(address, roster, ["owner@example.invalid"])
    );
    assert.doesNotThrow(() =>
        assertIMessageGroupParticipantRemovalCandidate("TARGET.MEMBER@example.invalid", roster, [
            "owner@example.invalid"
        ])
    );
    assert.throws(
        () =>
            assertIMessageGroupParticipantRemovalCandidate("absent@example.invalid", roster, ["owner@example.invalid"]),
        IMessageGroupParticipantRemoveInvalidTargetError
    );
    assert.throws(
        () => assertIMessageGroupParticipantRemovalCandidate(address, roster, ["TARGET.MEMBER@example.invalid"]),
        IMessageGroupParticipantRemoveInvalidTargetError
    );

    const tooSmall = {
        ...reader,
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
    assert.throws(
        () => proveExistingIMessageGroupParticipantRemovalRoster(tooSmall, guid),
        IMessageGroupParticipantRemoveInvalidTargetError
    );

    const ambiguous = {
        ...reader,
        getParticipants: () =>
            new Map([
                [
                    7,
                    [
                        { id: "target.member@example.invalid", service: "iMessage" },
                        { id: "TARGET.MEMBER@example.invalid", service: "iMessage" },
                        { id: "+15555550101", service: "iMessage" }
                    ]
                ]
            ])
    };
    assert.throws(
        () => proveExistingIMessageGroupParticipantRemovalRoster(ambiguous, guid),
        IMessageGroupParticipantRemoveUnavailableError
    );
});
