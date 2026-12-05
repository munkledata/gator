/**
 * Pure GUID + DTO mapping between the sidecar's normalized JSON (Google Messages
 * RCS/SMS/MMS) and the frozen v1 wire DTOs (`MessageV1`/`ChatV1`/`HandleV1`/
 * `AttachmentV1`). No I/O, no `react`/DB — unit-tested in isolation.
 *
 * Minting rules: chat, message, and attachment guids carry the current provider epoch plus
 * canonical base64url source ids. `HandleV1.service = "RCS"`. Dates are already Unix ms (the
 * sidecar emits ms — NO Cocoa-epoch conversion, unlike the chat.db serializers). Sidecar status
 * strings map onto the boolean/date `MessageV1` fields the app reads.
 */
import type { AttachmentV1, ChatV1, HandleV1, MessageV1 } from "@bluebubbles/protocol";
import { CHAT_STYLE } from "../data/imessage/appleConstants";
import type { CachedRcsSidecarMessage, RcsSidecarAttachment, RcsSidecarConversation } from "./rcsTypes";
import { parseRcsChatGuid, rcsAttachmentGuid, rcsChatGuid, rcsMessageGuid } from "./rcsProviderIdentity";

export { isRcsChatGuid, parseRcsChatGuid, rcsChatGuid, rcsMessageGuid } from "./rcsProviderIdentity";

/** The service label RCS chats/handles carry on the wire (the app switches on it). */
export const RCS_SERVICE = "RCS";

/** Recover only a current, epoch-qualified sidecar conversation id. */
export function rcsConversationIdFromGuid(guid: string, providerEpoch: string): string | undefined {
    const identity = parseRcsChatGuid(guid);
    return identity?.providerEpoch === providerEpoch ? identity.sourceId : undefined;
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
    providerEpoch: string,
    opts?: { withParticipants?: boolean }
): ChatV1 {
    const isGroup = conv.isGroup;
    const out: ChatV1 = {
        guid: rcsChatGuid(conv.conversationID, providerEpoch),
        providerEpoch,
        chatIdentifier: isGroup ? conv.conversationID : (conv.participants[0] ?? conv.conversationID),
        displayName: conv.name ? conv.name : null,
        // RCS chats reuse the iMessage chat-style convention: 43 = group, 45 = single/DM.
        style: isGroup ? CHAT_STYLE.GROUP : CHAT_STYLE.DIRECT,
        isArchived: false,
        groupId: isGroup ? conv.conversationID : null
    };
    if (opts?.withParticipants) out.participants = conv.participants.map(rcsHandle);
    return out;
}

/** Map one normalized attachment → `AttachmentV1` (metadata only; bytes are served in Prompt 6). */
export function mapRcsAttachment(att: RcsSidecarAttachment, messageId: string, providerEpoch: string): AttachmentV1 {
    return {
        // Named by the media id the part was first seen with, so a picture Google gives a new media
        // id keeps its name in the app.
        guid: rcsAttachmentGuid(messageId, att.publicMediaID ?? att.mediaID, providerEpoch),
        providerEpoch,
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
export function mapRcsMessageToMessageV1(
    msg: CachedRcsSidecarMessage,
    providerEpoch: string,
    chat?: ChatV1
): MessageV1 {
    const sf = rcsStatusFields(msg.status, msg.timestampMs, msg.senderIsMe);
    const outboundAttempt = msg.senderIsMe ? msg.outboundAttempt : undefined;
    const out: MessageV1 = {
        guid: rcsMessageGuid(msg.messageID, providerEpoch),
        providerEpoch,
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
        threadOriginatorGuid: msg.replyToMessageID ? rcsMessageGuid(msg.replyToMessageID, providerEpoch) : null,
        threadOriginatorPart: null,
        partCount: null,
        attachments: msg.attachments.map(att => mapRcsAttachment(att, msg.messageID, providerEpoch)),
        handle: msg.senderIsMe ? null : rcsHandle(msg.sender)
    };
    if (chat) out.chats = [chat];
    return out;
}
