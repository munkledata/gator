import assert from "node:assert/strict";
import { test } from "node:test";
import {
    FACETIME_CALL_START_SUCCESS_MARKER,
    FaceTimeCallStartInvalidRequestError,
    FaceTimeCallStartOutcomeUnknownError,
    FaceTimeCallStartRejectedError,
    FaceTimeCallStartUnavailableError,
    HelperFaceTimeCallStarter,
    isCanonicalFaceTimeCallAddress,
    isFaceTimeCallStartSuccessMarker
} from "../src/private-api/FaceTimeCallStarter";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

class FakeTransport {
    connected = true;
    response: TransportResponse = { data: { started: true } };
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

test("FaceTime call targets use the helper's exact canonical E.164 or lowercase ASCII email grammar", () => {
    for (const accepted of [
        "+12",
        "+15551234567",
        "+123456789012345",
        "person@example.com",
        "first.last+tag@example-domain.co.uk",
        "!#$%&'*+-/=?^_`{|}~@example.com"
    ]) {
        assert.equal(isCanonicalFaceTimeCallAddress(accepted), true, accepted);
    }

    for (const rejected of [
        "+1",
        "+0123456789",
        "+1234567890123456",
        "15551234567",
        "Person@example.com",
        "person@Example.com",
        ".person@example.com",
        "person.@example.com",
        "first..last@example.com",
        "person@example",
        "person@-example.com",
        "person@example-.com",
        "person@example..com",
        "person name@example.com",
        "person@exam_ple.com",
        "person@éxample.com",
        `${"a".repeat(65)}@example.com`,
        `person@${"a".repeat(64)}.com`,
        `${"a".repeat(243)}@example.com`
    ]) {
        assert.equal(isCanonicalFaceTimeCallAddress(rejected), false, rejected);
    }
});

test("the durable FaceTime call marker is exact and contains no target or media choice", () => {
    assert.equal(isFaceTimeCallStartSuccessMarker(FACETIME_CALL_START_SUCCESS_MARKER), true);
    assert.equal(isFaceTimeCallStartSuccessMarker({ faceTimeCallStarted: false }), false);
    assert.equal(isFaceTimeCallStartSuccessMarker({ faceTimeCallStarted: true, address: "+15551234567" }), false);
    assert.equal(JSON.stringify(FACETIME_CALL_START_SUCCESS_MARKER).includes("address"), false);
    assert.equal(JSON.stringify(FACETIME_CALL_START_SUCCESS_MARKER).includes("video"), false);
});

test("the fixed FaceTime call adapter sends one exact command and accepts only the reserved exact success", async () => {
    const transport = new FakeTransport();
    const starter = new HelperFaceTimeCallStarter(transport, true);

    assert.deepEqual(await starter.startCall({ address: "+15551234567", video: true }), { started: true });
    assert.deepEqual(transport.calls, [
        {
            request: {
                action: "start-narrow-facetime-call",
                data: { address: "+15551234567", video: true }
            },
            timeoutMs: 5_000
        }
    ]);

    for (const response of [
        {},
        { data: {} },
        { data: { started: false } },
        { data: { started: true, unexpected: true } },
        { data: { started: true }, identifier: "unexpected" }
    ] satisfies TransportResponse[]) {
        transport.response = response;
        const before: number = transport.calls.length;
        await assert.rejects(starter.startCall({ address: "person@example.com", video: false }), error =>
            Boolean(error instanceof FaceTimeCallStartOutcomeUnknownError)
        );
        assert.equal(transport.calls.length, before + 1, "a malformed acknowledgement is never retried");
    }
});

test("the FaceTime call adapter separates direct invalid, unavailable, rejected, and unknown outcomes", async () => {
    const transport = new FakeTransport();
    const starter = new HelperFaceTimeCallStarter(transport, true);

    await assert.rejects(
        starter.startCall({ address: "NOT-CANONICAL", video: true }),
        error => error instanceof FaceTimeCallStartInvalidRequestError
    );
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: 1 as never }),
        error => error instanceof FaceTimeCallStartInvalidRequestError
    );
    assert.equal(transport.calls.length, 0);

    transport.connected = false;
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: false }),
        error => error instanceof FaceTimeCallStartUnavailableError
    );
    assert.equal(transport.calls.length, 0);

    transport.connected = true;
    transport.response = {
        error: "invalid facetime call helper request",
        extra: { dispatchState: "not_dispatched" }
    };
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: false }),
        error => error instanceof FaceTimeCallStartRejectedError
    );

    transport.response = {
        error: "facetime call start unavailable",
        extra: { dispatchState: "not_dispatched" }
    };
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: false }),
        error => error instanceof FaceTimeCallStartUnavailableError
    );

    transport.response = {
        error: "facetime call start outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    };
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: false }),
        error => error instanceof FaceTimeCallStartOutcomeUnknownError
    );

    transport.failure = new PrivateApiTransportError("not_dispatched", "busy");
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: false }),
        error => error instanceof FaceTimeCallStartUnavailableError
    );

    transport.failure = new PrivateApiTransportError("outcome_unknown", "ack lost");
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: false }),
        error => error instanceof FaceTimeCallStartOutcomeUnknownError
    );
    assert.equal(transport.calls.length, 5, "no helper or transport result is retried automatically");
});

test("loose, mixed, widened, or contradictory helper replies are always outcome unknown", async () => {
    const transport = new FakeTransport();
    const starter = new HelperFaceTimeCallStarter(transport, true);

    for (const response of [
        { error: "invalid facetime call helper request" },
        { error: "facetime call start unavailable" },
        { error: "facetime call start outcome unknown" },
        {
            error: "invalid facetime call helper request",
            extra: { dispatchState: "not_dispatched", unexpected: true }
        },
        {
            error: "invalid facetime call helper request",
            extra: { dispatchState: "outcome_unknown" }
        },
        {
            error: "facetime call start unavailable",
            extra: { dispatchState: "outcome_unknown" }
        },
        {
            error: "facetime call start outcome unknown",
            extra: { dispatchState: "not_dispatched" }
        },
        { error: "request refused", extra: { dispatchState: "not_dispatched" } },
        {
            error: "facetime call start unavailable",
            extra: { dispatchState: "not_dispatched" },
            identifier: "unexpected"
        },
        {
            data: { started: true },
            error: "facetime call start outcome unknown",
            extra: { dispatchState: "outcome_unknown" }
        }
    ] satisfies TransportResponse[]) {
        transport.response = response;
        const before = transport.calls.length;
        await assert.rejects(starter.startCall({ address: "+15551234567", video: true }), error =>
            Boolean(error instanceof FaceTimeCallStartOutcomeUnknownError)
        );
        assert.equal(transport.calls.length, before + 1);
    }
});

test("a disabled FaceTime call source gate never consults or dispatches its transport", async () => {
    const transport = new FakeTransport();
    const starter = new HelperFaceTimeCallStarter(transport, false);

    assert.equal(starter.isConnected(), false);
    await assert.rejects(
        starter.startCall({ address: "+15551234567", video: true }),
        error => error instanceof FaceTimeCallStartUnavailableError
    );
    assert.equal(transport.calls.length, 0);
});
