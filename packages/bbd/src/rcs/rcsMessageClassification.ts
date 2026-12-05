import { types as utilTypes } from "node:util";
import { isBoundedRcsPhoneId } from "@bluebubbles/admin-contract";
import type { RcsSidecarAttachment, RcsSidecarMessage, RcsSidecarReaction } from "./rcsTypes";
import { isRcsProviderEpoch, isRcsSourceId } from "./rcsProviderIdentity";

const RCS_MESSAGE_TYPES: ReadonlySet<string> = new Set(["SMS", "MMS", "RCS"]);
/** The collapsed statuses an RCS message may carry. RcsCacheStore uses the same set when it reads a stored status. */
export const RCS_MESSAGE_STATUSES: ReadonlySet<string> = new Set([
    "sending",
    "sent",
    "delivered",
    "read",
    "failed",
    "received"
]);

interface OwnDataValue {
    present: boolean;
    value?: unknown;
}

export type ClassifiedRcsSidecarMessageCore = Omit<RcsSidecarMessage, "reactions">;

export interface ClassifiedRcsSidecarReactionSnapshot {
    present: boolean;
    reactions: RcsSidecarReaction[];
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
        return undefined;
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    return value as Record<string, unknown>;
}

function ownDataValue(record: Record<string, unknown>, key: string): OwnDataValue | null {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { present: false };
    if (!Object.hasOwn(descriptor, "value")) return null;
    return { present: true, value: descriptor.value };
}

function classifyAttachment(value: unknown): RcsSidecarAttachment | undefined {
    const record = plainRecord(value);
    if (!record) return undefined;

    const mediaID = ownDataValue(record, "mediaID");
    const mimeType = ownDataValue(record, "mimeType");
    const fileName = ownDataValue(record, "fileName");
    const sizeBytes = ownDataValue(record, "sizeBytes");
    const decryptionKey = ownDataValue(record, "decryptionKey");
    const partID = ownDataValue(record, "partID");
    if (!mediaID?.present || !isRcsSourceId(mediaID.value)) return undefined;
    if (!mimeType?.present || typeof mimeType.value !== "string") return undefined;
    if (!fileName?.present || typeof fileName.value !== "string") return undefined;
    if (
        !sizeBytes ||
        (sizeBytes.present &&
            (typeof sizeBytes.value !== "number" || !Number.isSafeInteger(sizeBytes.value) || sizeBytes.value < 0))
    ) {
        return undefined;
    }
    if (!decryptionKey || (decryptionKey.present && typeof decryptionKey.value !== "string")) {
        return undefined;
    }

    return {
        mediaID: mediaID.value,
        // A part id that is not a valid source id is left out: the picture is still stored, as
        // it was before part ids existed.
        ...(partID?.present && isRcsSourceId(partID.value) ? { partID: partID.value } : {}),
        mimeType: mimeType.value,
        fileName: fileName.value,
        ...(sizeBytes.present ? { sizeBytes: sizeBytes.value as number } : {}),
        ...(decryptionKey.present ? { decryptionKey: decryptionKey.value as string } : {})
    };
}

/**
 * Google's outgoing statuses are codes 1 to 99. The library the helper ships names the ones it knows
 * (1 to 22) `OUTGOING_…`; a newer code it does not know arrives as its number. Upstream treats every
 * code in that range as ours, whatever else the frame says, and so does this.
 */
export function isOutgoingStatusRaw(statusRaw: string): boolean {
    return statusRaw.startsWith("OUTGOING_") || /^[1-9][0-9]?$/.test(statusRaw);
}

/** Validate and detach the message fields admitted by the RCS persistence boundary. */
export function classifyRcsSidecarMessageCore(value: unknown): ClassifiedRcsSidecarMessageCore | undefined {
    try {
        const record = plainRecord(value);
        if (!record) return undefined;

        const messageID = ownDataValue(record, "messageID");
        const conversationID = ownDataValue(record, "conversationID");
        const providerEpoch = ownDataValue(record, "providerEpoch");
        const sender = ownDataValue(record, "sender");
        const senderIsMe = ownDataValue(record, "senderIsMe");
        const text = ownDataValue(record, "text");
        const timestampMs = ownDataValue(record, "timestampMs");
        const type = ownDataValue(record, "type");
        const status = ownDataValue(record, "status");
        const statusRaw = ownDataValue(record, "statusRaw");
        const tmpID = ownDataValue(record, "tmpID");
        const phoneID = ownDataValue(record, "phoneID");
        const replyToMessageID = ownDataValue(record, "replyToMessageID");
        const isOld = ownDataValue(record, "isOld");
        const attachments = ownDataValue(record, "attachments");

        if (!messageID?.present || !isRcsSourceId(messageID.value)) {
            return undefined;
        }
        if (!conversationID?.present || !isRcsSourceId(conversationID.value)) {
            return undefined;
        }
        if (!providerEpoch || (providerEpoch.present && !isRcsProviderEpoch(providerEpoch.value))) {
            return undefined;
        }
        if (!sender?.present || typeof sender.value !== "string") return undefined;
        if (!senderIsMe?.present || typeof senderIsMe.value !== "boolean") return undefined;
        if (!text?.present || typeof text.value !== "string") return undefined;
        if (
            !timestampMs?.present ||
            typeof timestampMs.value !== "number" ||
            !Number.isSafeInteger(timestampMs.value) ||
            timestampMs.value < 0
        ) {
            return undefined;
        }
        if (!type?.present || typeof type.value !== "string" || !RCS_MESSAGE_TYPES.has(type.value)) {
            return undefined;
        }
        if (!status?.present || typeof status.value !== "string" || !RCS_MESSAGE_STATUSES.has(status.value)) {
            return undefined;
        }
        if (!statusRaw?.present || typeof statusRaw.value !== "string") return undefined;
        if (!tmpID || (tmpID.present && typeof tmpID.value !== "string")) return undefined;
        if (!phoneID || (phoneID.present && (!isBoundedRcsPhoneId(phoneID.value) || phoneID.value.length === 0))) {
            return undefined;
        }
        if (!isOld?.present || typeof isOld.value !== "boolean") return undefined;
        if (!attachments?.present || !Array.isArray(attachments.value) || utilTypes.isProxy(attachments.value)) {
            return undefined;
        }

        const copiedAttachments: RcsSidecarAttachment[] = [];
        for (let index = 0; index < attachments.value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(attachments.value, String(index));
            if (!item || !Object.hasOwn(item, "value")) return undefined;
            const attachment = classifyAttachment(item.value);
            if (!attachment) return undefined;
            copiedAttachments.push(attachment);
        }

        return {
            messageID: messageID.value,
            conversationID: conversationID.value,
            ...(providerEpoch.present ? { providerEpoch: providerEpoch.value as string } : {}),
            sender: sender.value,
            // Google can leave SenderParticipant.IsMe unset on our own frames, and the helper then
            // reports them as not ours. Upstream decides the direction by status instead, so an
            // outgoing status makes a frame ours. Promote only: any other status keeps the frame's
            // own flag.
            senderIsMe: senderIsMe.value || isOutgoingStatusRaw(statusRaw.value),
            text: text.value,
            timestampMs: timestampMs.value,
            type: type.value,
            status: status.value,
            statusRaw: statusRaw.value,
            ...(tmpID.present ? { tmpID: tmpID.value as string } : {}),
            ...(phoneID.present ? { phoneID: phoneID.value as string } : {}),
            // A reply target that is not a usable id is dropped; the message itself still shows.
            ...(replyToMessageID?.present && isRcsSourceId(replyToMessageID.value)
                ? { replyToMessageID: replyToMessageID.value }
                : {}),
            isOld: isOld.value,
            attachments: copiedAttachments
        };
    } catch {
        return undefined;
    }
}

/**
 * Validate and detach the optional full reaction snapshot carried beside a message.
 * RcsCacheStore.replaceReactions saves what this accepts, checking only the message id again.
 */
export function classifyRcsSidecarReactionSnapshot(value: unknown): ClassifiedRcsSidecarReactionSnapshot | undefined {
    try {
        const record = plainRecord(value);
        if (!record) return undefined;
        const field = ownDataValue(record, "reactions");
        if (!field) return undefined;
        if (!field.present) return { present: false, reactions: [] };
        if (!Array.isArray(field.value) || utilTypes.isProxy(field.value)) return undefined;

        const reactions: RcsSidecarReaction[] = [];
        for (let index = 0; index < field.value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(field.value, String(index));
            if (!item || !Object.hasOwn(item, "value")) return undefined;
            const reaction = plainRecord(item.value);
            if (!reaction) return undefined;
            const emoji = ownDataValue(reaction, "emoji");
            const sender = ownDataValue(reaction, "sender");
            if (!emoji?.present || typeof emoji.value !== "string" || emoji.value.length === 0) {
                return undefined;
            }
            if (!sender?.present || typeof sender.value !== "string") return undefined;
            reactions.push({ emoji: emoji.value, sender: sender.value });
        }
        return { present: true, reactions };
    } catch {
        return undefined;
    }
}
