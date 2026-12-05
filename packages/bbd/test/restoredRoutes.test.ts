import assert from "node:assert/strict";
import { test } from "node:test";
import { executeOperation } from "../src/api/execute";
import { buildActionOperations } from "../src/api/operations/actionOperations";
import { createConsoleLogger } from "../src/core/logger";
import { AppleScriptFallback } from "../src/messaging/appleScriptFallback";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IdempotencyCache } from "../src/messaging/IdempotencyCache";
import { SqliteIdempotencyStore } from "../src/messaging/SqliteIdempotencyStore";
import { MessageSender, type SendResult } from "../src/messaging/MessageSender";
import { HelperIMessageReactionSender } from "../src/private-api/IMessageReactionSender";
import { HelperIMessageReadStateSender } from "../src/private-api/IMessageReadStateSender";
import { HelperIMessageEditSender } from "../src/private-api/IMessageEditSender";
import { HelperIMessageEffectSender } from "../src/private-api/IMessageEffectSender";
import { HelperIMessageTapbackSender } from "../src/private-api/IMessageTapbackSender";
import { HelperIMessageGroupReadStateSender } from "../src/private-api/IMessageGroupReadStateSender";
import { HelperIMessageGroupEditSender } from "../src/private-api/IMessageGroupEditSender";
import { HelperIMessageGroupEffectSender } from "../src/private-api/IMessageGroupEffectSender";
import { HelperIMessageGroupFormattedSender } from "../src/private-api/IMessageGroupFormattedSender";
import { HelperIMessageSubjectSender } from "../src/private-api/IMessageSubjectSender";
import { HelperIMessagePartReplySender } from "../src/private-api/IMessagePartReplySender";
import { HelperIMessageGroupPhotoSender } from "../src/private-api/IMessageGroupPhotoSender";
import { HelperIMessageGroupRenameSender } from "../src/private-api/IMessageGroupRenameSender";
import {
    DISABLED_IMESSAGE_RESTORED_FEATURES,
    type IMessageRestoredFeatureGate
} from "../src/private-api/IMessageRestoredFeatures";
import type { IMessageRestoredSenders } from "../src/private-api/IMessageRestoredSenders";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";

const silent = createConsoleLogger("fp006-routes", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const GROUP = "any;+;chat123456";
const DIRECT = "any;-;+15551234567";
const TARGET = "11111111-2222-3333-4444-555555555555";

class FakeTransport implements PrivateApiTransport {
    readonly requests: TransportRequest[] = [];
    constructor(private readonly reply: (request: TransportRequest) => TransportResponse) {}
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

function fixture(restoredGate: IMessageRestoredFeatureGate, targetInChat = true) {
    const transport = new FakeTransport(request => {
        const data = request.data as { chatGuid: string; messageGuid?: string };
        if (request.action === "edit-narrow-group-message" || request.action === "edit-narrow-message") {
            return { identifier: data.messageGuid! };
        }
        if (request.action.startsWith("mark-narrow-group"))
            return { identifier: data.chatGuid, extra: { chatGuid: data.chatGuid } };
        if (request.action === "mark-chat-read" || request.action === "mark-chat-unread") return {};
        if (request.action === "rename-narrow-group")
            return { identifier: data.chatGuid, extra: { operation: "rename" } };
        return { identifier: "new-message-guid", extra: { chatGuid: data.chatGuid } };
    });
    const restored: IMessageRestoredSenders = {
        gate: restoredGate,
        tapback: new HelperIMessageTapbackSender(transport, restoredGate),
        groupEdit: new HelperIMessageGroupEditSender(transport, restoredGate),
        groupEffect: new HelperIMessageGroupEffectSender(transport, restoredGate),
        groupFormatted: new HelperIMessageGroupFormattedSender(transport, restoredGate),
        groupReadState: new HelperIMessageGroupReadStateSender(transport, restoredGate),
        subject: new HelperIMessageSubjectSender(transport, restoredGate),
        partReply: new HelperIMessagePartReplySender(transport, restoredGate)
    };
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
        restored
    );
    const chatReader = {
        getChatByGuid: (guid: string) => ({
            ROWID: 1,
            guid,
            service_name: "iMessage",
            style: guid.includes(";+;") ? 43 : 45
        }),
        getParticipants: () => new Map<number, Record<string, unknown>[]>(),
        isMessageEligibleForEdit: (_chat: string, _message: string, _now: number, kind?: "direct" | "group") =>
            kind === undefined || kind === "direct" || kind === "group",
        hasMessageInChat: () => targetInChat
    };
    const operations = buildActionOperations({
        sender,
        chatReader,
        // A durable ledger, as production uses for every iMessage send.
        idempotency: new IdempotencyCache<SendResult>({
            persistence: new SqliteIdempotencyStore<SendResult>(
                path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fp006-ledger-")), "send.sqlite")
            )
        }),
        imessageReadState: new HelperIMessageReadStateSender(transport, true),
        imessageEdit: new HelperIMessageEditSender(transport, true),
        imessageEffect: new HelperIMessageEffectSender(transport, true),
        imessageGroupPhoto: new HelperIMessageGroupPhotoSender(transport, true, () =>
            restoredGate.acceptsAnyGroupPrefix()
        ),
        imessageGroupRename: new HelperIMessageGroupRenameSender(transport, true, () =>
            restoredGate.acceptsAnyGroupPrefix()
        )
    } as Parameters<typeof buildActionOperations>[0]);
    const run = (name: string, input: Record<string, unknown>) =>
        executeOperation(
            operations.find(operation => operation.name === name)!,
            { input, credential: "pw" },
            ctx,
            auth
        );
    return { transport, run };
}

test("with every FP-006 switch off, group targets are refused exactly as before and nothing new is sent", async () => {
    const { transport, run } = fixture(DISABLED_IMESSAGE_RESTORED_FEATURES);
    const reaction = await run("send-reaction", {
        chatGuid: GROUP,
        messageGuid: TARGET,
        reactionType: "love",
        partIndex: 0
    });
    assert.equal(reaction.status, 400);
    const emoji = await run("send-reaction", {
        chatGuid: DIRECT,
        messageGuid: TARGET,
        reactionType: "emoji",
        reactionEmoji: "🎉",
        partIndex: 0
    });
    assert.equal(emoji.status, 400);
    const read = await run("mark-chat-read", { guid: GROUP });
    assert.equal(read.status, 400);
    const edit = await run("edit-message", { guid: TARGET, chatGuid: GROUP, editedText: "x" });
    assert.equal(edit.status, 400);
    const effect = await run("send-imessage-effect", {
        chatGuid: GROUP,
        message: "yay",
        effectId: "com.apple.messages.effect.CKConfettiEffect",
        tempGuid: "e1"
    });
    assert.equal(effect.status, 400);
    const formatted = await run("send-imessage-formatted-message", {
        chatGuid: GROUP,
        message: "hello there",
        textFormatting: [{ start: 0, length: 5, styles: ["bold"] }],
        tempGuid: "f1"
    });
    assert.equal(formatted.status, 400);
    // The pinned helper refuses any;+;, so the reviewed rename must too while no FP-006 build runs.
    const rename = await run("rename-imessage-group", { guid: GROUP, displayName: "Weekend", tempGuid: "r1" });
    assert.equal(rename.status, 400);
    assert.equal(rename.error?.type, "imessage_group_rename_invalid_target");
    assert.deepEqual(transport.requests, [], "no FP-006 command and no any;+; group command reached the helper");
});

test("with the switches on, group tapbacks, edits, effects and read state reach only their FP-006 commands", async () => {
    const { transport, run } = fixture(allOn);
    const reaction = await run("send-reaction", {
        chatGuid: GROUP,
        messageGuid: TARGET,
        reactionType: "emoji",
        reactionEmoji: "🎉",
        partIndex: 2
    });
    assert.equal(reaction.status, 200, JSON.stringify(reaction));
    const read = await run("mark-chat-read", { guid: GROUP });
    assert.equal(read.status, 200, JSON.stringify(read));
    const unread = await run("mark-chat-unread", { guid: GROUP });
    assert.equal(unread.status, 200);
    const edit = await run("edit-message", { guid: TARGET, chatGuid: GROUP, editedText: "fixed" });
    assert.equal(edit.status, 200, JSON.stringify(edit));
    const effect = await run("send-imessage-effect", {
        chatGuid: GROUP,
        message: "yay",
        effectId: "com.apple.messages.effect.CKConfettiEffect",
        tempGuid: "e2"
    });
    assert.equal(effect.status, 200, JSON.stringify(effect));
    const formatted = await run("send-imessage-formatted-message", {
        chatGuid: GROUP,
        message: "hello there",
        textFormatting: [{ start: 0, length: 5, styles: ["bold"] }],
        tempGuid: "f2"
    });
    assert.equal(formatted.status, 200, JSON.stringify(formatted));
    const directRead = await run("mark-chat-read", { guid: DIRECT });
    assert.equal(directRead.status, 200);
    // The FP-006 build accepts any;+; for the reviewed rename (chat.db still proves an iMessage group).
    const rename = await run("rename-imessage-group", { guid: GROUP, displayName: "Weekend", tempGuid: "r2" });
    assert.notEqual(rename.error?.type, "imessage_group_rename_invalid_target", JSON.stringify(rename));
    assert.deepEqual(
        transport.requests.map(request => request.action),
        [
            "send-narrow-tapback",
            "mark-narrow-group-read",
            "mark-narrow-group-unread",
            "edit-narrow-group-message",
            "send-narrow-group-effect",
            "send-narrow-group-formatted-message",
            "mark-chat-read",
            "rename-narrow-group"
        ],
        "one-to-one keeps the reviewed command"
    );
});

test("subject sends use their own command only while the subject switch is on", async () => {
    const on = fixture(allOn);
    const sent = await on.run("send-message", { chatGuid: GROUP, text: "Dinner?", subject: "Plans", tempGuid: "s1" });
    assert.equal(sent.status, 200, JSON.stringify(sent));
    assert.deepEqual(on.transport.requests, [
        { action: "send-narrow-subject-message", data: { chatGuid: GROUP, subject: "Plans", message: "Dinner?" } }
    ]);
    const bad = await on.run("send-message", {
        chatGuid: GROUP,
        text: "Dinner?",
        subject: "Plans",
        effectId: "com.apple.messages.effect.CKConfettiEffect",
        tempGuid: "s2"
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.error?.type, "imessage_restored_send_invalid_target");

    const off = fixture(DISABLED_IMESSAGE_RESTORED_FEATURES);
    // With the switch off the request takes the unchanged legacy text path (which production's
    // disabled broad transport refuses); it never reaches the FP-006 command.
    await off.run("send-message", { chatGuid: DIRECT, text: "Dinner?", subject: "Plans", tempGuid: "s3" });
    assert.equal(
        off.transport.requests.some(request => request.action === "send-narrow-subject-message"),
        false
    );
});

test("FP-006 tapback and part-reply input refusals are 400s, and tapbacks prove the chat and target in chat.db", async () => {
    const on = fixture(allOn);
    const twoEmoji = await on.run("send-reaction", {
        chatGuid: GROUP,
        messageGuid: TARGET,
        reactionType: "emoji",
        reactionEmoji: "🎉🎉",
        partIndex: 0
    });
    assert.equal(twoEmoji.status, 400);
    assert.equal(twoEmoji.error?.type, "validation");
    const tooFarPart = await on.run("send-reaction", {
        chatGuid: GROUP,
        messageGuid: TARGET,
        reactionType: "love",
        partIndex: 64
    });
    assert.equal(tooFarPart.status, 400);
    const controlText = await on.run("send-message", {
        chatGuid: GROUP,
        text: "bad\u0007bell",
        selectedMessageGuid: TARGET,
        partIndex: 1,
        tempGuid: "pr-bad"
    });
    assert.equal(controlText.status, 400);
    assert.equal(controlText.error?.type, "validation");
    assert.deepEqual(on.transport.requests, [], "invalid input never reaches the helper");

    const notInChat = fixture(allOn, false);
    const foreign = await notInChat.run("send-reaction", {
        chatGuid: GROUP,
        messageGuid: TARGET,
        reactionType: "love",
        partIndex: 0
    });
    assert.equal(foreign.status, 400);
    assert.equal(foreign.error?.type, "imessage_restored_send_invalid_target");
    assert.deepEqual(notInChat.transport.requests, [], "a target outside the chat is never sent");
});

test("only what the classic command can't do takes the FP-006 path; a plain one-to-one tapback stays classic", async () => {
    const off: IMessageRestoredFeatureGate = { acceptsAnyGroupPrefix: () => false, isEnabled: () => false };
    const love = (chatGuid: string) => ({ chatGuid, messageGuid: TARGET, reactionType: "love", partIndex: 0 });
    const party = { chatGuid: DIRECT, messageGuid: TARGET, reactionType: "emoji", reactionEmoji: "🎉", partIndex: 0 };

    // Switches on: a one-to-one emoji tapback is FP-006 and answers with the restored error.
    const onForeign = fixture(allOn, false);
    const restored = await onForeign.run("send-reaction", party);
    assert.equal(restored.status, 400);
    assert.equal(restored.error?.type, "imessage_restored_send_invalid_target");
    // Switches on: a classic one-to-one tapback on part zero is still the classic path and error.
    const stillClassic = await onForeign.run("send-reaction", love(DIRECT));
    assert.equal(stillClassic.status, 400);
    assert.equal(stillClassic.error?.type, "imessage_reaction_invalid_target");
    assert.deepEqual(onForeign.transport.requests, []);

    // Switches off: neither an emoji nor a group tapback reaches either command.
    const offAny = fixture(off);
    for (const input of [party, love(GROUP)]) {
        const refused = await offAny.run("send-reaction", input);
        assert.equal(refused.status, 400);
        assert.equal(refused.error?.type, "validation");
    }
    assert.deepEqual(offAny.transport.requests, []);

    // Switches off, target proven: the classic command sends it.
    const offOk = fixture(off);
    const sent = await offOk.run("send-reaction", love(DIRECT));
    assert.equal(sent.status, 200);
    assert.deepEqual(
        offOk.transport.requests.map(request => request.action),
        ["send-narrow-reaction"]
    );
});

test("an FP-006 tapback whose outcome is unknown answers 409 imessage_restored_send_outcome_unknown, not retryable", async () => {
    const transport = new FakeTransport(() => ({
        error: "send outcome unknown",
        extra: { dispatchState: "outcome_unknown" }
    }));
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
    const operation = buildActionOperations({
        sender,
        chatReader: {
            getChatByGuid: (guid: string) => ({ ROWID: 1, guid, service_name: "iMessage", style: 43 }),
            getParticipants: () => new Map<number, Record<string, unknown>[]>(),
            hasMessageInChat: () => true
        }
    } as Parameters<typeof buildActionOperations>[0]).find(candidate => candidate.name === "send-reaction")!;
    const answer = await executeOperation(
        operation,
        { input: { chatGuid: GROUP, messageGuid: TARGET, reactionType: "love", partIndex: 0 }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(answer.status, 409);
    assert.equal(answer.error?.type, "imessage_restored_send_outcome_unknown");
    assert.equal(answer.error?.retryable, false);
    assert.equal(transport.requests.length, 1, "sent at most once");
});
