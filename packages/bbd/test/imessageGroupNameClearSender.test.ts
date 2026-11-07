import assert from "node:assert/strict";
import { test } from "node:test";
import {
    HelperIMessageGroupNameClearSender,
    IMessageGroupNameClearInvalidTargetError,
    IMessageGroupNameClearOutcomeUnknownError,
    IMessageGroupNameClearRejectedError,
    IMessageGroupNameClearUnavailableError
} from "../src/private-api/IMessageGroupNameClearSender";
import type { IMessageRestoredFeature, IMessageRestoredFeatureGate } from "../src/private-api/IMessageRestoredFeatures";
import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const chatGuid = "iMessage;+;chat-group-identifier";

/** A gate that opens exactly one feature, so a sender keyed to the wrong switch stays shut. */
function gateFor(feature: IMessageRestoredFeature | undefined): IMessageRestoredFeatureGate & { asked: string[] } {
    const asked: string[] = [];
    return {
        asked,
        acceptsAnyGroupPrefix: () => feature !== undefined,
        isEnabled: requested => {
            asked.push(requested);
            return requested === feature;
        }
    };
}

function senderWith(
    reply: (request: TransportRequest) => Promise<TransportResponse>,
    options: { connected?: boolean; feature?: IMessageRestoredFeature | undefined } = {}
) {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const gate = gateFor("feature" in options ? options.feature : "supports_imessage_group_name_clear");
    const sender = new HelperIMessageGroupNameClearSender(
        {
            isConnected: () => options.connected ?? true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return reply(request);
            }
        },
        gate
    );
    return { sender, requests, gate };
}

test("group name removal sends only the exact helper frame and returns the group", async () => {
    const { sender, requests, gate } = senderWith(async () => ({ identifier: chatGuid }));

    assert.deepEqual(await sender.clearGroupName({ chatGuid }), { guid: chatGuid });
    assert.deepEqual(requests, [
        { request: { action: "clear-narrow-group-name", data: { chatGuid } }, timeoutMs: 5_000 }
    ]);
    assert.ok(gate.asked.every(feature => feature === "supports_imessage_group_name_clear"));
});

test("group name removal accepts the any;+; spelling of a group, as FP-006 helpers do", async () => {
    const anyGroup = "any;+;chat-group-identifier";
    const { sender, requests } = senderWith(async () => ({ identifier: anyGroup }));

    assert.deepEqual(await sender.clearGroupName({ chatGuid: anyGroup }), { guid: anyGroup });
    assert.equal(requests.length, 1);
});

test("group name removal refuses anything but one exact group before dispatch", async t => {
    const fixtures: Array<{ name: string; input: unknown }> = [
        { name: "a one-to-one chat", input: { chatGuid: "iMessage;-;+15550000000" } },
        { name: "an SMS-style guid", input: { chatGuid: "SMS;+;chat-group-identifier" } },
        { name: "an empty identifier", input: { chatGuid: "iMessage;+;" } },
        { name: "a control character", input: { chatGuid: "iMessage;+;chat\u0007group" } },
        { name: "surrounding spaces", input: { chatGuid: ` ${chatGuid}` } },
        { name: "an overlong guid", input: { chatGuid: `iMessage;+;${"x".repeat(1100)}` } },
        { name: "a non-string guid", input: { chatGuid: 42 } },
        { name: "an extra field", input: { chatGuid, newName: "" } },
        { name: "a missing field", input: {} },
        { name: "no input", input: undefined }
    ];
    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            const { sender, requests } = senderWith(async () => ({ identifier: chatGuid }));
            await assert.rejects(
                sender.clearGroupName(fixture.input as { chatGuid: string }),
                IMessageGroupNameClearInvalidTargetError
            );
            assert.equal(requests.length, 0);
        });
    }
});

test("group name removal is unavailable, and sends nothing, while its switch is off or the helper is away", async () => {
    for (const options of [
        { feature: undefined },
        { feature: "supports_imessage_group_edit" as const },
        { connected: false }
    ]) {
        const { sender, requests } = senderWith(async () => ({ identifier: chatGuid }), options);
        assert.equal(sender.isConnected(), false);
        await assert.rejects(sender.clearGroupName({ chatGuid }), IMessageGroupNameClearUnavailableError);
        assert.equal(requests.length, 0);
    }
});

test("group name removal maps every helper answer to one definite or unknown outcome", async t => {
    const cases: Array<{ name: string; reply: () => Promise<TransportResponse>; error: new () => Error }> = [
        {
            name: "the fixed outcome-unknown reply",
            reply: async () => ({ error: "group name clear dispatch outcome unknown" }),
            error: IMessageGroupNameClearOutcomeUnknownError
        },
        {
            name: "a helper refusal",
            reply: async () => ({ error: "group name clear target is unavailable" }),
            error: IMessageGroupNameClearRejectedError
        },
        {
            name: "an acknowledgement for another group",
            reply: async () => ({ identifier: "iMessage;+;another-group" }),
            error: IMessageGroupNameClearOutcomeUnknownError
        },
        {
            name: "an acknowledgement without the group",
            reply: async () => ({}),
            error: IMessageGroupNameClearOutcomeUnknownError
        },
        {
            name: "chat.db not proving the group (nothing sent)",
            reply: () => Promise.reject(new PrivateApiGroupTargetRefusedError()),
            error: IMessageGroupNameClearInvalidTargetError
        },
        {
            name: "a frame that was never dispatched",
            reply: () => Promise.reject(new PrivateApiTransportError("not_dispatched", "helper socket closed")),
            error: IMessageGroupNameClearUnavailableError
        },
        {
            name: "a frame lost after dispatch",
            reply: () => Promise.reject(new PrivateApiTransportError("outcome_unknown", "helper timed out")),
            error: IMessageGroupNameClearOutcomeUnknownError
        },
        {
            name: "an unexpected failure",
            reply: () => Promise.reject(new Error("boom")),
            error: IMessageGroupNameClearOutcomeUnknownError
        }
    ];
    for (const entry of cases) {
        await t.test(entry.name, async () => {
            const { sender, requests } = senderWith(entry.reply);
            await assert.rejects(sender.clearGroupName({ chatGuid }), entry.error);
            assert.equal(requests.length, 1, "the helper is asked exactly once");
        });
    }
});

test("group name removal errors carry the published types and statuses", () => {
    const expected: Array<[Error & { status: number; type: string; retryable: boolean }, number, string, boolean]> = [
        [new IMessageGroupNameClearInvalidTargetError(), 400, "imessage_group_name_clear_invalid_target", false],
        [new IMessageGroupNameClearUnavailableError(), 503, "imessage_group_name_clear_unavailable", true],
        [new IMessageGroupNameClearRejectedError(), 409, "imessage_group_name_clear_rejected", false],
        [new IMessageGroupNameClearOutcomeUnknownError(), 409, "imessage_group_name_clear_outcome_unknown", false]
    ];
    for (const [error, status, type, retryable] of expected) {
        assert.equal(error.status, status);
        assert.equal(error.type, type);
        assert.equal(error.retryable, retryable);
    }
});
