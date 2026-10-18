import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReadOperations, type ReadOperationDeps } from "../src/api/operations/readOperations";
import { rcsAttachmentGuid, rcsChatGuid, rcsMessageGuid } from "../src/rcs/rcsProviderIdentity";

// Phones receive the output schema's parsed value, not the handler's object (execute.ts sends
// `checked.data`). So each schema's key order, strict mode and transforms decide the exact JSON a
// phone gets. This test pins that JSON for the read routes whose responses carry handles,
// attachments, messages or chats: each fixture below is written in the schemas' key order, and the
// parsed output must be exactly the same JSON text, both as written and with every object's keys
// reversed (so the schema, not the input, decides the order).
//
// FULL_MESSAGE and FULL_CHAT carry every optional field the schemas allow. No single producer emits
// all of them at once; the point is to cover every key, not to model one real message.

const EPOCH = "gpe1_oq4Zrrbl60VkrmcObJKGOtMbuSqgKNbjr7K1M-sdcs4";
const RCS_CHAT_GUID = rcsChatGuid("conversation-1", EPOCH);
const RCS_MESSAGE_GUID = rcsMessageGuid("message-1", EPOCH);
const RCS_ATTACHMENT_GUID = rcsAttachmentGuid("message-1", "media-1", EPOCH);

const IMESSAGE_HANDLE = {
    address: "+15551234567",
    country: "us",
    uncanonicalizedId: "(555) 123-4567",
    service: "iMessage"
};
const RCS_HANDLE = { address: "+15557654321", country: null, uncanonicalizedId: null, service: "RCS" };
const BARE_HANDLE = { address: "friend@example.com", country: null, uncanonicalizedId: null, service: null };

const FULL_ATTACHMENT = {
    guid: RCS_ATTACHMENT_GUID,
    providerEpoch: EPOCH,
    uti: "public.png",
    mimeType: "image/png",
    transferName: "genmoji.png",
    totalBytes: 4096,
    isSticker: true,
    hideAttachment: false,
    height: 160,
    width: 160,
    emojiImageContentIdentifier: "genmoji-content-id",
    emojiImageShortDescription: "a smiling alligator"
};
const BARE_ATTACHMENT = {
    guid: "attachment-bare",
    uti: null,
    mimeType: null,
    transferName: null,
    totalBytes: null,
    isSticker: false,
    hideAttachment: true,
    height: null,
    width: null
};

/** The 27 keys every message carries, in schema order, for an ordinary inbound text. */
const BARE_MESSAGE = {
    guid: "message-bare",
    originalROWID: 7,
    text: "hi",
    subject: null,
    dateCreated: 1_800_000_000_000,
    dateRead: null,
    dateDelivered: null,
    dateEdited: null,
    dateRetracted: null,
    isFromMe: false,
    isDelivered: false,
    isRead: false,
    isSent: false,
    wasDeliveredQuietly: false,
    didNotifyRecipient: false,
    isAudioMessage: false,
    itemType: null,
    groupTitle: null,
    groupActionType: null,
    associatedMessageGuid: null,
    associatedMessageType: null,
    associatedMessageEmoji: null,
    balloonBundleId: null,
    expressiveSendStyleId: null,
    threadOriginatorGuid: null,
    threadOriginatorPart: null,
    partCount: null
};

/** An outbound RCS attempt that also carries every optional iMessage field. */
const FULL_MESSAGE = {
    guid: RCS_MESSAGE_GUID,
    providerEpoch: EPOCH,
    tempGuid: "temp-guid-1",
    attemptGuid: "00000000-0000-4000-8000-000000000001",
    clientAttemptGeneration: 2,
    originalROWID: 41,
    text: "Look at this link",
    attributedBody: [
        {
            string: "Look at this link",
            runs: [
                { range: [0, 5], attributes: {} },
                { range: [5, 7], attributes: { __kIMTextBoldAttributeName: 1, __kIMTextItalicAttributeName: 1 } },
                {
                    range: [12, 5],
                    attributes: { __kIMTextUnderlineAttributeName: 1, __kIMTextStrikethroughAttributeName: 1 }
                }
            ]
        }
    ],
    subject: "Weekend",
    dateCreated: 1_800_000_000_000,
    dateRead: 1_800_000_060_000,
    dateDelivered: 1_800_000_001_000,
    dateEdited: 1_800_000_030_000,
    dateRetracted: null,
    isFromMe: true,
    isDelivered: true,
    isRead: true,
    isSent: true,
    wasDeliveredQuietly: false,
    didNotifyRecipient: true,
    isAudioMessage: false,
    itemType: 0,
    groupTitle: null,
    groupActionType: 0,
    associatedMessageGuid: null,
    associatedMessageType: null,
    associatedMessageEmoji: null,
    balloonBundleId: "com.apple.messages.URLBalloonProvider",
    expressiveSendStyleId: "com.apple.MobileSMS.expressivesend.impact",
    threadOriginatorGuid: "thread-origin-guid",
    threadOriginatorPart: 0,
    partCount: 2,
    messagePartTopology: {
        complete: true,
        originalPartIndexes: [0, 1],
        currentParts: [
            { index: 0, kind: "text" },
            { index: 1, kind: "attachment", attachmentGuids: [RCS_ATTACHMENT_GUID] }
        ],
        attachmentOwnership: [{ attachmentGuid: RCS_ATTACHMENT_GUID, partIndex: 1 }]
    },
    messageSummaryInfo: {
        editedParts: {
            0: [
                { date: 1_800_000_000_000, text: "Look at this" },
                { date: 1_800_000_030_000, text: "Look at this link" }
            ]
        },
        retractedParts: []
    },
    isScheduled: true,
    payloadData: {
        urlData: [
            {
                url: "https://example.com/article",
                originalUrl: "https://example.com/a",
                title: "An article",
                summary: "What it says",
                siteName: "Example",
                itemType: "article",
                imageUrl: "https://cdn.example.com/a.png",
                iconUrl: "https://example.com/favicon.ico",
                videoUrl: "https://cdn.example.com/a.mp4"
            }
        ]
    },
    attachments: [FULL_ATTACHMENT],
    handle: IMESSAGE_HANDLE
};

/** An emoji tapback on BARE_MESSAGE; its emoji is the fixtures' one non-ASCII value. */
const TAPBACK_MESSAGE = {
    ...BARE_MESSAGE,
    guid: "message-tapback",
    text: null,
    associatedMessageGuid: "p:0/message-bare",
    associatedMessageType: "emoji",
    associatedMessageEmoji: "🐊"
};

/** A message whose second part was unsent: complete topology, so the kept part keeps its text. */
const RETRACTED_MESSAGE = {
    guid: "message-retracted",
    originalROWID: 42,
    text: "kept part",
    subject: null,
    dateCreated: 1_800_000_100_000,
    dateRead: null,
    dateDelivered: 1_800_000_100_500,
    dateEdited: 1_800_000_150_000,
    dateRetracted: 1_800_000_200_000,
    isFromMe: false,
    isDelivered: true,
    isRead: false,
    isSent: false,
    wasDeliveredQuietly: true,
    didNotifyRecipient: false,
    isAudioMessage: false,
    itemType: 0,
    groupTitle: null,
    groupActionType: 0,
    associatedMessageGuid: null,
    associatedMessageType: null,
    associatedMessageEmoji: null,
    balloonBundleId: null,
    expressiveSendStyleId: null,
    threadOriginatorGuid: null,
    threadOriginatorPart: null,
    partCount: 2,
    messagePartTopology: {
        complete: true,
        originalPartIndexes: [0, 1],
        currentParts: [{ index: 0, kind: "text" }],
        attachmentOwnership: []
    },
    messageSummaryInfo: {
        editedParts: { 0: [{ date: 1_800_000_150_000, text: "kept part" }] },
        retractedParts: [1]
    },
    attachments: [],
    handle: null
};

/** An unsent message whose parts could not be told apart, so its text and attachments are cleared. */
const UNSENT_MESSAGE = {
    ...BARE_MESSAGE,
    guid: "message-unsent",
    text: null,
    dateRetracted: 1_800_000_300_000,
    messagePartTopology: { complete: false, originalPartIndexes: [], currentParts: [], attachmentOwnership: [] },
    messageSummaryInfo: { editedParts: { 0: [{ date: null, text: null }] }, retractedParts: [0] },
    attachments: []
};

/** The shape the RCS mapper sends for an inbound message (no chat.db ROWID). */
const RCS_INBOUND_MESSAGE = {
    guid: rcsMessageGuid("message-2", EPOCH),
    providerEpoch: EPOCH,
    originalROWID: null,
    text: "from Android",
    subject: null,
    dateCreated: 1_800_000_400_000,
    dateRead: null,
    dateDelivered: 1_800_000_400_000,
    dateEdited: null,
    dateRetracted: null,
    isFromMe: false,
    isDelivered: true,
    isRead: false,
    isSent: true,
    wasDeliveredQuietly: false,
    didNotifyRecipient: false,
    isAudioMessage: false,
    itemType: 0,
    groupTitle: null,
    groupActionType: null,
    associatedMessageGuid: null,
    associatedMessageType: null,
    associatedMessageEmoji: null,
    balloonBundleId: null,
    expressiveSendStyleId: null,
    threadOriginatorGuid: null,
    threadOriginatorPart: null,
    partCount: null,
    attachments: [{ ...FULL_ATTACHMENT, guid: rcsAttachmentGuid("message-2", "media-2", EPOCH) }],
    handle: RCS_HANDLE
};

/** An RCS group chat with every optional chat field. */
const FULL_CHAT = {
    guid: RCS_CHAT_GUID,
    providerEpoch: EPOCH,
    chatIdentifier: "conversation-1",
    displayName: "Weekend plans",
    style: 43,
    isArchived: false,
    groupId: "group-1",
    participants: [RCS_HANDLE, BARE_HANDLE],
    lastMessage: FULL_MESSAGE,
    backgroundChannelGuid: "background-guid",
    lastReadMessageTimestamp: 1_800_000_060_000
};
const GROUP_CHAT = {
    guid: "iMessage;+;chat99",
    chatIdentifier: "chat99",
    displayName: "Group",
    style: 43,
    isArchived: true,
    groupId: "group-99",
    participants: [IMESSAGE_HANDLE, BARE_HANDLE],
    lastMessage: RETRACTED_MESSAGE,
    backgroundChannelGuid: null,
    lastReadMessageTimestamp: null
};
/** The six keys every chat carries: a one-to-one chat with no `with` hydration. */
const BARE_CHAT = {
    guid: "iMessage;-;+15551234567",
    chatIdentifier: "+15551234567",
    displayName: null,
    style: 45,
    isArchived: false,
    groupId: null
};

// Every read route whose output schema checks handles, attachments, messages or chats.
const PAGES: [route: string, page: unknown][] = [
    ["get-chats", { chats: [FULL_CHAT, GROUP_CHAT, BARE_CHAT, { ...BARE_CHAT, participants: [], lastMessage: null }] }],
    ["get-chats", { chats: [] }],
    ["get-chat", { chat: FULL_CHAT }],
    ["get-chat", { chat: BARE_CHAT }],
    [
        "get-chat-messages",
        {
            messages: [
                FULL_MESSAGE,
                RETRACTED_MESSAGE,
                UNSENT_MESSAGE,
                TAPBACK_MESSAGE,
                RCS_INBOUND_MESSAGE,
                BARE_MESSAGE
            ]
        }
    ],
    ["get-chat-messages", { messages: [] }],
    [
        "query-messages",
        { messages: [{ ...FULL_MESSAGE, chats: [GROUP_CHAT] }, { ...RETRACTED_MESSAGE, chats: [] }, BARE_MESSAGE] }
    ],
    ["search-messages", { messages: [{ ...UNSENT_MESSAGE, chats: [BARE_CHAT] }, RCS_INBOUND_MESSAGE] }],
    [
        "search-messages-bounded",
        {
            messages: [
                { ...FULL_MESSAGE, chats: [BARE_CHAT], chatGuid: BARE_CHAT.guid },
                { ...BARE_MESSAGE, handle: null, chats: [GROUP_CHAT], chatGuid: GROUP_CHAT.guid }
            ]
        }
    ],
    ["get-message-state-message", { message: { ...FULL_MESSAGE, chats: [FULL_CHAT, BARE_CHAT] } }],
    ["get-message-state-message", { message: BARE_MESSAGE }],
    ["get-handles", { handles: [IMESSAGE_HANDLE, RCS_HANDLE, BARE_HANDLE] }],
    ["get-message-attachments", { attachments: [FULL_ATTACHMENT, BARE_ATTACHMENT] }]
];

/** A deep copy with every object's keys in reverse order; arrays keep their order. */
function reversedKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(reversedKeys);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
        Object.entries(value)
            .reverse()
            .map(([key, item]) => [key, reversedKeys(item)])
    );
}

test("phone read routes send exactly the fixture JSON, in schema key order", () => {
    // Only the output schemas are used here; no handler runs, so no reader is needed.
    const operations = buildReadOperations({} as ReadOperationDeps);
    const outputSchema = (name: string) => {
        const operation = operations.find(candidate => candidate.name === name);
        assert.ok(operation, `${name} is a read operation`);
        return operation.outputSchema;
    };

    for (const [name, page] of PAGES) {
        const expected = JSON.stringify(page);
        assert.equal(JSON.stringify(outputSchema(name).parse(page)), expected, `${name} as written`);
        assert.equal(
            JSON.stringify(outputSchema(name).parse(reversedKeys(page))),
            expected,
            `${name} with every key order reversed`
        );
    }
    assert.deepEqual(
        [...new Set(PAGES.map(([name]) => name))],
        [
            "get-chats",
            "get-chat",
            "get-chat-messages",
            "query-messages",
            "search-messages",
            "search-messages-bounded",
            "get-message-state-message",
            "get-handles",
            "get-message-attachments"
        ]
    );
});
