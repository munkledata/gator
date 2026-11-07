import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageGroupCreateSender,
    IMessageGroupCreateInvalidTargetError,
    IMessageGroupCreateOutcomeUnknownError,
    IMessageGroupCreateRecipientUnavailableError,
    IMessageGroupCreateRejectedError,
    IMessageGroupCreateUnavailableError,
    isDefiniteGroupCreateRefusal,
    isValidIMessageGroupCreateAddresses
} from "../src/private-api/IMessageGroupCreateSender";
import type { IMessageRestoredFeature, IMessageRestoredFeatureGate } from "../src/private-api/IMessageRestoredFeatures";
import {
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

// Synthetic people only: reserved +1 555 numbers and example.invalid emails.
const ADDRESSES = ["+15550000001", "+15550000002", "ada@example.invalid"];
const MESSAGE = "Hello, group";
const GROUP_GUID = "iMessage;+;chat-new-group";
const MESSAGE_GUID = "1a2b3c4d-1111-4222-8333-444455556666";

function gateFor(feature: IMessageRestoredFeature | undefined): IMessageRestoredFeatureGate {
    return { acceptsAnyGroupPrefix: () => feature !== undefined, isEnabled: requested => requested === feature };
}

function senderWith(
    reply: (request: TransportRequest) => Promise<TransportResponse>,
    options: { connected?: boolean; feature?: IMessageRestoredFeature | undefined } = {}
) {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageGroupCreateSender(
        {
            isConnected: () => options.connected ?? true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return reply(request);
            }
        },
        gateFor("feature" in options ? options.feature : "supports_imessage_group_create")
    );
    return { sender, requests };
}

const created = async (): Promise<TransportResponse> => ({
    identifier: GROUP_GUID,
    extra: { messageGuid: MESSAGE_GUID, existing: false }
});

test("group create sends only the exact helper frame and returns the group, the message and reuse", async () => {
    const { sender, requests } = senderWith(created);
    assert.deepEqual(await sender.createGroup({ addresses: ADDRESSES, message: MESSAGE }), {
        guid: GROUP_GUID,
        messageGuid: MESSAGE_GUID,
        existing: false
    });
    assert.deepEqual(requests, [
        {
            request: { action: "create-narrow-imessage-group", data: { addresses: ADDRESSES, message: MESSAGE } },
            timeoutMs: 30_000
        }
    ]);

    const reused = senderWith(async () => ({
        identifier: "any;+;chat-existing",
        extra: { messageGuid: MESSAGE_GUID, existing: true }
    }));
    assert.deepEqual(await reused.sender.createGroup({ addresses: ADDRESSES, message: MESSAGE }), {
        guid: "any;+;chat-existing",
        messageGuid: MESSAGE_GUID,
        existing: true
    });
});

test("the roster rule: 2-32 canonical people, nobody twice, in JavaScript's default order", () => {
    assert.equal(isValidIMessageGroupCreateAddresses(ADDRESSES), true);
    assert.equal(isValidIMessageGroupCreateAddresses(["+15550000001", "+15550000002"]), true);
    const many = Array.from({ length: 32 }, (_, i) => `+1555000${String(i).padStart(4, "0")}`);
    assert.equal(isValidIMessageGroupCreateAddresses(many), true);
    for (const bad of [
        ["+15550000001"],
        [...many, "+15559999999"],
        ["+15550000002", "+15550000001"],
        ["+15550000001", "+15550000001"],
        ["Ada@example.invalid", "ada@example.invalid"],
        ["+15550000001", "15550000002"],
        ["+15550000001", " +15550000002"],
        ["+15550000001", "not an address"],
        "+15550000001,+15550000002",
        undefined
    ]) {
        assert.equal(isValidIMessageGroupCreateAddresses(bad), false, JSON.stringify(bad));
    }
});

test("group create refuses invalid members or text before dispatch", async t => {
    const fixtures: Array<{ name: string; input: unknown }> = [
        { name: "one person", input: { addresses: ["+15550000001"], message: MESSAGE } },
        { name: "unsorted people", input: { addresses: ["+15550000002", "+15550000001"], message: MESSAGE } },
        { name: "a blank message", input: { addresses: ADDRESSES, message: "   " } },
        { name: "an attachment placeholder", input: { addresses: ADDRESSES, message: "see ￼" } },
        { name: "a control character", input: { addresses: ADDRESSES, message: "bell\u0007" } },
        { name: "an overlong message", input: { addresses: ADDRESSES, message: "x".repeat(64 * 1024 + 1) } },
        { name: "an extra field", input: { addresses: ADDRESSES, message: MESSAGE, tempGuid: "t" } },
        { name: "no input", input: undefined }
    ];
    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            const { sender, requests } = senderWith(created);
            await assert.rejects(
                sender.createGroup(fixture.input as { addresses: string[]; message: string }),
                IMessageGroupCreateInvalidTargetError
            );
            assert.equal(requests.length, 0);
        });
    }
});

test("group create is unavailable, and sends nothing, while its switch is off or the helper is away", async () => {
    for (const options of [
        { feature: undefined },
        { feature: "supports_imessage_group_name_clear" as const },
        { connected: false }
    ]) {
        const { sender, requests } = senderWith(created, options);
        assert.equal(sender.isConnected(), false);
        await assert.rejects(
            sender.createGroup({ addresses: ADDRESSES, message: MESSAGE }),
            IMessageGroupCreateUnavailableError
        );
        assert.equal(requests.length, 0);
    }
});

test("group create maps every helper answer to one definite or unknown outcome", async t => {
    const refusal = (error: string, dispatchState?: string) => async (): Promise<TransportResponse> => ({
        error,
        ...(dispatchState === undefined ? {} : { extra: { dispatchState } })
    });
    const cases: Array<{ name: string; reply: () => Promise<TransportResponse>; error: new () => Error }> = [
        {
            name: "a not-dispatched refusal",
            reply: refusal("group create target could not be proved", "not_dispatched"),
            error: IMessageGroupCreateRejectedError
        },
        {
            name: "a validator refusal without a state",
            reply: refusal("invalid helper request: narrow group create addresses are invalid"),
            error: IMessageGroupCreateRejectedError
        },
        {
            name: "an unresolvable address",
            reply: refusal("group create address is unavailable", "not_dispatched"),
            error: IMessageGroupCreateRecipientUnavailableError
        },
        {
            name: "the outcome-unknown state",
            reply: refusal("group create was not dispatched", "outcome_unknown"),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "the outcome-unknown text",
            reply: refusal("group create dispatch outcome unknown"),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "an unrecognized state",
            reply: refusal("group create target could not be proved", "partly"),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "no message GUID",
            reply: async () => ({ identifier: GROUP_GUID, extra: { existing: false } }),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "a message GUID that is not a native UUID",
            reply: async () => ({ identifier: GROUP_GUID, extra: { messageGuid: "temp-1", existing: false } }),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "reuse that is not a boolean",
            reply: async () => ({ identifier: GROUP_GUID, extra: { messageGuid: MESSAGE_GUID, existing: "no" } }),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "a one-to-one chat",
            reply: async () => ({
                identifier: "iMessage;-;+15550000001",
                extra: { messageGuid: MESSAGE_GUID, existing: false }
            }),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "an extra reply field",
            reply: async () => ({
                identifier: GROUP_GUID,
                extra: { messageGuid: MESSAGE_GUID, existing: false, address: "+15550000001" }
            }),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "a frame never dispatched",
            reply: () => Promise.reject(new PrivateApiTransportError("not_dispatched", "socket closed")),
            error: IMessageGroupCreateUnavailableError
        },
        {
            name: "a frame lost after dispatch",
            reply: () => Promise.reject(new PrivateApiTransportError("outcome_unknown", "timed out")),
            error: IMessageGroupCreateOutcomeUnknownError
        },
        {
            name: "an unexpected failure",
            reply: () => Promise.reject(new Error("boom")),
            error: IMessageGroupCreateOutcomeUnknownError
        }
    ];
    for (const entry of cases) {
        await t.test(entry.name, async () => {
            const { sender, requests } = senderWith(entry.reply);
            await assert.rejects(sender.createGroup({ addresses: ADDRESSES, message: MESSAGE }), entry.error);
            assert.equal(requests.length, 1, "the helper is asked exactly once");
        });
    }
});

test("only the four pre-dispatch errors count as definite refusals", () => {
    assert.equal(isDefiniteGroupCreateRefusal(new IMessageGroupCreateInvalidTargetError()), true);
    assert.equal(isDefiniteGroupCreateRefusal(new IMessageGroupCreateUnavailableError()), true);
    assert.equal(isDefiniteGroupCreateRefusal(new IMessageGroupCreateRejectedError()), true);
    assert.equal(isDefiniteGroupCreateRefusal(new IMessageGroupCreateRecipientUnavailableError()), true);
    assert.equal(isDefiniteGroupCreateRefusal(new IMessageGroupCreateOutcomeUnknownError()), false);
    assert.equal(isDefiniteGroupCreateRefusal(new Error("anything else")), false);
});

test("group create errors carry the published types and statuses, and never an address", () => {
    const expected: Array<[Error & { status: number; type: string; retryable: boolean }, number, string, boolean]> = [
        [new IMessageGroupCreateInvalidTargetError(), 400, "imessage_group_create_invalid_target", false],
        [new IMessageGroupCreateUnavailableError(), 503, "imessage_group_create_unavailable", true],
        [new IMessageGroupCreateRejectedError(), 409, "imessage_group_create_rejected", false],
        [new IMessageGroupCreateRecipientUnavailableError(), 409, "imessage_group_create_recipient_unavailable", false],
        [new IMessageGroupCreateOutcomeUnknownError(), 409, "imessage_group_create_outcome_unknown", false]
    ];
    for (const [error, status, type, retryable] of expected) {
        assert.equal(error.status, status);
        assert.equal(error.type, type);
        assert.equal(error.retryable, retryable);
        assert.doesNotMatch(error.message, /\+\d|@/);
    }
});
