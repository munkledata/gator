import { serializeHandle } from "./handleSerializer";
import { serializeMessage } from "./messageSerializer";
import { extractBackgroundChannelGuid } from "../data/imessage/transcriptBackground";
import { extractGroupPhotoGuid, isExactGroupChatGuid } from "../data/imessage/groupPhoto";
import { appleDateToUnixMs } from "../data/imessage/appleConstants";
import type { ChatV1 } from "@bluebubbles/protocol";

/**
 * The canonical wire shape lives in `@bluebubbles/protocol` (the frozen v1 contract).
 * Re-exported under the legacy name for back-compat; {@link serializeChat} is
 * annotated to return it, so `tsc` enforces field-for-field conformance. The
 * additive `participants?` / `lastMessage?` hydration fields are part of `ChatV1`.
 */
export type { ChatV1 as ChatResponse } from "@bluebubbles/protocol";

/** Optional hydration the chat-query handler batch-fetches and threads in per chat. */
export interface ChatExtra {
    participants?: Record<string, unknown>[];
    lastMessage?: Record<string, unknown>;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);
const bool = (v: unknown): boolean => v === 1 || v === true;

export function serializeChat(row: Record<string, unknown>, extra?: ChatExtra): ChatV1 {
    const out: ChatV1 = {
        guid: str(row["guid"]) ?? "",
        chatIdentifier: str(row["chat_identifier"]),
        displayName: str(row["display_name"]),
        style: numOrNull(row["style"]),
        isArchived: bool(row["is_archived"]),
        groupId: str(row["group_id"])
    };
    // macOS 26 synced background: emit the channel GUID only when the chat actually has one
    // (parsed from the raw `properties` BLOB, if present on the row). Chats without a
    // background stay byte-identical — the key is omitted, not set to null.
    const bgGuid = extractBackgroundChannelGuid(row["properties"]);
    if (bgGuid) out.backgroundChannelGuid = bgGuid;
    // A group's own photo: emitted only for an exact group (style 43, a guid the icon route serves)
    // that has one, as the version key for `GET /api/v1/chat/:guid/icon`. Every other chat stays
    // byte-identical (key omitted).
    if (out.style === 43 && isExactGroupChatGuid(out.guid)) {
        const photoGuid = extractGroupPhotoGuid(row["properties"]);
        if (photoGuid) out.groupPhotoGuid = photoGuid;
    }
    // Read-state: the newest message the user has read on the Mac (Apple/Cocoa nanoseconds →
    // Unix ms). Presence-driven on the ROW KEY (style (b)): emit only when the column was
    // projected onto the row (older macOS lacking it omits the wire key entirely — byte-identical);
    // the 0/never-read sentinel serializes to null via appleDateToUnixMs.
    if ("last_read_message_timestamp" in row) {
        out.lastReadMessageTimestamp = appleDateToUnixMs(numOrNull(row["last_read_message_timestamp"]));
    }
    // Apple's unknown-sender screening flag. Presence-driven on the ROW KEY: readers project
    // `is_filtered` only while the operator's `exposeAppleScreening` setting is on, so the key is
    // omitted entirely while it is off.
    if ("is_filtered" in row) out.isFiltered = bool(row["is_filtered"]);
    // Presence (the property existing on `extra`), not value, drives the wire fields:
    // an absent property means the hydration wasn't requested (key omitted); a present
    // one means it was, so it always emits — even when empty (`[]` / `null`).
    if (extra && "participants" in extra) out.participants = (extra.participants ?? []).map(serializeHandle);
    if (extra && "lastMessage" in extra) out.lastMessage = extra.lastMessage ? serializeMessage(extra.lastMessage) : null;
    return out;
}
