import assert from "node:assert/strict";
import { test } from "node:test";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { MessageSender } from "../src/messaging/MessageSender";
import {
    HelperIMessageEffectSender,
    IMESSAGE_EFFECT_IDS,
    IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES,
    IMessageEffectInvalidTargetError,
    IMessageEffectOutcomeUnknownError,
    IMessageEffectRejectedError,
    IMessageEffectUnavailableError,
    type IMessageEffectSender
} from "../src/private-api/IMessageEffectSender";
import {
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

const logger = createConsoleLogger("imessage-effect-test", { level: "fatal" });
const chatGuid = "iMessage;-;+15551234567";
const effectId = "com.apple.messages.effect.CKConfettiEffect" as const;
const validInput = { chatGuid, message: "Small celebration", effectId };
const routeInput = { ...validInput, tempGuid: "effect-attempt-1" };

class DisabledBroadTransport implements PrivateApiTransport {
    requests: TransportRequest[] = [];

    send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return Promise.reject(new PrivateApiTransportError("not_dispatched", "broad transport is disabled"));
    }

    isConnected(): boolean {
        return false;
    }

    onEvent(): void {}

    stop(): Promise<void> {
        return Promise.resolve();
    }
}

test("narrow iMessage effect emits only the fixed allowlisted helper frame", async () => {
    const requests: Array<{ request: TransportRequest; timeoutMs: number | undefined }> = [];
    const sender = new HelperIMessageEffectSender(
        {
            isConnected: () => true,
            send: async (request, timeoutMs) => {
                requests.push({ request, timeoutMs });
                return { identifier: "new-effect-message-guid" };
            }
        },
        true
    );

    assert.deepEqual(await sender.sendEffect(validInput), { guid: "new-effect-message-guid" });
    assert.deepEqual(requests, [
        {
            request: { action: "send-narrow-effect", data: validInput },
            timeoutMs: 5_000
        }
    ]);
    assert.deepEqual(IMESSAGE_EFFECT_IDS, [
        "com.apple.MobileSMS.expressivesend.impact",
        "com.apple.MobileSMS.expressivesend.loud",
        "com.apple.MobileSMS.expressivesend.gentle",
        "com.apple.MobileSMS.expressivesend.invisibleink",
        "com.apple.messages.effect.CKEchoEffect",
        "com.apple.messages.effect.CKSpotlightEffect",
        "com.apple.messages.effect.CKHappyBirthdayEffect",
        "com.apple.messages.effect.CKConfettiEffect",
        "com.apple.messages.effect.CKHeartEffect",
        "com.apple.messages.effect.CKLasersEffect",
        "com.apple.messages.effect.CKFireworksEffect",
        "com.apple.messages.effect.CKSparklesEffect"
    ]);
});

test("narrow iMessage effect rejects malformed or widened input before dispatch", async t => {
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        { name: "group chat", input: { ...validInput, chatGuid: "iMessage;+;group" } },
        { name: "RCS chat", input: { ...validInput, chatGuid: "RCS;-;thread" } },
        { name: "blank text", input: { ...validInput, message: " \n " } },
        { name: "NUL text", input: { ...validInput, message: "bad\0text" } },
        {
            name: "oversized text",
            input: { ...validInput, message: "a".repeat(IMESSAGE_EFFECT_TEXT_MAX_UTF8_BYTES + 1) }
        },
        { name: "unknown effect", input: { ...validInput, effectId: "com.example.effect" } },
        { name: "extra subject", input: { ...validInput, subject: "widening" } }
    ];

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            let calls = 0;
            const sender = new HelperIMessageEffectSender(
                {
                    isConnected: () => true,
                    send: async () => {
                        calls += 1;
                        return { identifier: "new-effect-message-guid" };
                    }
                },
                true
            );
            await assert.rejects(
                () => sender.sendEffect(fixture.input as typeof validInput),
                IMessageEffectInvalidTargetError
            );
            assert.equal(calls, 0);
        });
    }
});

test("narrow iMessage effect distinguishes unavailable, rejected, and unknown without retry", async () => {
    let response: TransportResponse = { error: "definite helper rejection" };
    let failure: unknown;
    let calls = 0;
    const sender = new HelperIMessageEffectSender(
        {
            isConnected: () => true,
            send: async () => {
                calls += 1;
                if (failure) throw failure;
                return response;
            }
        },
        true
    );

    await assert.rejects(sender.sendEffect(validInput), IMessageEffectRejectedError);
    response = { error: "effect dispatch outcome unknown" };
    await assert.rejects(sender.sendEffect(validInput), IMessageEffectOutcomeUnknownError);
    response = {};
    await assert.rejects(sender.sendEffect(validInput), IMessageEffectOutcomeUnknownError);
    failure = new PrivateApiTransportError("not_dispatched", "private detail");
    await assert.rejects(sender.sendEffect(validInput), IMessageEffectUnavailableError);
    failure = new PrivateApiTransportError("outcome_unknown", "private detail");
    await assert.rejects(sender.sendEffect(validInput), IMessageEffectOutcomeUnknownError);
    assert.equal(calls, 5, "each user request dispatches at most once");

    const disabled = new HelperIMessageEffectSender({ isConnected: () => true, send: async () => ({}) }, false);
    await assert.rejects(disabled.sendEffect(validInput), IMessageEffectUnavailableError);
});

test("effect route proves the exact chat and bypasses the retired broad transport", async () => {
    const broad = new DisabledBroadTransport();
    const effectRequests: TransportRequest[] = [];
    const effects = new HelperIMessageEffectSender(
        {
            isConnected: () => true,
            send: async request => {
                effectRequests.push(request);
                return { identifier: "new-effect-message-guid" };
            }
        },
        true
    );
    const operations = buildActionOperations({
        sender: new MessageSender(broad, new AppleScriptFallback({ run: async () => "" }, logger), logger),
        imessageEffect: effects,
        idempotency: new IdempotencyCache(),
        chatReader: {
            getChatByGuid: guid =>
                guid === chatGuid ? { ROWID: 1, guid, service_name: "iMessage", style: 45 } : undefined,
            getParticipants: () => new Map()
        }
    });
    const operation = operations.find(candidate => candidate.name === "send-imessage-effect")!;

    const response = await executeOperation(
        operation,
        { input: routeInput, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { guid: "new-effect-message-guid", viaPrivateApi: true });
    assert.deepEqual(effectRequests, [{ action: "send-narrow-effect", data: validInput }]);
    assert.deepEqual(broad.requests, []);

    const replay = await executeOperation(
        operation,
        { input: routeInput, credential: "pw" },
        { logger },
        { password: "pw" }
    );
    assert.deepEqual(replay.data, response.data);
    assert.equal(effectRequests.length, 1, "the durable request key suppresses duplicate dispatch");

    const invalid = await executeOperation(
        operation,
        {
            input: { ...routeInput, chatGuid: "iMessage;-;+15550000000", tempGuid: "effect-attempt-2" },
            credential: "pw"
        },
        { logger },
        { password: "pw" }
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.error?.type, "imessage_effect_invalid_target");
    assert.equal(effectRequests.length, 1);
});

test("effect route publishes definite failures and retains an ambiguous send without redispatch", async () => {
    const build = (imessageEffect: IMessageEffectSender, idempotency = new IdempotencyCache()) => {
        const broad = new DisabledBroadTransport();
        const operations = buildActionOperations({
            sender: new MessageSender(broad, new AppleScriptFallback({ run: async () => "" }, logger), logger),
            imessageEffect,
            idempotency,
            chatReader: {
                getChatByGuid: guid =>
                    guid === chatGuid ? { ROWID: 1, guid, service_name: "iMessage", style: 45 } : undefined,
                getParticipants: () => new Map()
            }
        });
        return operations.find(candidate => candidate.name === "send-imessage-effect")!;
    };
    const execute = (operation: ReturnType<typeof build>, tempGuid: string) =>
        executeOperation(
            operation,
            { input: { ...validInput, tempGuid }, credential: "pw" },
            { logger },
            { password: "pw" }
        );

    const unavailable = await execute(
        build({ isConnected: () => false, sendEffect: async () => ({ guid: "must-not-send" }) }),
        "effect-unavailable"
    );
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.error?.type, "imessage_effect_unavailable");
    assert.equal(unavailable.error?.retryable, true);

    const rejected = await execute(
        build({
            isConnected: () => true,
            sendEffect: async () => {
                throw new IMessageEffectRejectedError();
            }
        }),
        "effect-rejected"
    );
    assert.equal(rejected.status, 409);
    assert.equal(rejected.error?.type, "imessage_effect_rejected");
    assert.equal(rejected.error?.retryable, false);

    let ambiguousCalls = 0;
    const ambiguousOperation = build({
        isConnected: () => true,
        sendEffect: async () => {
            ambiguousCalls += 1;
            throw new IMessageEffectOutcomeUnknownError();
        }
    });
    const firstUnknown = await execute(ambiguousOperation, "effect-unknown");
    const replayUnknown = await execute(ambiguousOperation, "effect-unknown");
    assert.equal(firstUnknown.status, 500);
    assert.equal(firstUnknown.error?.type, "idempotency_outcome_unknown");
    assert.equal(firstUnknown.error?.retryable, false);
    assert.equal(replayUnknown.error?.type, "idempotency_outcome_unknown");
    assert.equal(ambiguousCalls, 1, "the retained request key prevents an ambiguous send from running twice");
});
