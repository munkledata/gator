import assert from "node:assert/strict";
import { test } from "node:test";
import {
    FACETIME_LINK_MAX_UTF8_BYTES,
    FACETIME_LINK_SUCCESS_MARKER,
    FaceTimeLinkInvalidRequestError,
    FaceTimeLinkOutcomeUnknownError,
    FaceTimeLinkRejectedError,
    FaceTimeLinkUnavailableError,
    HelperFaceTimeLinkCreator,
    isFaceTimeJoinUrl,
    isFaceTimeLinkSuccessMarker
} from "../src/private-api/FaceTimeLinkCreator";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const VALID_LINK =
    "https://facetime.apple.com/join#v=1&p=5rYoTVvAEe6LSjJziwUUiw&k=h9yNjziqokL3lLK-JEq-1_uae-KCvqKvayGsrkdNmGg";
const VALID_PSEUDONYM = "5rYoTVvAEe6LSjJziwUUiw";
const VALID_PUBLIC_KEY = "h9yNjziqokL3lLK-JEq-1_uae-KCvqKvayGsrkdNmGg";
const VALID_FRAGMENT = `#v=1&p=${VALID_PSEUDONYM}&k=${VALID_PUBLIC_KEY}`;

class FakeTransport {
    connected = true;
    response: TransportResponse = { data: { link: VALID_LINK } };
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

test("FaceTime join URLs accept only the bounded historical Apple v1 fragment contract", () => {
    assert.equal(isFaceTimeJoinUrl(VALID_LINK), true);

    for (const value of [
        "https://facetime.apple.com/join",
        "https://facetime.apple.com/join?v=1&p=5rYoTVvAEe6LSjJziwUUiw&k=h9yNjziqokL3lLK-JEq-1_uae-KCvqKvayGsrkdNmGg",
        `http://facetime.apple.com/join${VALID_FRAGMENT}`,
        `https://user:secret@facetime.apple.com/join${VALID_FRAGMENT}`,
        `https://facetime.apple.com:8443/join${VALID_FRAGMENT}`,
        `https://facetime.apple.com.evil.example/join${VALID_FRAGMENT}`,
        `https://facetime.apple.com/join/extra${VALID_FRAGMENT}`,
        `https://facetime.apple.com/join#v=1&p=${VALID_PSEUDONYM}&p=${VALID_PSEUDONYM}&k=${VALID_PUBLIC_KEY}`,
        `https://facetime.apple.com/join${VALID_FRAGMENT}&extra=eA`,
        `https://facetime.apple.com/join#p=${VALID_PSEUDONYM}&v=1&k=${VALID_PUBLIC_KEY}`,
        `https://facetime.apple.com/join#v=1&p=&k=${VALID_PUBLIC_KEY}`,
        `https://facetime.apple.com/join#v=1&p=not+base64url&k=${VALID_PUBLIC_KEY}`,
        `https://FACETIME.apple.com/join${VALID_FRAGMENT}`,
        `https://facetime.apple.com/join#v=1&p=${Buffer.alloc(15, 1).toString("base64url")}&k=${VALID_PUBLIC_KEY}`,
        `https://facetime.apple.com/join#v=1&p=${Buffer.alloc(17, 1).toString("base64url")}&k=${VALID_PUBLIC_KEY}`,
        `https://facetime.apple.com/join#v=1&p=${VALID_PSEUDONYM}&k=${Buffer.alloc(31, 1).toString("base64url")}`,
        `https://facetime.apple.com/join#v=1&p=${VALID_PSEUDONYM}&k=${Buffer.alloc(33, 1).toString("base64url")}`,
        `https://facetime.apple.com/join#v=1&p=${VALID_PSEUDONYM}=&k=${VALID_PUBLIC_KEY}`,
        `https://facetime.apple.com/join#v=1&p=${"a".repeat(129)}&k=ZGVm`,
        `https://facetime.apple.com/join#v=1&p=YWJj&k=${"a".repeat(FACETIME_LINK_MAX_UTF8_BYTES)}`
    ]) {
        assert.equal(isFaceTimeJoinUrl(value), false, value);
    }
});

test("the durable FaceTime link success marker is exact and contains no bearer URL", () => {
    assert.equal(isFaceTimeLinkSuccessMarker(FACETIME_LINK_SUCCESS_MARKER), true);
    assert.equal(isFaceTimeLinkSuccessMarker({ faceTimeLinkCreated: false }), false);
    assert.equal(isFaceTimeLinkSuccessMarker({ faceTimeLinkCreated: true, link: VALID_LINK }), false);
    assert.equal(isFaceTimeLinkSuccessMarker({ link: VALID_LINK }), false);
    assert.equal(JSON.stringify(FACETIME_LINK_SUCCESS_MARKER).includes(VALID_LINK), false);
});

test("the fixed FaceTime link adapter sends one exact empty-data command and requires an exact link acknowledgement", async () => {
    const transport = new FakeTransport();
    const creator = new HelperFaceTimeLinkCreator(transport, true);

    assert.deepEqual(await creator.createLink({}), { link: VALID_LINK });
    assert.deepEqual(transport.calls, [
        {
            request: { action: "create-narrow-facetime-link", data: {} },
            timeoutMs: 5_000
        }
    ]);

    for (const response of [
        {},
        { data: {} },
        { data: { link: VALID_LINK, unexpected: true } },
        { data: { link: "https://example.com/join" } },
        { data: { link: VALID_LINK }, identifier: "unexpected" }
    ] satisfies TransportResponse[]) {
        transport.response = response;
        const before: number = transport.calls.length;
        await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkOutcomeUnknownError);
        assert.equal(transport.calls.length, before + 1, "a malformed acknowledgement is never retried");
    }
});

test("the FaceTime link adapter distinguishes invalid, unavailable, rejected, and ambiguous outcomes", async () => {
    const transport = new FakeTransport();
    const creator = new HelperFaceTimeLinkCreator(transport, true);

    await assert.rejects(
        creator.createLink({ unexpected: true } as never),
        error => error instanceof FaceTimeLinkInvalidRequestError
    );
    assert.equal(transport.calls.length, 0);

    transport.connected = false;
    await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkUnavailableError);
    assert.equal(transport.calls.length, 0);

    transport.connected = true;
    transport.response = {
        error: "invalid facetime link helper request",
        extra: { dispatchState: "not_dispatched" }
    };
    await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkRejectedError);
    assert.equal(transport.calls.length, 1);

    transport.response = {
        error: "facetime link creation unavailable",
        extra: { dispatchState: "not_dispatched" }
    };
    await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkUnavailableError);
    assert.equal(transport.calls.length, 2);

    transport.response = {
        error: "facetime link creation outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    };
    await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkOutcomeUnknownError);
    assert.equal(transport.calls.length, 3);

    transport.failure = new PrivateApiTransportError("not_dispatched", "busy");
    await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkUnavailableError);
    assert.equal(transport.calls.length, 4);

    transport.failure = new PrivateApiTransportError("outcome_unknown", "ack lost");
    await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkOutcomeUnknownError);
    assert.equal(transport.calls.length, 5, "an ambiguous dispatch is never retried");
});

test("the FaceTime link adapter treats every loose or contradictory helper error as outcome unknown", async () => {
    const transport = new FakeTransport();
    const creator = new HelperFaceTimeLinkCreator(transport, true);

    for (const response of [
        { error: "invalid facetime link helper request" },
        { error: "facetime link creation unavailable" },
        { error: "facetime link creation outcome unknown" },
        {
            error: "invalid facetime link helper request",
            extra: { dispatchState: "not_dispatched", unexpected: true }
        },
        {
            error: "invalid facetime link helper request",
            extra: { dispatchState: "outcome_unknown" }
        },
        {
            error: "facetime link creation unavailable",
            extra: { dispatchState: "outcome_unknown" }
        },
        {
            error: "facetime link creation outcome unknown",
            extra: { dispatchState: "not_dispatched" }
        },
        {
            error: "request refused",
            extra: { dispatchState: "not_dispatched" }
        },
        {
            error: "facetime link creation unavailable",
            extra: { dispatchState: "not_dispatched" },
            identifier: "unexpected"
        },
        {
            data: { link: VALID_LINK },
            error: "facetime link creation outcome unknown",
            extra: { dispatchState: "outcome_unknown" }
        }
    ] satisfies TransportResponse[]) {
        transport.response = response;
        const before = transport.calls.length;
        await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkOutcomeUnknownError);
        assert.equal(transport.calls.length, before + 1, "an ambiguous helper response is never retried");
    }
});

test("a disabled FaceTime link source gate never consults or dispatches its transport", async () => {
    const transport = new FakeTransport();
    const creator = new HelperFaceTimeLinkCreator(transport, false);

    assert.equal(creator.isConnected(), false);
    await assert.rejects(creator.createLink({}), error => error instanceof FaceTimeLinkUnavailableError);
    assert.equal(transport.calls.length, 0);
});
