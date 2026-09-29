import assert from "node:assert/strict";
import { test } from "node:test";
import {
    FaceTimeCallAnswerInvalidRequestError,
    FaceTimeCallAnswerOutcomeUnknownError,
    FaceTimeCallAnswerRejectedError,
    FaceTimeCallAnswerUnavailableError,
    FaceTimeCallLeaveOutcomeUnknownError,
    FaceTimeCallLeaveRejectedError,
    FaceTimeCallLeaveUnavailableError,
    HelperFaceTimeCallAnswerer,
    HelperFaceTimeCallLeaver,
    isCanonicalFaceTimeCallUuid
} from "../src/private-api/FaceTimeCallController";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const CALL_UUID = "01234567-89ab-cdef-0123-456789abcdef";

class FakeTransport {
    connected = true;
    response: TransportResponse = { data: { answered: true } };
    failure: unknown;
    calls: Array<{ request: TransportRequest; timeoutMs?: number }> = [];

    isConnected(): boolean {
        return this.connected;
    }

    async send(request: TransportRequest, timeoutMs?: number): Promise<TransportResponse> {
        this.calls.push({ request, timeoutMs });
        if (this.failure !== undefined) throw this.failure;
        return this.response;
    }
}

test("FaceTime call control accepts only the helper's exact lowercase UUID grammar", () => {
    assert.equal(isCanonicalFaceTimeCallUuid(CALL_UUID), true);
    assert.equal(isCanonicalFaceTimeCallUuid(CALL_UUID.toUpperCase()), false);
    assert.equal(isCanonicalFaceTimeCallUuid("01234567-89ab-cdef-0123-456789abcde"), false);
    assert.equal(isCanonicalFaceTimeCallUuid("not-a-uuid"), false);
});

test("answer and leave send only their exact fixed commands and never infer success", async () => {
    const transport = new FakeTransport();
    const answerer = new HelperFaceTimeCallAnswerer(transport, true);
    const leaver = new HelperFaceTimeCallLeaver(transport, true);

    await assert.rejects(answerer.answerCall({ callUuid: CALL_UUID }), FaceTimeCallAnswerOutcomeUnknownError);
    transport.response = { data: { left: true } };
    await assert.rejects(leaver.leaveCall({ callUuid: CALL_UUID }), FaceTimeCallLeaveOutcomeUnknownError);
    assert.deepEqual(transport.calls, [
        {
            request: { action: "answer-narrow-facetime-call", data: { callUuid: CALL_UUID } },
            timeoutMs: 5_000
        },
        {
            request: { action: "leave-narrow-facetime-call", data: { callUuid: CALL_UUID } },
            timeoutMs: 5_000
        }
    ]);

    for (const response of [
        {},
        { data: {} },
        { data: { left: false } },
        { data: { left: true, callUuid: CALL_UUID } },
        { data: { left: true }, unexpected: true } as unknown as TransportResponse
    ] satisfies TransportResponse[]) {
        transport.response = response;
        await assert.rejects(leaver.leaveCall({ callUuid: CALL_UUID }), FaceTimeCallLeaveOutcomeUnknownError);
    }
});

test("control adapters distinguish only exact pre-dispatch refusals from unknown outcomes", async () => {
    const transport = new FakeTransport();
    const answerer = new HelperFaceTimeCallAnswerer(transport, true);
    const leaver = new HelperFaceTimeCallLeaver(transport, true);

    await assert.rejects(
        answerer.answerCall({ callUuid: CALL_UUID.toUpperCase() }),
        FaceTimeCallAnswerInvalidRequestError
    );
    transport.connected = false;
    await assert.rejects(answerer.answerCall({ callUuid: CALL_UUID }), FaceTimeCallAnswerUnavailableError);
    assert.equal(transport.calls.length, 0);

    transport.connected = true;
    transport.response = {
        error: "invalid facetime call control helper request",
        extra: { dispatchState: "not_dispatched" }
    };
    await assert.rejects(answerer.answerCall({ callUuid: CALL_UUID }), FaceTimeCallAnswerRejectedError);
    transport.response = {
        error: "facetime call leave rejected",
        extra: { dispatchState: "not_dispatched" }
    };
    await assert.rejects(leaver.leaveCall({ callUuid: CALL_UUID }), FaceTimeCallLeaveRejectedError);
    transport.response = {
        error: "facetime call leave unavailable",
        extra: { dispatchState: "not_dispatched" }
    };
    await assert.rejects(leaver.leaveCall({ callUuid: CALL_UUID }), FaceTimeCallLeaveUnavailableError);
    transport.response = {
        error: "facetime call answer outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    };
    await assert.rejects(answerer.answerCall({ callUuid: CALL_UUID }), FaceTimeCallAnswerOutcomeUnknownError);
    transport.response = {
        error: "facetime call leave outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    };
    await assert.rejects(leaver.leaveCall({ callUuid: CALL_UUID }), FaceTimeCallLeaveOutcomeUnknownError);

    transport.failure = new PrivateApiTransportError("not_dispatched", "socket is not connected");
    await assert.rejects(answerer.answerCall({ callUuid: CALL_UUID }), FaceTimeCallAnswerUnavailableError);
    transport.failure = new PrivateApiTransportError("outcome_unknown", "reply timed out");
    await assert.rejects(leaver.leaveCall({ callUuid: CALL_UUID }), FaceTimeCallLeaveOutcomeUnknownError);
});

test("mixed or contradictory control envelopes are always outcome unknown", async () => {
    const transport = new FakeTransport();
    const answerer = new HelperFaceTimeCallAnswerer(transport, true);
    const cases: TransportResponse[] = [
        {
            error: "facetime call answer unavailable",
            extra: { dispatchState: "not_dispatched", unexpected: true }
        },
        {
            error: "facetime call answer unavailable",
            extra: { dispatchState: "outcome_unknown" }
        },
        {
            error: "facetime call leave rejected",
            extra: { dispatchState: "not_dispatched" }
        },
        {
            data: { answered: true },
            error: "facetime call answer outcome unknown",
            extra: { dispatchState: "outcome_unknown" }
        }
    ];
    for (const response of cases) {
        transport.response = response;
        await assert.rejects(answerer.answerCall({ callUuid: CALL_UUID }), FaceTimeCallAnswerOutcomeUnknownError);
    }
});

test("disabled answer and leave gates never consult or dispatch the shared transport", async () => {
    const transport = new FakeTransport();
    transport.isConnected = () => {
        throw new Error("disabled gate must not consult transport");
    };
    const answerer = new HelperFaceTimeCallAnswerer(transport, false);
    const leaver = new HelperFaceTimeCallLeaver(transport, false);
    assert.equal(answerer.isConnected(), false);
    assert.equal(leaver.isConnected(), false);
    await assert.rejects(answerer.answerCall({ callUuid: CALL_UUID }), FaceTimeCallAnswerUnavailableError);
    await assert.rejects(leaver.leaveCall({ callUuid: CALL_UUID }), FaceTimeCallLeaveUnavailableError);
    assert.equal(transport.calls.length, 0);
});
