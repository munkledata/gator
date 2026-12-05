import { test } from "node:test";
import assert from "node:assert/strict";
import {
    RCS_SERVICE,
    rcsChatGuid,
    rcsMessageGuid,
    rcsHandle,
    rcsStatusFields,
    mapRcsAttachment,
    mapRcsConversationToChat,
    mapRcsMessageToMessageV1
} from "../src/rcs/rcsMapping";
import type { CachedRcsSidecarMessage, RcsSidecarConversation } from "../src/rcs/rcsTypes";

const PROVIDER_EPOCH = `gpe1_${"A".repeat(43)}`;

const conv = (over: Partial<RcsSidecarConversation> = {}): RcsSidecarConversation => ({
    conversationID: "conv1",
    type: "RCS",
    name: "Alice",
    participants: ["+15551234567"],
    isGroup: false,
    lastMessageSnippet: "hi",
    lastMessageTimestampMs: 1000,
    unread: false,
    ...over
});

const msg = (over: Partial<CachedRcsSidecarMessage> = {}): CachedRcsSidecarMessage => ({
    messageID: "m1",
    conversationID: "conv1",
    sender: "+15551234567",
    senderIsMe: false,
    text: "hello",
    timestampMs: 2000,
    type: "RCS",
    status: "received",
    statusRaw: "INCOMING_COMPLETE",
    isOld: false,
    attachments: [],
    ...over
});

test("guid minting scopes opaque source ids to the active provider epoch", () => {
    assert.equal(rcsChatGuid("conv1", PROVIDER_EPOCH), `RCS;-;g1.${PROVIDER_EPOCH}.Y29udjE`);
    assert.equal(rcsMessageGuid("m1", PROVIDER_EPOCH), `rcs-g1.${PROVIDER_EPOCH}.bTE`);
    assert.deepEqual(rcsHandle("+15551234567"), {
        address: "+15551234567",
        country: null,
        uncanonicalizedId: null,
        service: RCS_SERVICE
    });
    assert.equal(RCS_SERVICE, "RCS");
});

test("1:1 conversation → single-style chat keyed on the other participant", () => {
    const chat = mapRcsConversationToChat(conv(), PROVIDER_EPOCH);
    assert.equal(chat.guid, rcsChatGuid("conv1", PROVIDER_EPOCH));
    assert.equal(chat.providerEpoch, PROVIDER_EPOCH);
    assert.equal(chat.chatIdentifier, "+15551234567");
    assert.equal(chat.displayName, "Alice");
    assert.equal(chat.style, 45);
    assert.equal(chat.groupId, null);
    assert.equal(chat.isArchived, false);
    assert.ok(!("participants" in chat), "participants omitted unless requested (parity with live iMessage fanout)");
});

test("group conversation → group-style chat keyed on the conversation id, with participants when requested", () => {
    const chat = mapRcsConversationToChat(
        conv({ isGroup: true, participants: ["+1555", "+1666"], name: "Squad" }),
        PROVIDER_EPOCH,
        { withParticipants: true }
    );
    assert.equal(chat.style, 43);
    assert.equal(chat.chatIdentifier, "conv1");
    assert.equal(chat.groupId, "conv1");
    assert.deepEqual(
        chat.participants?.map(p => p.address),
        ["+1555", "+1666"]
    );
    assert.equal(chat.participants?.[0]?.service, "RCS");
});

test("status → MessageV1 delivery fields (inbound + each outbound stage)", () => {
    // Inbound: delivered to us, read tracked separately, no fabricated timestamps.
    assert.deepEqual(rcsStatusFields("received", 2000, false), {
        isSent: false,
        isDelivered: true,
        isRead: false,
        dateDelivered: null,
        dateRead: null
    });
    assert.deepEqual(rcsStatusFields("sending", 2000, true), {
        isSent: false,
        isDelivered: false,
        isRead: false,
        dateDelivered: null,
        dateRead: null
    });
    assert.deepEqual(rcsStatusFields("sent", 2000, true).isSent, true);
    assert.deepEqual(rcsStatusFields("delivered", 2000, true), {
        isSent: true,
        isDelivered: true,
        isRead: false,
        dateDelivered: 2000,
        dateRead: null
    });
    assert.deepEqual(rcsStatusFields("read", 2000, true), {
        isSent: true,
        isDelivered: true,
        isRead: true,
        dateDelivered: 2000,
        dateRead: 2000
    });
    // failed: no error field on the frozen contract → falls back to not-sent.
    assert.equal(rcsStatusFields("failed", 2000, true).isSent, false);
    // Unknown outbound status → default branch: assume it left the device (sent, not delivered).
    assert.deepEqual(rcsStatusFields("queued", 2000, true), {
        isSent: true,
        isDelivered: false,
        isRead: false,
        dateDelivered: null,
        dateRead: null
    });
    // Non-positive timestamp → no fabricated delivered date even for a delivered status.
    assert.equal(rcsStatusFields("delivered", 0, true).dateDelivered, null);
    assert.equal(rcsStatusFields("read", 0, true).dateRead, null);
});

test("attachment → AttachmentV1 carries mediaID/mime/name/size (no bytes)", () => {
    const a = mapRcsAttachment(
        {
            mediaID: "media9",
            mimeType: "image/jpeg",
            fileName: "pic.jpg",
            sizeBytes: 1234,
            decryptionKey: "a2V5"
        },
        "m1",
        PROVIDER_EPOCH
    );
    assert.deepEqual(a, {
        guid: `rcs-media-g1.${PROVIDER_EPOCH}.bTE.bWVkaWE5`,
        providerEpoch: PROVIDER_EPOCH,
        uti: null,
        mimeType: "image/jpeg",
        transferName: "pic.jpg",
        totalBytes: 1234,
        isSticker: false,
        hideAttachment: false,
        height: null,
        width: null
    });
});

test("an attachment the cache names by its first media id keeps that name", () => {
    const a = mapRcsAttachment(
        { mediaID: "media-newest", publicMediaID: "media9", mimeType: "image/jpeg", fileName: "pic.jpg" },
        "m1",
        PROVIDER_EPOCH
    );
    assert.equal(a.guid, `rcs-media-g1.${PROVIDER_EPOCH}.bTE.bWVkaWE5`, "the same name as media9's");
});

test("attachment → null fallbacks when mime/name/size are empty or omitted", () => {
    const a = mapRcsAttachment(
        {
            mediaID: "media0",
            mimeType: "",
            fileName: ""
            // sizeBytes omitted (sidecar emits 0/undefined when unknown)
        },
        "m1",
        PROVIDER_EPOCH
    );
    assert.equal(a.guid, `rcs-media-g1.${PROVIDER_EPOCH}.bTE.bWVkaWEw`);
    assert.equal(a.mimeType, null);
    assert.equal(a.transferName, null);
    assert.equal(a.totalBytes, null);
    // A zero size is also non-positive → null.
    assert.equal(
        mapRcsAttachment({ mediaID: "m", mimeType: "", fileName: "", sizeBytes: 0 }, "m1", PROVIDER_EPOCH).totalBytes,
        null
    );
});

test("an inline reply carries its target as the thread originator; a plain message carries none", () => {
    const reply = mapRcsMessageToMessageV1(msg({ replyToMessageID: "m0" }), PROVIDER_EPOCH);
    assert.equal(reply.threadOriginatorGuid, rcsMessageGuid("m0", PROVIDER_EPOCH));
    assert.equal(mapRcsMessageToMessageV1(msg(), PROVIDER_EPOCH).threadOriginatorGuid, null);
});

test("inbound RCS message → MessageV1 with sender handle, null ROWID, attachments, chat", () => {
    const chat = mapRcsConversationToChat(conv(), PROVIDER_EPOCH);
    const m = mapRcsMessageToMessageV1(
        msg({ attachments: [{ mediaID: "med1", mimeType: "image/png", fileName: "x.png" }] }),
        PROVIDER_EPOCH,
        chat
    );
    assert.equal(m.guid, rcsMessageGuid("m1", PROVIDER_EPOCH));
    assert.equal(m.providerEpoch, PROVIDER_EPOCH);
    assert.equal(m.originalROWID, null);
    // RCS has no unsend, so a bridged message carries the frozen-contract field as null.
    assert.equal(m.dateRetracted, null);
    assert.equal(m.text, "hello");
    assert.equal(m.isFromMe, false);
    assert.equal(m.dateCreated, 2000);
    assert.equal(m.isDelivered, true);
    assert.equal(m.handle?.address, "+15551234567");
    assert.equal(m.handle?.service, "RCS");
    assert.equal(m.attachments?.length, 1);
    assert.equal(m.attachments?.[0]?.guid, `rcs-media-g1.${PROVIDER_EPOCH}.bTE.bWVkMQ`);
    assert.equal(m.chats?.[0]?.guid, rcsChatGuid("conv1", PROVIDER_EPOCH));
});

test("outbound (from-me) MMS message → isFromMe, null handle, MMS carried", () => {
    const m = mapRcsMessageToMessageV1(
        msg({ senderIsMe: true, sender: "me", type: "MMS", status: "delivered" }),
        PROVIDER_EPOCH
    );
    assert.equal(m.isFromMe, true);
    assert.equal(m.handle, null);
    assert.equal(m.isSent, true);
    assert.equal(m.isDelivered, true);
    assert.ok(!("chats" in m), "chats omitted when no chat supplied");
});

test("an exact cached RCS attempt maps its bounded ownership triple but never maps tmpID", () => {
    const mapped = mapRcsMessageToMessageV1(
        msg({
            senderIsMe: true,
            sender: "me",
            tmpID: "opaque-private-token",
            outboundAttempt: {
                tempGuid: "app-temp",
                attemptGuid: "11111111-1111-4111-8111-111111111111",
                clientAttemptGeneration: 7
            }
        }),
        PROVIDER_EPOCH
    );
    assert.equal(mapped.tempGuid, "app-temp");
    assert.equal(mapped.attemptGuid, "11111111-1111-4111-8111-111111111111");
    assert.equal(mapped.clientAttemptGeneration, 7);
    assert.equal(Object.hasOwn(mapped, "tmpID"), false);
});

test("degenerate message → null text and null dates for empty text / zero timestamp", () => {
    const m = mapRcsMessageToMessageV1(
        msg({ text: "", timestampMs: 0, senderIsMe: true, status: "delivered" }),
        PROVIDER_EPOCH
    );
    assert.equal(m.text, null);
    assert.equal(m.dateCreated, null);
    // A delivered status with a zero timestamp must not fabricate a delivered date.
    assert.equal(m.dateDelivered, null);
});
