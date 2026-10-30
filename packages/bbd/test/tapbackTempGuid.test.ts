import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeOperation } from "../src/api/execute";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { RCS_TEMP_GUID_MAX_BYTES } from "../src/rcs/rcsAttemptCorrelation";
import { rcsChatGuid } from "../src/rcs/rcsMapping";
import { HelperIMessageReactionSender } from "../src/private-api/IMessageReactionSender";
import { HelperIMessageTapbackSender } from "../src/private-api/IMessageTapbackSender";
import type { IMessageRestoredFeatureGate } from "../src/private-api/IMessageRestoredFeatures";
import {
    PrivateApiGroupTargetRefusedError,
    PrivateApiTransportError,
    type PrivateApiTransport,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";

// Synthetic identities only: no real chat, message, name or phone number.
const silent = createConsoleLogger("tapback-temp-guid", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const GROUP = "any;+;chat-synthetic-1";
const DIRECT = "iMessage;-;+15550000001";
const TARGET = "11111111-2222-3333-4444-555555555555";
const OTHER_TARGET = "66666666-7777-8888-9999-000000000000";
const RCS_CHAT = rcsChatGuid("synthetic-conversation", "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4");

type Reply = (request: TransportRequest) => TransportResponse;

/** The helper answers a tapback with a fresh reaction guid in the requested chat. */
const sent: Reply = request => ({
    identifier: "new-reaction-guid",
    extra: { chatGuid: (request.data as { chatGuid: string }).chatGuid }
});

class FakeTransport implements PrivateApiTransport {
    readonly requests: TransportRequest[] = [];
    reply: Reply = sent;
    async send(request: TransportRequest): Promise<TransportResponse> {
        this.requests.push(request);
        return this.reply(request);
    }
    isConnected(): boolean {
        return true;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

const allOn: IMessageRestoredFeatureGate = { acceptsAnyGroupPrefix: () => true, isEnabled: () => true };

function fixture(options: { ledger?: "durable" | "none"; ledgerFile?: string; targetInChat?: boolean } = {}) {
    const transport = new FakeTransport();
    const sender = new MessageSender(
        transport,
        new AppleScriptFallback({ run: async () => "" } as never, silent),
        silent,
        undefined,
        undefined,
        undefined,
        new HelperIMessageReactionSender(transport),
        undefined,
        undefined,
        undefined,
        undefined,
        { gate: allOn, tapback: new HelperIMessageTapbackSender(transport, allOn) }
    );
    const ledgerFile =
        options.ledgerFile ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tapback-ledger-")), "send.sqlite");
    const operations = buildActionOperations({
        sender,
        chatReader: {
            getChatByGuid: (guid: string) => ({
                ROWID: 1,
                guid,
                service_name: "iMessage",
                style: guid.includes(";+;") ? 43 : 45
            }),
            getParticipants: () => new Map<number, Record<string, unknown>[]>(),
            hasMessageInChat: () => options.targetInChat ?? true
        },
        rcsEnabled: () => true,
        ...(options.ledger === "none"
            ? {}
            : {
                  // The production send ledger: a durable SQLite store, shared with message sends.
                  idempotency: new IdempotencyCache<SendResult>({
                      persistence: new SqliteIdempotencyStore<SendResult>(ledgerFile)
                  })
              })
    } as Parameters<typeof buildActionOperations>[0]);
    const run = (name: string, input: Record<string, unknown>) =>
        executeOperation(
            operations.find(operation => operation.name === name)!,
            { input, credential: "pw" },
            ctx,
            auth
        );
    return { transport, run, ledgerFile };
}

/** A classic one-to-one tapback and the three FP-006 shapes: group, emoji and part-N. */
const TAPBACKS = [
    { label: "classic one-to-one", action: "send-narrow-reaction", input: { chatGuid: DIRECT, reactionType: "love" } },
    { label: "group", action: "send-narrow-tapback", input: { chatGuid: GROUP, reactionType: "like" } },
    {
        label: "emoji",
        action: "send-narrow-tapback",
        input: { chatGuid: DIRECT, reactionType: "emoji", reactionEmoji: "🎉" }
    },
    { label: "part", action: "send-narrow-tapback", input: { chatGuid: DIRECT, reactionType: "laugh", partIndex: 2 } }
] as const;

function body(tapback: (typeof TAPBACKS)[number], extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { messageGuid: TARGET, partIndex: 0, ...tapback.input, ...extra };
}

/** Both kinds of "may have been sent": a helper error frame and a lost reply after the write. */
function unknownReply(tapback: (typeof TAPBACKS)[number]): Reply {
    return tapback.action === "send-narrow-reaction"
        ? () => ({ error: "helper did not acknowledge" })
        : () => {
              throw new PrivateApiTransportError("outcome_unknown", "reply lost after the write");
          };
}

test("without a tempGuid every tapback route behaves exactly as before: each request is sent", async () => {
    for (const ledger of ["durable", "none"] as const) {
        for (const tapback of TAPBACKS) {
            const { transport, run } = fixture({ ledger });
            const first = await run("send-reaction", body(tapback));
            const second = await run("send-reaction", body(tapback));
            assert.equal(first.status, 200, tapback.label);
            assert.deepEqual(first.data, { guid: "new-reaction-guid", viaPrivateApi: true });
            assert.equal(second.status, 200, tapback.label);
            assert.deepEqual(
                transport.requests.map(request => request.action),
                [tapback.action, tapback.action],
                `${tapback.label}: no key, no deduplication`
            );
        }
    }

    // The unkeyed unknown outcome keeps today's answers: 409 for FP-006, the generic 500 for classic.
    const group = fixture();
    group.transport.reply = unknownReply(TAPBACKS[1]);
    const unknownGroup = await group.run("send-reaction", body(TAPBACKS[1]));
    assert.equal(unknownGroup.status, 409);
    assert.equal(unknownGroup.error?.type, "imessage_restored_send_outcome_unknown");
    const classic = fixture();
    classic.transport.reply = unknownReply(TAPBACKS[0]);
    const unknownClassic = await classic.run("send-reaction", body(TAPBACKS[0]));
    assert.equal(unknownClassic.status, 500);
    assert.notEqual(unknownClassic.error?.type, "idempotency_outcome_unknown");
});

test("the same tempGuid twice is dispatched once and the retry gets the identical answer", async () => {
    for (const tapback of TAPBACKS) {
        const { transport, run } = fixture();
        const first = await run("send-reaction", body(tapback, { tempGuid: `retry-${tapback.label}` }));
        const retry = await run("send-reaction", body(tapback, { tempGuid: `retry-${tapback.label}` }));
        assert.equal(first.status, 200, tapback.label);
        assert.deepEqual(first.data, { guid: "new-reaction-guid", viaPrivateApi: true });
        assert.deepEqual(
            { status: retry.status, data: retry.data, error: retry.error },
            { status: first.status, data: first.data, error: first.error },
            tapback.label
        );
        assert.deepEqual(
            transport.requests.map(request => request.action),
            [tapback.action],
            `${tapback.label}: one helper dispatch`
        );
    }
});

test("a keyed tapback's acknowledgement survives a restart and is replayed from the durable ledger", async () => {
    const first = fixture();
    const sentOnce = await first.run("send-reaction", body(TAPBACKS[1], { tempGuid: "restart-key" }));
    assert.equal(sentOnce.status, 200);
    const reopened = fixture({ ledgerFile: first.ledgerFile });
    const replay = await reopened.run("send-reaction", body(TAPBACKS[1], { tempGuid: "restart-key" }));
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data, sentOnce.data);
    assert.deepEqual(reopened.transport.requests, [], "the reopened ledger answered without the helper");
});

test("the same tempGuid with a different reaction or target is a 409 and is never dispatched", async () => {
    for (const tapback of TAPBACKS) {
        const { transport, run } = fixture();
        const key = `reuse-${tapback.label}`;
        assert.equal((await run("send-reaction", body(tapback, { tempGuid: key }))).status, 200);
        const changes: Record<string, unknown>[] = [
            { messageGuid: OTHER_TARGET },
            tapback.input.reactionType === "emoji" ? { reactionEmoji: "👍" } : { reactionType: "-love" }
        ];
        for (const change of changes) {
            const reused = await run("send-reaction", body(tapback, { tempGuid: key, ...change }));
            assert.equal(reused.status, 409, `${tapback.label}: ${Object.keys(change).join()}`);
            assert.equal(reused.error?.type, "idempotency_key_reused");
            assert.equal(reused.error?.retryable, false);
        }
        assert.equal(transport.requests.length, 1, `${tapback.label}: only the first request was sent`);
    }
});

test("a keyed tapback whose outcome is unknown answers the same may-have-been-sent error on every retry", async () => {
    for (const tapback of TAPBACKS) {
        const { transport, run } = fixture();
        transport.reply = unknownReply(tapback);
        const key = `unknown-${tapback.label}`;
        const first = await run("send-reaction", body(tapback, { tempGuid: key }));
        assert.equal(first.status, 500, tapback.label);
        assert.equal(first.error?.type, "idempotency_outcome_unknown");
        assert.equal(first.error?.retryable, false);
        // Even once the helper would answer, the held key is never dispatched again.
        transport.reply = sent;
        const retry = await run("send-reaction", body(tapback, { tempGuid: key }));
        assert.deepEqual(
            { status: retry.status, error: retry.error },
            { status: first.status, error: first.error },
            tapback.label
        );
        assert.equal(transport.requests.length, 1, `${tapback.label}: sent at most once`);
    }
});

test("keyed refusals that were never dispatched free the key, exactly as message sends do", async () => {
    // The M1 group guard refused the chat before the write: 400 invalid target, key released.
    const guarded = fixture();
    guarded.transport.reply = () => {
        throw new PrivateApiGroupTargetRefusedError();
    };
    const refused = await guarded.run("send-reaction", body(TAPBACKS[1], { tempGuid: "guard-key" }));
    assert.equal(refused.status, 400);
    assert.equal(refused.error?.type, "imessage_restored_send_invalid_target");
    guarded.transport.reply = sent;
    const afterGuard = await guarded.run("send-reaction", body(TAPBACKS[1], { tempGuid: "guard-key" }));
    assert.equal(afterGuard.status, 200, "the same key may be sent once nothing was sent");
    assert.equal(guarded.transport.requests.length, 2);

    // A not_dispatched transport failure: 503 for both the FP-006 and classic commands, key released.
    for (const [tapback, type] of [
        [TAPBACKS[1], "imessage_restored_send_unavailable"],
        [TAPBACKS[0], "imessage_reaction_unavailable"]
    ] as const) {
        const { transport, run } = fixture();
        transport.reply = () => {
            throw new PrivateApiTransportError("not_dispatched", "helper went away before the write");
        };
        const unavailable = await run("send-reaction", body(tapback, { tempGuid: `nd-${tapback.label}` }));
        assert.equal(unavailable.status, 503, tapback.label);
        assert.equal(unavailable.error?.type, type);
        transport.reply = sent;
        const retried = await run("send-reaction", body(tapback, { tempGuid: `nd-${tapback.label}` }));
        assert.equal(retried.status, 200, tapback.label);
        assert.equal(transport.requests.length, 2, tapback.label);
    }

    // The FP-006 helper refused the command (409 rejected, nothing sent): key released.
    const rejecting = fixture();
    rejecting.transport.reply = () => ({ error: "refused", extra: { dispatchState: "not_dispatched" } });
    const rejected = await rejecting.run("send-reaction", body(TAPBACKS[2], { tempGuid: "rejected-key" }));
    assert.equal(rejected.status, 409);
    assert.equal(rejected.error?.type, "imessage_restored_send_rejected");
    rejecting.transport.reply = sent;
    assert.equal((await rejecting.run("send-reaction", body(TAPBACKS[2], { tempGuid: "rejected-key" }))).status, 200);

    // chat.db cannot prove the target: nothing reaches the helper and the key stays free.
    const foreign = fixture({ targetInChat: false });
    for (const tapback of TAPBACKS) {
        const answer = await foreign.run("send-reaction", body(tapback, { tempGuid: `foreign-${tapback.label}` }));
        assert.equal(answer.status, 400, tapback.label);
    }
    assert.deepEqual(foreign.transport.requests, []);
});

test("an invalid tempGuid gets the same answer as send-message, and nothing is sent", async () => {
    const { transport, run } = fixture();
    const oversized = "x".repeat(RCS_TEMP_GUID_MAX_BYTES + 1);
    const loneSurrogate = "bad-\uD800";
    for (const tempGuid of [oversized, loneSurrogate]) {
        const message = await run("send-message", { chatGuid: DIRECT, text: "synthetic", tempGuid });
        const reaction = await run("send-reaction", body(TAPBACKS[0], { tempGuid }));
        assert.equal(message.status, 400);
        assert.equal(message.error?.type, "idempotency_key_invalid");
        assert.deepEqual(
            { status: reaction.status, error: reaction.error },
            { status: message.status, error: message.error }
        );
    }
    for (const tempGuid of [42, null, { nested: "x" }]) {
        const message = await run("send-message", { chatGuid: DIRECT, text: "synthetic", tempGuid });
        const reaction = await run("send-reaction", body(TAPBACKS[1], { tempGuid }));
        assert.equal(message.status, 400);
        assert.equal(message.error?.type, "validation");
        assert.equal(reaction.status, 400);
        assert.equal(reaction.error?.type, "validation");
    }
    assert.deepEqual(transport.requests, []);
});

test("a tempGuid on an RCS reaction is refused before anything is sent; a keyed tapback needs the durable ledger", async () => {
    const { transport, run } = fixture();
    const rcs = await run("send-reaction", {
        chatGuid: RCS_CHAT,
        messageGuid: TARGET,
        reactionType: "love",
        tempGuid: "rcs-key"
    });
    assert.equal(rcs.status, 400);
    assert.equal(rcs.error?.type, "idempotency_key_invalid");
    assert.deepEqual(transport.requests, []);

    const unledgered = fixture({ ledger: "none" });
    const refused = await unledgered.run("send-reaction", body(TAPBACKS[0], { tempGuid: "no-ledger" }));
    assert.equal(refused.status, 503);
    assert.equal(refused.error?.type, "idempotency_persistence_unavailable");
    assert.deepEqual(unledgered.transport.requests, []);
});
