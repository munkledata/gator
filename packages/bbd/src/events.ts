import type { DeletedMessageRow } from "./data/imessage/DeletedMessageReader";
import type { ReadResult as MessageReadResult } from "./data/imessage/MessageReader";

type MessageEventRow = MessageReadResult["rows"][number];

export interface ChatReadStatusChangedEvent {
    chatGuid: string;
    read: true;
    /** GUID of the newest incoming message the other device read in this chat. */
    readThroughGuid: string;
    /** When that message was read, Unix ms; null if chat.db has no usable date. */
    dateRead: number | null;
}

/**
 * Domain events — the typed channel keys for the {@link EventBus}.
 *
 * The string keys are **frozen**: they mirror the legacy `events.ts` constants
 * and, transitively, the Socket.IO event names clients listen for. Producers emit
 * these; the Socket.IO / FCM / webhook sinks subscribe. Several compatibility
 * channels still use `unknown` payloads because their producers do not yet share
 * one generated event-contract map. Concrete serializers and API boundary schemas
 * validate the wire forms while that contract consolidation remains open.
 */
export interface DomainEvents {
    "new-message": MessageEventRow;
    "updated-message": MessageEventRow;
    // A message moved to "Recently Deleted" (chat_recoverable_message_join, macOS 13+). Emitted by
    // IMessageListener's poll from the shared deletion ledger; carries a DeletedMessageRow, fanned out
    // as the MessageDeletedV1 wire DTO (schema-gaps P6). Additive.
    "message-deleted": DeletedMessageRow;
    "message-send-error": unknown;
    "group-name-change": unknown;
    "group-icon-changed": unknown;
    "group-icon-removed": unknown;
    "participant-added": unknown;
    "participant-removed": unknown;
    "participant-left": unknown;
    // A chat was read on the Mac or another Apple device (IMessageListener, from incoming messages'
    // advancing date_read). `read` is always true: chat.db cannot be watched for "marked unread".
    // `readThroughGuid`/`dateRead` name the newest incoming message read there, so a client can mark
    // read only up to it rather than everything it holds for the chat.
    "chat-read-status-changed": ChatReadStatusChangedEvent;
    "typing-indicator": unknown;
    "new-server": string;
    "server-update": unknown;
    "hello-world": unknown;
    // RCS bridge (Google Messages) health alerts relayed from the sidecar's /events stream
    // (phone offline / browser inactive / battery low / RCS connection). Additive; forwarded
    // by rcs/RcsListener.ts, the single /events consumer that also ingests messages (Prompt 5).
    "rcs-alert": unknown;
}
