import { types as utilTypes } from "node:util";
import type { RcsSidecarConversation } from "./rcsTypes";
import { isRcsProviderEpoch, isRcsSourceId } from "./rcsProviderIdentity";

interface OwnDataValue {
    present: boolean;
    value?: unknown;
}

function ownDataValue(record: object, key: string): OwnDataValue | null {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor) return { present: false };
    if (!Object.hasOwn(descriptor, "value")) return null;
    return { present: true, value: descriptor.value };
}

/**
 * Validate and detach one normalized sidecar conversation before it reaches runtime state: an
 * event-stream frame, a member of the reconciler's conversation lists, or the conversation new-chat
 * creates. RcsCacheStore saves what this accepts, checking only the id again.
 */
export function classifyRcsSidecarConversation(value: unknown): RcsSidecarConversation | undefined {
    try {
        if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) {
            return undefined;
        }
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return undefined;

        const id = ownDataValue(value, "conversationID");
        const providerEpoch = ownDataValue(value, "providerEpoch");
        const type = ownDataValue(value, "type");
        const name = ownDataValue(value, "name");
        const participants = ownDataValue(value, "participants");
        const isGroup = ownDataValue(value, "isGroup");
        const snippet = ownDataValue(value, "lastMessageSnippet");
        const timestamp = ownDataValue(value, "lastMessageTimestampMs");
        const unread = ownDataValue(value, "unread");
        const latestMessageID = ownDataValue(value, "latestMessageID");
        const status = ownDataValue(value, "status");
        // The cache store, the sender and the message classifier accept a conversation id only when
        // isRcsSourceId does, so the store never refuses a conversation accepted here for its id.
        if (!id?.present || !isRcsSourceId(id.value)) return undefined;
        if (!providerEpoch || (providerEpoch.present && !isRcsProviderEpoch(providerEpoch.value))) {
            return undefined;
        }
        if (!type?.present || typeof type.value !== "string") return undefined;
        if (!name?.present || typeof name.value !== "string") return undefined;
        if (!participants?.present || !Array.isArray(participants.value) || utilTypes.isProxy(participants.value)) {
            return undefined;
        }
        if (!isGroup?.present || typeof isGroup.value !== "boolean") return undefined;
        if (!snippet?.present || typeof snippet.value !== "string") return undefined;
        if (
            !timestamp?.present ||
            typeof timestamp.value !== "number" ||
            !Number.isSafeInteger(timestamp.value) ||
            timestamp.value < 0
        ) {
            return undefined;
        }
        if (!unread?.present || typeof unread.value !== "boolean") return undefined;
        if (!latestMessageID || (latestMessageID.present && typeof latestMessageID.value !== "string")) {
            return undefined;
        }
        if (!status || (status.present && typeof status.value !== "string")) return undefined;

        const copiedParticipants: string[] = [];
        for (let index = 0; index < participants.value.length; index += 1) {
            const item = Object.getOwnPropertyDescriptor(participants.value, String(index));
            if (!item || !Object.hasOwn(item, "value") || typeof item.value !== "string") return undefined;
            copiedParticipants.push(item.value);
        }
        const latestMessageIdValue = latestMessageID.present ? latestMessageID.value : undefined;
        const statusValue = status.present ? status.value : undefined;
        return {
            conversationID: id.value,
            ...(providerEpoch.present ? { providerEpoch: providerEpoch.value as string } : {}),
            type: type.value,
            name: name.value,
            participants: copiedParticipants,
            isGroup: isGroup.value,
            lastMessageSnippet: snippet.value,
            lastMessageTimestampMs: timestamp.value,
            unread: unread.value,
            ...(typeof latestMessageIdValue === "string" ? { latestMessageID: latestMessageIdValue } : {}),
            ...(typeof statusValue === "string" ? { status: statusValue } : {})
        };
    } catch {
        return undefined;
    }
}
