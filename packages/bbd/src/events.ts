/**
 * Domain events — the typed channel keys for the {@link EventBus}.
 *
 * The string keys are **frozen**: they mirror the legacy `events.ts` constants
 * and, transitively, the Socket.IO event names clients listen for. Producers emit
 * these; the Socket.IO / FCM / webhook sinks subscribe. Payload shapes are
 * intentionally `unknown` in Phase 0 and get refined to real DTOs once the
 * serializer lands (Phase 1/4) — but the channel set and names are fixed now so
 * the bus is type-checked from the start.
 */
export interface DomainEvents {
    "new-message": unknown;
    "updated-message": unknown;
    // A message moved to "Recently Deleted" (chat_recoverable_message_join, macOS 13+). Emitted by
    // the DeletedMessageReader poll in IMessageListener; carries a DeletedMessageRow, fanned out as
    // the MessageDeletedV1 wire DTO (schema-gaps P6). Additive.
    "message-deleted": unknown;
    "message-send-error": unknown;
    "group-name-change": unknown;
    "group-icon-changed": unknown;
    "group-icon-removed": unknown;
    "participant-added": unknown;
    "participant-removed": unknown;
    "participant-left": unknown;
    "chat-read-status-changed": unknown;
    "typing-indicator": unknown;
    "new-server": string;
    "server-update": unknown;
    "hello-world": unknown;
    // RCS bridge (Google Messages) health alerts relayed from the sidecar's /events stream
    // (phone offline / browser inactive / battery low / RCS connection). Additive; forwarded
    // by rcs/RcsListener.ts, the single /events consumer that also ingests messages (Prompt 5).
    "rcs-alert": unknown;
}

/** Runtime list of the domain event names (keep in sync with {@link DomainEvents}). */
export const DOMAIN_EVENT_NAMES: readonly (keyof DomainEvents)[] = [
    "new-message",
    "updated-message",
    "message-deleted",
    "message-send-error",
    "group-name-change",
    "group-icon-changed",
    "group-icon-removed",
    "participant-added",
    "participant-removed",
    "participant-left",
    "chat-read-status-changed",
    "typing-indicator",
    "new-server",
    "server-update",
    "hello-world",
    "rcs-alert"
];
