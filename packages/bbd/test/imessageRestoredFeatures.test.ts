import assert from "node:assert/strict";
import { HelperIMessageGroupFormattedSender } from "../src/private-api/IMessageGroupFormattedSender";
import {
    IMessageFormattedInvalidTargetError,
    IMessageFormattedOutcomeUnknownError,
    IMessageFormattedRejectedError,
    IMessageFormattedUnavailableError
} from "../src/private-api/IMessageFormattedSender";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
    classifyRestoredReply,
    createIMessageRestoredFeatureGate,
    DISABLED_IMESSAGE_RESTORED_FEATURES,
    FP006_MESSAGES_HELPER_SHA256S,
    IMESSAGE_RESTORED_FEATURES,
    IMessageRestoredSendInvalidTargetError,
    IMessageRestoredSendOutcomeUnknownError,
    IMessageRestoredSendRejectedError,
    IMessageRestoredSendUnavailableError,
    isValidRestoredText,
    matchesReviewedGroupGuidPrefix,
    restoredChatKind,
    type IMessageRestoredFeature,
    type IMessageRestoredFeatureGate
} from "../src/private-api/IMessageRestoredFeatures";
import {
    HELPER_ACTIONS_BY_ROLE,
    PrivateApiTransportError,
    type TransportRequest,
    type TransportResponse
} from "../src/private-api/PrivateApiTransport";
import { HelperIMessageTapbackSender, tapbackFeaturesFor } from "../src/private-api/IMessageTapbackSender";
import { HelperIMessagePartReplySender } from "../src/private-api/IMessagePartReplySender";
import { HelperIMessageGroupEditSender } from "../src/private-api/IMessageGroupEditSender";
import { HelperIMessageGroupUnsendSender } from "../src/private-api/IMessageGroupUnsendSender";
import { HelperIMessageGroupEffectSender } from "../src/private-api/IMessageGroupEffectSender";
import { HelperIMessageGroupReadStateSender } from "../src/private-api/IMessageGroupReadStateSender";
import { HelperIMessageGroupContactSender } from "../src/private-api/IMessageGroupContactSender";
import { HelperIMessageGroupLocationSender } from "../src/private-api/IMessageGroupLocationSender";
import { HelperIMessageAttachmentsSender } from "../src/private-api/IMessageAttachmentsSender";
import { HelperIMessageSubjectSender } from "../src/private-api/IMessageSubjectSender";
import {
    IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES,
    restoredAttachmentKindForName,
    restoredAttachmentSignatureMatches
} from "../src/private-api/restoredAttachmentTypes";
import { IMessageReplyUnavailableError } from "../src/private-api/IMessageReplySender";
import {
    IMessageEditInvalidTargetError,
    IMessageEditOutcomeUnknownError,
    IMessageEditRejectedError,
    IMessageEditUnavailableError
} from "../src/private-api/IMessageEditSender";
import {
    IMessageUnsendOutcomeUnknownError,
    IMessageUnsendRejectedError,
    IMessageUnsendUnavailableError
} from "../src/private-api/IMessageUnsendSender";
import {
    IMessageEffectOutcomeUnknownError,
    IMessageEffectRejectedError,
    IMessageEffectUnavailableError
} from "../src/private-api/IMessageEffectSender";
import {
    IMessageReadStateOutcomeUnknownError,
    IMessageReadStateRejectedError,
    IMessageReadStateUnavailableError
} from "../src/private-api/IMessageReadStateSender";
import {
    IMessageContactOutcomeUnknownError,
    IMessageContactUnavailableError
} from "../src/private-api/IMessageContactSender";
import { IMessageLocationUnavailableError } from "../src/private-api/IMessageLocationSender";
import { HelperIMessageGroupRenameSender } from "../src/private-api/IMessageGroupRenameSender";
import { isValidIMessageGroupPhotoGuid } from "../src/private-api/IMessageGroupPhotoSender";
import { isValidIMessageGroupParticipantGuid } from "../src/private-api/IMessageGroupParticipantAdder";
import { isValidIMessageMentionChatGuid } from "../src/private-api/IMessageMentionSender";
import { isValidIMessageRemoteDeleteChatGuid } from "../src/private-api/IMessageRemoteDeleteSender";
import { buildVCard } from "../src/messaging/vcard";
import { buildVLocation, VLOCATION_FILE_NAME } from "../src/messaging/vlocation";
import { parseConfig } from "../src/config/configSchema";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";

const DIGEST = "a".repeat(64);
const GROUP = "any;+;chat123456";
const IMESSAGE_GROUP = "iMessage;+;chat123456";
const DIRECT = "any;-;+15551234567";
const TARGET = "11111111-2222-3333-4444-555555555555";
const SENT = "99999999-8888-7777-6666-555555555555";

function allOn(): IMessageRestoredFeatureGate {
    return createIMessageRestoredFeatureGate({
        helperSha256: DIGEST,
        ownerEnabled: () => true,
        helperConnected: () => true,
        admittedSha256s: new Set([DIGEST])
    });
}

function only(...features: IMessageRestoredFeature[]): IMessageRestoredFeatureGate {
    return { acceptsAnyGroupPrefix: () => true, isEnabled: feature => features.includes(feature) };
}

function fakeTransport(reply: TransportResponse | (() => Promise<TransportResponse>), connected = true) {
    const requests: TransportRequest[] = [];
    return {
        requests,
        transport: {
            isConnected: () => connected,
            send: async (request: TransportRequest): Promise<TransportResponse> => {
                requests.push(request);
                return typeof reply === "function" ? reply() : reply;
            }
        }
    };
}

const sent = (chatGuid = GROUP): TransportResponse => ({ identifier: SENT, extra: { chatGuid } });
const refused: TransportResponse = { error: "chat is unavailable", extra: { dispatchState: "not_dispatched" } };
const unknown: TransportResponse = { error: "send outcome unknown", extra: { dispatchState: "outcome_unknown" } };

// ---------------------------------------------------------------------------------------------
// Gate and defaults
// ---------------------------------------------------------------------------------------------

test("FP-006 switches all default to false: only the FP-006 helper build is listed, signed and as packaged", () => {
    assert.deepEqual(
        [...FP006_MESSAGES_HELPER_SHA256S],
        [
            "1377ed65360b52fa2d7c026848a2f593f69c5a18e08da439181d7ec6edc0cf78",
            // The same build after Gator.app's local-adhoc-resign-v1 packaging: the digest bbd receives.
            "a9ce4567ed2031a824631879bc7c8a4eb582971ab5fc268684bb9663e92c6aaa"
        ]
    );
    const pinnedHelper = createIMessageRestoredFeatureGate({
        // The currently pinned 49514a1 helper's digest is not listed.
        helperSha256: "4e7a8f51ca22cd3b6c8c6b9af26db0e24f4e31cf9d262a119fcad17895a490f3",
        ownerEnabled: () => true,
        helperConnected: () => true
    });
    for (const feature of IMESSAGE_RESTORED_FEATURES) {
        assert.equal(pinnedHelper.isEnabled(feature), false, feature);
        assert.equal(DISABLED_IMESSAGE_RESTORED_FEATURES.isEnabled(feature), false, feature);
    }
    assert.equal(pinnedHelper.acceptsAnyGroupPrefix(), false);
    assert.equal(parseConfig({}).imessageRestoredFeaturesEnabled, false);
});

test("FP-006 gate opens for the helper digest Gator.app ships (packaged), using the default list", () => {
    // Production 2.0.44 receives the packaged digest, not the Apple Development-signed one, so the
    // default list must admit it or every restored switch silently stays off.
    const packaged = createIMessageRestoredFeatureGate({
        helperSha256: "a9ce4567ed2031a824631879bc7c8a4eb582971ab5fc268684bb9663e92c6aaa",
        ownerEnabled: () => true,
        helperConnected: () => true
    });
    for (const feature of IMESSAGE_RESTORED_FEATURES) assert.equal(packaged.isEnabled(feature), true, feature);
    assert.equal(packaged.acceptsAnyGroupPrefix(), true);
});

test("FP-006 gate needs a listed build AND the owner setting AND a connected helper", () => {
    let owner = false;
    let connected = true;
    const gate = createIMessageRestoredFeatureGate({
        helperSha256: DIGEST,
        ownerEnabled: () => owner,
        helperConnected: () => connected,
        admittedSha256s: new Set([DIGEST])
    });
    assert.equal(gate.acceptsAnyGroupPrefix(), false, "owner setting off: any;+; stays refused");
    assert.equal(gate.isEnabled("supports_imessage_group_reactions"), false, "owner setting off");
    owner = true;
    assert.equal(gate.isEnabled("supports_imessage_group_reactions"), true);
    assert.equal(gate.acceptsAnyGroupPrefix(), true);
    connected = false;
    assert.equal(gate.isEnabled("supports_imessage_group_reactions"), false, "helper disconnected");
    connected = true;
    assert.equal(gate.isEnabled("supports_not_a_feature" as IMessageRestoredFeature), false);

    const unlisted = createIMessageRestoredFeatureGate({
        helperSha256: "b".repeat(64),
        ownerEnabled: () => true,
        helperConnected: () => true,
        admittedSha256s: new Set([DIGEST])
    });
    assert.equal(unlisted.isEnabled("supports_imessage_subject"), false);
    assert.equal(unlisted.acceptsAnyGroupPrefix(), false);
    const throwing = createIMessageRestoredFeatureGate({
        helperSha256: DIGEST,
        ownerEnabled: () => {
            throw new Error("config read failed");
        },
        helperConnected: () => true,
        admittedSha256s: new Set([DIGEST])
    });
    assert.equal(throwing.isEnabled("supports_imessage_subject"), false);
});

test("server-info reports FP-006 as one extended fact, false by default and true only from the live probe", async () => {
    const logger = createConsoleLogger("fp006-test", { level: "fatal" });
    const serverInfo = async (probe?: (feature: IMessageRestoredFeature) => boolean) => {
        const store = new InMemoryConfigStore();
        const operation = buildCoreOperations({
            configStore: store,
            configService: {
                snapshot: () => ({
                    authority: { generation: "00000000-0000-4000-8000-000000000002", revision: 0 },
                    config: structuredClone(store.getConfig())
                })
            },
            version: "2.0.38",
            now: () => 1_800_000_000_000,
            ...(probe ? { supportsIMessageRestoredFeature: probe } : {})
        } as Parameters<typeof buildCoreOperations>[0]).find(candidate => candidate.name === "server-info")!;
        const result = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger },
            { password: "shared-password" }
        );
        assert.equal(result.status, 200);
        const data = result.data as { capabilities: { imessage: { extended: boolean } } } & Record<string, unknown>;
        for (const feature of IMESSAGE_RESTORED_FEATURES) assert.equal(feature in data, false, feature);
        return data.capabilities.imessage.extended;
    };
    const defaults = await serverInfo();
    assert.equal(defaults, false);
    assert.equal(await serverInfo(() => true), true);
    assert.equal(await serverInfo(() => false), false);
    const throwing = await serverInfo(() => {
        throw new Error("probe failed");
    });
    assert.equal(throwing, false);
});

test("every FP-006 action is on the Messages helper allowlist", () => {
    for (const action of [
        "send-narrow-tapback",
        "send-narrow-part-reply",
        "edit-narrow-group-message",
        "unsend-narrow-group-message",
        "send-narrow-group-effect",
        "send-narrow-group-formatted-message",
        "mark-narrow-group-read",
        "mark-narrow-group-unread",
        "send-narrow-group-contact",
        "send-narrow-group-location",
        "send-narrow-attachments",
        "send-narrow-subject-message"
    ]) {
        assert.equal(HELPER_ACTIONS_BY_ROLE.messages.has(action), true, action);
        assert.equal(HELPER_ACTIONS_BY_ROLE.facetime.has(action), false, action);
    }
});

// ---------------------------------------------------------------------------------------------
// Addressing and reply classification
// ---------------------------------------------------------------------------------------------

test("FP-006 chat addressing accepts iMessage and any prefixes for groups and one-to-one only", () => {
    assert.equal(restoredChatKind(GROUP), "group");
    assert.equal(restoredChatKind(IMESSAGE_GROUP), "group");
    assert.equal(restoredChatKind(DIRECT), "direct");
    assert.equal(restoredChatKind("iMessage;-;a@b.c"), "direct");
    for (const invalid of ["SMS;+;chat1", "RCS;-;+1555", "any;+;", "iMessage;+;x\n", " any;+;x", 7, undefined]) {
        assert.equal(restoredChatKind(invalid), undefined, String(invalid));
    }
});

test("reviewed group senders accept any;+; only when the running helper accepts it", async () => {
    assert.equal(matchesReviewedGroupGuidPrefix(IMESSAGE_GROUP, false), true);
    assert.equal(matchesReviewedGroupGuidPrefix(GROUP, false), false);
    assert.equal(matchesReviewedGroupGuidPrefix(GROUP, true), true);
    assert.equal(matchesReviewedGroupGuidPrefix("SMS;+;chat1", true), false);
    for (const validator of [
        isValidIMessageGroupPhotoGuid,
        isValidIMessageGroupParticipantGuid,
        isValidIMessageMentionChatGuid,
        isValidIMessageRemoteDeleteChatGuid
    ]) {
        assert.equal(validator(IMESSAGE_GROUP), true);
        assert.equal(validator(GROUP), false, "pinned helper: any;+; refused");
        assert.equal(validator(GROUP, true), true, "FP-006 build: any;+; admitted");
        assert.equal(validator("SMS;+;chat1", true), false);
    }

    let acceptsAny = false;
    const { requests, transport } = fakeTransport({ identifier: GROUP, extra: { operation: "rename" } });
    const rename = new HelperIMessageGroupRenameSender(transport, true, () => acceptsAny);
    await assert.rejects(rename.renameGroup({ chatGuid: GROUP, displayName: "Weekend" }));
    assert.equal(requests.length, 0, "the pinned helper never receives any;+;");
    acceptsAny = true;
    await rename.renameGroup({ chatGuid: GROUP, displayName: "Weekend" }).catch(() => undefined);
    assert.equal(requests.length, 1, "the FP-006 build receives any;+;");
    assert.equal((requests[0]!.data as { chatGuid: string }).chatGuid, GROUP);
});

test("FP-006 replies: only exact not_dispatched is a refusal; only exact success is sent", () => {
    assert.deepEqual(classifyRestoredReply(sent(), GROUP), { kind: "sent", identifier: SENT, chatGuid: GROUP });
    assert.deepEqual(classifyRestoredReply(sent(GROUP), IMESSAGE_GROUP), {
        kind: "sent",
        identifier: SENT,
        chatGuid: GROUP
    });
    assert.deepEqual(classifyRestoredReply(refused, GROUP), { kind: "refused" });
    assert.deepEqual(classifyRestoredReply(unknown, GROUP), { kind: "unknown" });
    for (const malformed of [
        {},
        { identifier: SENT },
        { identifier: SENT, extra: { chatGuid: "any;+;other" } },
        { identifier: SENT, extra: { chatGuid: "any;-;chat123456" } },
        { identifier: SENT, extra: { chatGuid: GROUP, extra: 1 } },
        { identifier: "", extra: { chatGuid: GROUP } },
        { error: "bad" },
        { error: "bad", extra: { dispatchState: "maybe" } }
    ] as TransportResponse[]) {
        assert.deepEqual(classifyRestoredReply(malformed, GROUP), { kind: "unknown" }, JSON.stringify(malformed));
    }
    assert.deepEqual(
        classifyRestoredReply({ identifier: TARGET, extra: { chatGuid: GROUP } }, GROUP, {
            forbiddenIdentifier: TARGET
        }),
        {
            kind: "unknown"
        }
    );
    assert.equal(isValidRestoredText("hi\tthere\n"), true);
    assert.equal(isValidRestoredText("bad\u0007"), false);
    assert.equal(isValidRestoredText("obj￼"), false);
    assert.equal(isValidRestoredText("   "), false);
});

// ---------------------------------------------------------------------------------------------
// Senders
// ---------------------------------------------------------------------------------------------

test("tapback sender: switch off never dispatches; group, emoji and part tapbacks each need their switch", async () => {
    const off = fakeTransport(sent());
    const offSender = new HelperIMessageTapbackSender(off.transport, DISABLED_IMESSAGE_RESTORED_FEATURES);
    const input = { chatGuid: GROUP, messageGuid: TARGET, partIndex: 0, reactionType: "love" };
    assert.equal(offSender.canSend(input), false);
    await assert.rejects(offSender.sendTapback(input), IMessageRestoredSendUnavailableError);
    assert.equal(off.requests.length, 0);

    assert.deepEqual(tapbackFeaturesFor({ chatGuid: DIRECT, reactionType: "love", partIndex: 0 }), []);
    assert.deepEqual(tapbackFeaturesFor({ chatGuid: GROUP, reactionType: "-emoji", partIndex: 2 }), [
        "supports_imessage_group_reactions",
        "supports_imessage_emoji_reactions",
        "supports_imessage_part_reactions"
    ]);
    const groupOnly = new HelperIMessageTapbackSender(
        fakeTransport(sent()).transport,
        only("supports_imessage_group_reactions")
    );
    assert.equal(groupOnly.canSend(input), true);
    assert.equal(groupOnly.canSend({ ...input, partIndex: 1 }), false, "part switch off");
    assert.equal(groupOnly.canSend({ ...input, reactionType: "emoji" }), false, "emoji switch off");
    assert.equal(groupOnly.canSend({ ...input, chatGuid: DIRECT }), false, "reviewed one-to-one path covers it");

    const on = fakeTransport(sent());
    const sender = new HelperIMessageTapbackSender(on.transport, allOn());
    assert.deepEqual(await sender.sendTapback({ ...input, reactionType: "emoji", emoji: "🎉", partIndex: 3 }), {
        guid: SENT,
        chatGuid: GROUP
    });
    assert.deepEqual(on.requests, [
        {
            action: "send-narrow-tapback",
            data: {
                chatGuid: GROUP,
                selectedMessageGuid: TARGET,
                partIndex: 3,
                reactionType: "emoji",
                reactionEmoji: "🎉"
            }
        }
    ]);
    // iMessage;+; is accepted and the helper's stored any;+; alias is a valid acknowledgement.
    await sender.sendTapback({ ...input, chatGuid: IMESSAGE_GROUP });
    for (const invalid of [
        { ...input, reactionType: "emoji" },
        { ...input, reactionType: "emoji", emoji: "🎉🎉" },
        { ...input, reactionType: "love", emoji: "🎉" },
        { ...input, reactionType: "sticker" },
        { ...input, partIndex: 64 },
        { ...input, chatGuid: "SMS;+;chat1" }
    ]) {
        await assert.rejects(sender.sendTapback(invalid), IMessageRestoredSendInvalidTargetError);
    }
    assert.equal(on.requests.length, 2, "invalid inputs never reach the helper");

    const refusedSender = new HelperIMessageTapbackSender(fakeTransport(refused).transport, allOn());
    await assert.rejects(refusedSender.sendTapback(input), IMessageRestoredSendRejectedError);
    let calls = 0;
    const unknownSender = new HelperIMessageTapbackSender(
        fakeTransport(async () => {
            calls++;
            return unknown;
        }).transport,
        allOn()
    );
    await assert.rejects(unknownSender.sendTapback(input), IMessageRestoredSendOutcomeUnknownError);
    assert.equal(calls, 1, "outcome_unknown is never retried");
    const echoTarget = new HelperIMessageTapbackSender(
        fakeTransport({ identifier: TARGET, extra: { chatGuid: GROUP } }).transport,
        allOn()
    );
    await assert.rejects(echoTarget.sendTapback(input), IMessageRestoredSendOutcomeUnknownError);
});

test("part reply sender: group and part replies need their switches; refusals are not-sent, unknowns are not retried", async () => {
    const input = { chatGuid: GROUP, messageGuid: TARGET, partIndex: 2, text: "ok" };
    const off = fakeTransport(sent());
    await assert.rejects(
        new HelperIMessagePartReplySender(off.transport, only("supports_imessage_group_replies")).sendPartReply(input),
        IMessageReplyUnavailableError
    );
    assert.equal(off.requests.length, 0);
    const on = fakeTransport(sent());
    const sender = new HelperIMessagePartReplySender(on.transport, allOn());
    assert.deepEqual(await sender.sendPartReply(input), { guid: SENT, chatGuid: GROUP });
    assert.deepEqual(on.requests[0], {
        action: "send-narrow-part-reply",
        data: { chatGuid: GROUP, selectedMessageGuid: TARGET, partIndex: 2, message: "ok" }
    });
    await assert.rejects(
        new HelperIMessagePartReplySender(fakeTransport(refused).transport, allOn()).sendPartReply(input),
        IMessageReplyUnavailableError
    );
    await assert.rejects(
        new HelperIMessagePartReplySender(fakeTransport(unknown).transport, allOn()).sendPartReply(input),
        error => error instanceof PrivateApiTransportError && error.dispatchState === "outcome_unknown"
    );
    await assert.rejects(sender.sendPartReply({ ...input, text: "\u0000" }), PrivateApiTransportError);
});

test("group edit and unsend senders reuse the reviewed reply format and error classes", async () => {
    const editInput = { chatGuid: GROUP, messageGuid: TARGET, partIndex: 0, editedText: "fixed" };
    const off = fakeTransport({ identifier: TARGET });
    const offEdit = new HelperIMessageGroupEditSender(off.transport, DISABLED_IMESSAGE_RESTORED_FEATURES);
    assert.equal(offEdit.isConnected(), false);
    await assert.rejects(offEdit.editMessage(editInput), IMessageEditUnavailableError);
    assert.equal(off.requests.length, 0);

    const on = fakeTransport({ identifier: TARGET });
    const edit = new HelperIMessageGroupEditSender(on.transport, allOn());
    assert.deepEqual(await edit.editMessage(editInput), { guid: TARGET });
    assert.equal(on.requests[0]!.action, "edit-narrow-group-message");
    assert.deepEqual(await edit.editMessage({ ...editInput, chatGuid: IMESSAGE_GROUP }), { guid: TARGET });
    await assert.rejects(edit.editMessage({ ...editInput, chatGuid: DIRECT }), IMessageEditInvalidTargetError);
    await assert.rejects(
        new HelperIMessageGroupEditSender(
            fakeTransport({ error: "x", extra: { errorCode: "INVALID_HELPER_REQUEST" } }).transport,
            allOn()
        ).editMessage(editInput),
        IMessageEditRejectedError
    );
    await assert.rejects(
        new HelperIMessageGroupEditSender(
            fakeTransport({ error: "edit dispatch outcome unknown" }).transport,
            allOn()
        ).editMessage(editInput),
        IMessageEditOutcomeUnknownError
    );
    await assert.rejects(
        new HelperIMessageGroupEditSender(fakeTransport({ identifier: "other" }).transport, allOn()).editMessage(
            editInput
        ),
        IMessageEditOutcomeUnknownError
    );

    const unsendInput = { chatGuid: GROUP, messageGuid: TARGET, partIndex: 0 };
    const offUnsend = new HelperIMessageGroupUnsendSender(off.transport, only("supports_imessage_group_edit"));
    await assert.rejects(offUnsend.unsendMessage(unsendInput), IMessageUnsendUnavailableError);
    const unsendOn = fakeTransport({ identifier: TARGET });
    assert.deepEqual(
        await new HelperIMessageGroupUnsendSender(unsendOn.transport, allOn()).unsendMessage(unsendInput),
        { guid: TARGET }
    );
    assert.equal(unsendOn.requests[0]!.action, "unsend-narrow-group-message");
    await assert.rejects(
        new HelperIMessageGroupUnsendSender(fakeTransport({ error: "too old" }).transport, allOn()).unsendMessage(
            unsendInput
        ),
        IMessageUnsendRejectedError
    );
    await assert.rejects(
        new HelperIMessageGroupUnsendSender(
            fakeTransport({ error: "unsend dispatch outcome unknown" }).transport,
            allOn()
        ).unsendMessage(unsendInput),
        IMessageUnsendOutcomeUnknownError
    );
});

test("group formatted sender: switch, group-only, refusal and unknown paths", async () => {
    const formatted = {
        chatGuid: GROUP,
        message: "hello there",
        textFormatting: [{ start: 0, length: 5, styles: ["bold" as const, "italic" as const] }]
    };
    const off = fakeTransport(sent());
    await assert.rejects(
        new HelperIMessageGroupFormattedSender(off.transport, DISABLED_IMESSAGE_RESTORED_FEATURES).sendFormatted(
            formatted
        ),
        IMessageFormattedUnavailableError
    );
    assert.equal(off.requests.length, 0);
    const on = fakeTransport(sent());
    assert.deepEqual(await new HelperIMessageGroupFormattedSender(on.transport, allOn()).sendFormatted(formatted), {
        guid: SENT
    });
    assert.deepEqual(on.requests[0], { action: "send-narrow-group-formatted-message", data: formatted });
    await assert.rejects(
        new HelperIMessageGroupFormattedSender(fakeTransport(refused).transport, allOn()).sendFormatted(formatted),
        IMessageFormattedRejectedError
    );
    await assert.rejects(
        new HelperIMessageGroupFormattedSender(fakeTransport(unknown).transport, allOn()).sendFormatted(formatted),
        IMessageFormattedOutcomeUnknownError
    );
    const direct = fakeTransport(sent());
    await assert.rejects(
        new HelperIMessageGroupFormattedSender(direct.transport, allOn()).sendFormatted({
            ...formatted,
            chatGuid: "iMessage;-;friend@example.invalid"
        }),
        IMessageFormattedInvalidTargetError
    );
    await assert.rejects(
        new HelperIMessageGroupFormattedSender(direct.transport, allOn()).sendFormatted({
            ...formatted,
            textFormatting: [{ start: 0, length: 99, styles: ["bold" as const] }]
        }),
        IMessageFormattedInvalidTargetError
    );
    assert.equal(direct.requests.length, 0);
});

test("group effect and group read-state senders: switch, group-only, refusal and unknown paths", async () => {
    const effect = { chatGuid: GROUP, message: "yay", effectId: "com.apple.messages.effect.CKConfettiEffect" as const };
    const off = fakeTransport(sent());
    await assert.rejects(
        new HelperIMessageGroupEffectSender(off.transport, DISABLED_IMESSAGE_RESTORED_FEATURES).sendEffect(effect),
        IMessageEffectUnavailableError
    );
    assert.equal(off.requests.length, 0);
    const on = fakeTransport(sent());
    assert.deepEqual(await new HelperIMessageGroupEffectSender(on.transport, allOn()).sendEffect(effect), {
        guid: SENT
    });
    assert.deepEqual(on.requests[0], { action: "send-narrow-group-effect", data: effect });
    await assert.rejects(
        new HelperIMessageGroupEffectSender(fakeTransport(refused).transport, allOn()).sendEffect(effect),
        IMessageEffectRejectedError
    );
    await assert.rejects(
        new HelperIMessageGroupEffectSender(fakeTransport(unknown).transport, allOn()).sendEffect(effect),
        IMessageEffectOutcomeUnknownError
    );

    const readOff = fakeTransport({ identifier: GROUP, extra: { chatGuid: GROUP } });
    await assert.rejects(
        new HelperIMessageGroupReadStateSender(readOff.transport, DISABLED_IMESSAGE_RESTORED_FEATURES).setReadState(
            GROUP,
            true
        ),
        IMessageReadStateUnavailableError
    );
    const readOn = fakeTransport({ identifier: GROUP, extra: { chatGuid: GROUP } });
    const read = new HelperIMessageGroupReadStateSender(readOn.transport, allOn());
    await read.setReadState(GROUP, true);
    await read.setReadState(GROUP, false);
    assert.deepEqual(
        readOn.requests.map(request => request.action),
        ["mark-narrow-group-read", "mark-narrow-group-unread"]
    );
    await assert.rejects(
        new HelperIMessageGroupReadStateSender(fakeTransport(refused).transport, allOn()).setReadState(GROUP, true),
        IMessageReadStateRejectedError
    );
    await assert.rejects(
        new HelperIMessageGroupReadStateSender(fakeTransport(unknown).transport, allOn()).setReadState(GROUP, true),
        IMessageReadStateOutcomeUnknownError
    );
    await assert.rejects(
        new HelperIMessageGroupReadStateSender(fakeTransport(sent()).transport, allOn()).setReadState(GROUP, true),
        IMessageReadStateOutcomeUnknownError,
        "read state must echo the chat as identifier"
    );
});

test("subject sender: one-to-one or group, exact keys, bounded subject", async () => {
    const input = { chatGuid: DIRECT, subject: "Plans", message: "Dinner at 7?" };
    const off = fakeTransport(sent(DIRECT));
    await assert.rejects(
        new HelperIMessageSubjectSender(off.transport, DISABLED_IMESSAGE_RESTORED_FEATURES).sendSubjectMessage(input),
        IMessageRestoredSendUnavailableError
    );
    assert.equal(off.requests.length, 0);
    const on = fakeTransport(sent(DIRECT));
    const sender = new HelperIMessageSubjectSender(on.transport, allOn());
    assert.deepEqual(await sender.sendSubjectMessage(input), { guid: SENT });
    assert.deepEqual(on.requests[0], { action: "send-narrow-subject-message", data: input });
    const groupOn = fakeTransport(sent(GROUP));
    await new HelperIMessageSubjectSender(groupOn.transport, allOn()).sendSubjectMessage({ ...input, chatGuid: GROUP });
    for (const invalid of [
        { ...input, subject: "two\nlines" },
        { ...input, subject: "x".repeat(1025) },
        { ...input, message: " " }
    ]) {
        await assert.rejects(sender.sendSubjectMessage(invalid), IMessageRestoredSendInvalidTargetError);
    }
    await assert.rejects(
        new HelperIMessageSubjectSender(fakeTransport(refused).transport, allOn()).sendSubjectMessage(input),
        IMessageRestoredSendRejectedError
    );
    await assert.rejects(
        new HelperIMessageSubjectSender(fakeTransport(unknown).transport, allOn()).sendSubjectMessage(input),
        IMessageRestoredSendOutcomeUnknownError
    );
});

// ---------------------------------------------------------------------------------------------
// Staged files: contact, location, attachments
// ---------------------------------------------------------------------------------------------

async function stagingRoot(): Promise<string> {
    return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fp006-")));
}

async function stage(root: string, name: string, head: Buffer, size = head.length): Promise<string> {
    const directory = path.join(root, `gator-upload-${randomUUID()}`);
    await fs.mkdir(directory, { mode: 0o700 });
    const filePath = path.join(directory, name);
    await fs.writeFile(filePath, head, { mode: 0o600 });
    if (size > head.length) await fs.truncate(filePath, size);
    return filePath;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42", "latin1"), Buffer.alloc(8)]);

test("group contact and location senders prove the staged card and need their switches", async () => {
    const root = await stagingRoot();
    try {
        const vcard = await stage(
            root,
            "Ada.vcf",
            Buffer.from(buildVCard({ name: "Ada Lovelace", phones: ["+15551234567"] } as never), "utf8")
        );
        const off = fakeTransport(sent());
        await assert.rejects(
            new HelperIMessageGroupContactSender(off.transport, root, DISABLED_IMESSAGE_RESTORED_FEATURES).sendContact({
                chatGuid: GROUP,
                filePath: vcard
            }),
            IMessageContactUnavailableError
        );
        assert.equal(off.requests.length, 0);
        const on = fakeTransport(sent());
        assert.deepEqual(
            await new HelperIMessageGroupContactSender(on.transport, root, allOn()).sendContact({
                chatGuid: GROUP,
                filePath: vcard
            }),
            { guid: SENT }
        );
        assert.deepEqual(on.requests[0], {
            action: "send-narrow-group-contact",
            data: { chatGuid: GROUP, filePath: vcard }
        });
        await assert.rejects(
            new HelperIMessageGroupContactSender(fakeTransport(sent()).transport, root, allOn()).sendContact({
                chatGuid: DIRECT,
                filePath: vcard
            }),
            IMessageContactUnavailableError,
            "group-only command"
        );
        await assert.rejects(
            new HelperIMessageGroupContactSender(fakeTransport(unknown).transport, root, allOn()).sendContact({
                chatGuid: GROUP,
                filePath: vcard
            }),
            IMessageContactOutcomeUnknownError
        );
        const notACard = await stage(root, "x.vcf", Buffer.from("hello", "utf8"));
        const never = fakeTransport(sent());
        await assert.rejects(
            new HelperIMessageGroupContactSender(never.transport, root, allOn()).sendContact({
                chatGuid: GROUP,
                filePath: notACard
            }),
            IMessageContactUnavailableError
        );
        assert.equal(never.requests.length, 0);

        const location = await stage(
            root,
            VLOCATION_FILE_NAME,
            Buffer.from(buildVLocation(37.7749, -122.4194), "utf8")
        );
        const locationOn = fakeTransport(sent());
        assert.deepEqual(
            await new HelperIMessageGroupLocationSender(locationOn.transport, root, allOn()).sendLocation({
                chatGuid: GROUP,
                filePath: location
            }),
            { guid: SENT }
        );
        assert.equal(locationOn.requests[0]!.action, "send-narrow-group-location");
        await assert.rejects(
            new HelperIMessageGroupLocationSender(
                fakeTransport(sent()).transport,
                root,
                only("supports_imessage_group_contact")
            ).sendLocation({ chatGuid: GROUP, filePath: location }),
            IMessageLocationUnavailableError
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("attachment types: extension AND leading bytes must agree; executables and unknown types are refused", () => {
    for (const name of [
        "a.png",
        "b.JPG",
        "c.heic",
        "d.mov",
        "e.mp4",
        "f.m4a",
        "g.mp3",
        "h.pdf",
        "i.docx",
        "j.txt",
        "k.csv"
    ]) {
        assert.notEqual(restoredAttachmentKindForName(name), undefined, name);
    }
    for (const name of ["a.app", "b.sh", "c.dmg", "d.html", "e.exe", "f", ".hidden.png", "g.pkg", "h.command"]) {
        assert.equal(restoredAttachmentKindForName(name), undefined, name);
    }
    assert.equal(restoredAttachmentSignatureMatches(".png", PNG), true);
    assert.equal(restoredAttachmentSignatureMatches(".jpg", PNG), false);
    assert.equal(restoredAttachmentSignatureMatches(".mp4", MP4), true);
    assert.equal(restoredAttachmentSignatureMatches(".heic", MP4), false);
    assert.equal(
        restoredAttachmentSignatureMatches(
            ".heic",
            Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic", "latin1")])
        ),
        true
    );
    assert.equal(restoredAttachmentSignatureMatches(".gif", Buffer.from("GIF89a", "latin1")), true);
    assert.equal(restoredAttachmentSignatureMatches(".pdf", Buffer.from("%PDF-1.7", "latin1")), true);
    assert.equal(restoredAttachmentSignatureMatches(".docx", Buffer.from([0x50, 0x4b, 0x03, 0x04])), true);
    assert.equal(restoredAttachmentSignatureMatches(".doc", Buffer.from([0x50, 0x4b, 0x03, 0x04])), false);
    assert.equal(restoredAttachmentSignatureMatches(".wav", Buffer.from("RIFF\0\0\0\0WAVE", "latin1")), true);
});

test("attachments sender: switches, group acceptance, 10-file and 1000 MiB caps, signature proof", async () => {
    const root = await stagingRoot();
    try {
        const png = await stage(root, "photo.png", PNG);
        const video = await stage(root, "clip.mp4", MP4);
        const off = fakeTransport(sent(DIRECT));
        const offSender = new HelperIMessageAttachmentsSender(off.transport, root, DISABLED_IMESSAGE_RESTORED_FEATURES);
        assert.equal(offSender.canSend(DIRECT), false);
        await assert.rejects(
            offSender.sendAttachments({ chatGuid: DIRECT, filePaths: [png] }),
            IMessageRestoredSendUnavailableError
        );
        assert.equal(off.requests.length, 0);

        const v2Only = new HelperIMessageAttachmentsSender(
            fakeTransport(sent()).transport,
            root,
            only("supports_imessage_attachments_v2")
        );
        assert.equal(v2Only.canSend(DIRECT), true);
        assert.equal(v2Only.canSend(GROUP), false, "a group also needs supports_imessage_group_attachment_upload");

        const on = fakeTransport(sent(GROUP));
        const sender = new HelperIMessageAttachmentsSender(on.transport, root, allOn());
        assert.deepEqual(await sender.sendAttachments({ chatGuid: GROUP, filePaths: [png, video], message: "look" }), {
            guid: SENT
        });
        assert.deepEqual(on.requests[0], {
            action: "send-narrow-attachments",
            data: { chatGuid: GROUP, filePaths: [png, video], message: "look" }
        });

        const eleven = await Promise.all(Array.from({ length: 11 }, (_, index) => stage(root, `p${index}.png`, PNG)));
        await assert.rejects(
            sender.sendAttachments({ chatGuid: GROUP, filePaths: eleven }),
            IMessageRestoredSendInvalidTargetError
        );
        await assert.rejects(
            sender.sendAttachments({ chatGuid: GROUP, filePaths: [png, png] }),
            IMessageRestoredSendInvalidTargetError
        );
        const tooBig = await stage(root, "huge.mp4", MP4, IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES + 1);
        await assert.rejects(
            sender.sendAttachments({ chatGuid: GROUP, filePaths: [tooBig] }),
            IMessageRestoredSendInvalidTargetError
        );
        // Sparse files: the sizes are real, the bytes are not written.
        const atFileCap = await stage(root, "max.mp4", MP4, IMESSAGE_RESTORED_ATTACHMENT_MAX_FILE_BYTES);
        assert.equal(
            (await sender.sendAttachments({ chatGuid: GROUP, filePaths: [atFileCap] })).guid,
            SENT,
            "exactly 1000 MiB in one file is accepted"
        );
        // 500 + 500 MiB is exactly the 1000 MiB message cap; one more 1 MiB video goes over it.
        const parts = await Promise.all(
            [500, 500, 1].map((mib, index) => stage(root, `v${index}.mp4`, MP4, mib * 1024 * 1024))
        );
        await assert.rejects(
            sender.sendAttachments({ chatGuid: GROUP, filePaths: parts }),
            IMessageRestoredSendInvalidTargetError,
            "1001 MiB is over the 1000 MiB message cap"
        );
        const atTotalCap = await sender.sendAttachments({ chatGuid: GROUP, filePaths: parts.slice(0, 2) });
        assert.equal(atTotalCap.guid, SENT, "exactly 1000 MiB together is accepted");
        const disguised = await stage(root, "fake.jpg", PNG);
        await assert.rejects(
            sender.sendAttachments({ chatGuid: GROUP, filePaths: [disguised] }),
            IMessageRestoredSendInvalidTargetError
        );
        const script = await stage(root, "run.sh", Buffer.from("#!/bin/sh\n"));
        await assert.rejects(
            sender.sendAttachments({ chatGuid: GROUP, filePaths: [script] }),
            IMessageRestoredSendInvalidTargetError
        );
        const outside = path.join(root, "photo.png");
        await fs.writeFile(outside, PNG, { mode: 0o600 });
        await assert.rejects(
            sender.sendAttachments({ chatGuid: GROUP, filePaths: [outside] }),
            IMessageRestoredSendInvalidTargetError
        );
        assert.equal(on.requests.length, 3, "only the three valid sends reached the helper");

        await assert.rejects(
            new HelperIMessageAttachmentsSender(fakeTransport(refused).transport, root, allOn()).sendAttachments({
                chatGuid: GROUP,
                filePaths: [png]
            }),
            IMessageRestoredSendRejectedError
        );
        await assert.rejects(
            new HelperIMessageAttachmentsSender(fakeTransport(unknown).transport, root, allOn()).sendAttachments({
                chatGuid: GROUP,
                filePaths: [png]
            }),
            IMessageRestoredSendOutcomeUnknownError
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});
