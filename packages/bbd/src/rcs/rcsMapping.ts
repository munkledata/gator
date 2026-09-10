/**
 * Pure GUID + DTO mapping between the sidecar's normalized JSON (Google Messages
 * RCS/SMS/MMS) and the frozen v1 wire DTOs (`MessageV1`/`ChatV1`/`HandleV1`/
 * `AttachmentV1`). No I/O, no `react`/DB — unit-tested in isolation.
 *
 * Minting rules (mirrors the plan): chat guid `RCS;-;<conversationID>`, message guid
 * `rcs-<messageID>`, `HandleV1.service = "RCS"`. Dates are already Unix ms (the sidecar
 * emits ms — NO Cocoa-epoch conversion, unlike the chat.db serializers). Sidecar status
 * strings map onto the boolean/date `MessageV1` fields the app reads.
 */
import type { AttachmentV1, ChatV1, HandleV1, MessageV1 } from "@bluebubbles/protocol";
import type {
    CachedRcsSidecarMessage,
    RcsSidecarAttachment,
    RcsSidecarConversation
} from "./rcsTypes";

/** The service label RCS chats/handles carry on the wire (the app switches on it). */
export const RCS_SERVICE = "RCS";

/** The minted-guid prefix every RCS chat carries (`RCS;-;<conversationID>`). */
export const RCS_CHAT_GUID_PREFIX = "RCS;-;";

/** True when a chat guid targets the RCS bridge; ASCII casing cannot change the selected transport. */
export function isRcsChatGuid(guid: string): boolean {
    if (guid.length < RCS_CHAT_GUID_PREFIX.length) return false;
    for (let index = 0; index < RCS_CHAT_GUID_PREFIX.length; index += 1) {
        const actual = guid.charCodeAt(index);
        const expected = RCS_CHAT_GUID_PREFIX.charCodeAt(index);
        if (actual === expected) continue;
        // Only fold ASCII A-Z. Unicode lookalikes must never become transport selectors.
        if (expected >= 0x41 && expected <= 0x5a && actual === expected + 0x20) continue;
        return false;
    }
    return true;
}

/** Recover the sidecar conversationID from a minted `RCS;-;<conversationID>` chat guid. */
export function rcsConversationIdFromGuid(guid: string): string {
    return guid.slice(RCS_CHAT_GUID_PREFIX.length);
}

/** iMessage chat-style convention reused for RCS: 43 = group, 45 = single/DM. */
const CHAT_STYLE_GROUP = 43;
const CHAT_STYLE_SINGLE = 45;

/** `RCS;-;<conversationID>` — the minted chat guid (BlueBubbles `service;-;identifier` form). */
export function rcsChatGuid(conversationID: string): string {
    return `${RCS_CHAT_GUID_PREFIX}${conversationID}`;
}

/** `rcs-<messageID>` — the minted message guid. */
export function rcsMessageGuid(messageID: string): string {
    return `rcs-${messageID}`;
}

/** A `HandleV1` for an RCS address (a formatted number or resolved display name). */
export function rcsHandle(address: string): HandleV1 {
    return { address, country: null, uncanonicalizedId: null, service: RCS_SERVICE };
}

/**
 * Map a normalized conversation → `ChatV1`. `chatIdentifier` is the group id (the
 * conversationID) for groups, else the first other participant (a formatted number or,
 * when libgm resolved it, a display name — the best the sidecar exposes). Participants are
 * hydrated only when `withParticipants` is set (the live message fanout omits them, exactly
 * like the iMessage path; the conversation-upsert / read path sets it).
 */
export function mapRcsConversationToChat(
    conv: RcsSidecarConversation,
    opts?: { withParticipants?: boolean }
): ChatV1 {
    const isGroup = conv.isGroup;
    const out: ChatV1 = {
        guid: rcsChatGuid(conv.conversationID),
        chatIdentifier: isGroup ? conv.conversationID : conv.participants[0] ?? conv.conversationID,
        displayName: conv.name ? conv.name : null,
        style: isGroup ? CHAT_STYLE_GROUP : CHAT_STYLE_SINGLE,
        isArchived: false,
        groupId: isGroup ? conv.conversationID : null
    };
    if (opts?.withParticipants) out.participants = conv.participants.map(rcsHandle);
    return out;
}

/** Map one normalized attachment → `AttachmentV1` (metadata only; bytes are served in Prompt 6). */
export function mapRcsAttachment(att: RcsSidecarAttachment): AttachmentV1 {
    return {
        guid: att.mediaID,
        uti: null,
        mimeType: att.mimeType ? att.mimeType : null,
        transferName: att.fileName ? att.fileName : null,
        totalBytes: typeof att.sizeBytes === "number" && att.sizeBytes > 0 ? att.sizeBytes : null,
        isSticker: false,
        hideAttachment: false,
        // The RCS sidecar doesn't expose pixel dimensions; clients fall back to intrinsic sizing.
        height: null,
        width: null
    };
}

/** The `MessageV1` delivery-state fields derived from a sidecar status string. */
export interface RcsStatusFields {
    isSent: boolean;
    isDelivered: boolean;
    isRead: boolean;
    dateDelivered: number | null;
    dateRead: number | null;
}

/**
 * Collapse a sidecar status → the `MessageV1` boolean/date fields. Inbound (`senderIsMe`
 * false) is always "delivered to us" (it arrived), read state tracked separately. Outbound
 * advances sending → sent → delivered → read. The sidecar exposes no separate
 * delivered/read timestamps, so the message's own `timestampMs` is used as the best
 * available. NOTE: `MessageV1` has NO `error` field (the frozen contract carries send
 * failures via the separate `message-send-error` envelope), so a `failed` status maps to
 * `isSent:false`; the raw status is preserved in the cache (`statusRaw`) for diagnostics.
 */
export function rcsStatusFields(status: string, timestampMs: number, senderIsMe: boolean): RcsStatusFields {
    const ts = timestampMs > 0 ? timestampMs : null;
    if (!senderIsMe) {
        return { isSent: false, isDelivered: true, isRead: false, dateDelivered: null, dateRead: null };
    }
    switch (status) {
        case "sent":
            return { isSent: true, isDelivered: false, isRead: false, dateDelivered: null, dateRead: null };
        case "delivered":
            return { isSent: true, isDelivered: true, isRead: false, dateDelivered: ts, dateRead: null };
        case "read":
            return { isSent: true, isDelivered: true, isRead: true, dateDelivered: ts, dateRead: ts };
        case "sending":
        case "failed":
            return { isSent: false, isDelivered: false, isRead: false, dateDelivered: null, dateRead: null };
        default:
            // Unknown outbound status: assume it left the device.
            return { isSent: true, isDelivered: false, isRead: false, dateDelivered: null, dateRead: null };
    }
}

/**
 * Map a normalized message → `MessageV1`. `originalROWID` is null (RCS has no chat.db
 * ROWID; the app routes incoming messages on `chats[0].guid`, not the ROWID). Attachments
 * are always carried (possibly `[]`) so the app can render media. `chats` is attached only
 * when the caller supplies the resolved chat DTO; `handle` is the sender (null for from-me).
 */
export function mapRcsMessageToMessageV1(msg: CachedRcsSidecarMessage, chat?: ChatV1): MessageV1 {
    const sf = rcsStatusFields(msg.status, msg.timestampMs, msg.senderIsMe);
    const outboundAttempt = msg.senderIsMe ? msg.outboundAttempt : undefined;
    const out: MessageV1 = {
        guid: rcsMessageGuid(msg.messageID),
        ...(outboundAttempt
            ? {
                  isFromMe: true as const,
                  tempGuid: outboundAttempt.tempGuid,
                  attemptGuid: outboundAttempt.attemptGuid,
                  clientAttemptGeneration: outboundAttempt.clientAttemptGeneration
              }
            : { isFromMe: msg.senderIsMe }),
        originalROWID: null,
        text: msg.text ? msg.text : null,
        subject: null,
        dateCreated: msg.timestampMs > 0 ? msg.timestampMs : null,
        dateRead: sf.dateRead,
        dateDelivered: sf.dateDelivered,
        dateEdited: null,
        // RCS/SMS/MMS has no unsend, so retraction never applies (matches the frozen contract's
        // number | null shape without leaking an iMessage-only concept onto a bridged message).
        dateRetracted: null,
        isDelivered: sf.isDelivered,
        isRead: sf.isRead,
        isSent: sf.isSent,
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
        attachments: msg.attachments.map(mapRcsAttachment),
        handle: msg.senderIsMe ? null : rcsHandle(msg.sender)
    };
    if (chat) out.chats = [chat];
    return out;
}
