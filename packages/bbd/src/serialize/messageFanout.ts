import type { EventBus } from "../core/bus";
import type { DomainEvents } from "../events";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { MessageDeletedV1 } from "@bluebubbles/protocol";
import { appleDateToUnixMs } from "../data/imessage/appleConstants";
import { serializeMessage, type MessageExtra } from "./messageSerializer";

export type MessageFanoutEvent = keyof Pick<
    DomainEvents,
    "new-message" | "updated-message" | "message-deleted" | "chat-read-status-changed"
>;

/**
 * Hydration the fanout resolves per live message so the emitted DTO carries the same
 * chat/sender association and attachment metadata the sync (query) path does. The raw chat.db row from
 * `MessageReader.readSince` projects only message-table columns (no chat join, no handle),
 * so without this the live `new-message`/`updated-message` DTO had no `chats[]`/`handle` —
 * and the app, which routes incoming messages on `chats[0].guid`, couldn't place them in a
 * conversation (audit F1). Returns empty/null on a miss; never throws.
 */
export interface FanoutHydration {
    chats: Record<string, unknown>[];
    handle: Record<string, unknown> | null;
    /** Metadata only; serialized attachment DTOs never include the source file path. */
    attachments?: Record<string, unknown>[];
}

export interface MessageFanoutDeps {
    /** Push to connected clients (e.g. Socket.IO emit). */
    emit: (type: string, dto: unknown) => void;
    /** Hand off to the webhook subscriber. */
    webhook: (type: string, dto: unknown) => void | Promise<void>;
    /** Deliver a push notification to registered devices (optional sink). */
    notify?: (type: MessageFanoutEvent, dto: unknown) => void | Promise<void>;
    /**
     * Resolve chats[], sender handle, and attachments from the raw row's exact identities.
     * Injected so this module stays free of the chat.db readers. Optional: when absent the
     * DTO omits chats[]/handle exactly as before (back-compat for callers/tests).
     */
    hydrate?: (row: Record<string, unknown>) => FanoutHydration;
    /** Logged when hydration throws so a bad row degrades to an unhydrated DTO, not a crash. */
    logger?: Logger;
}

/** First chat's guid, for the top-level `chatGuid` robustness field; null when unknown. */
function firstChatGuid(chats: Record<string, unknown>[]): string | null {
    const guid = chats[0]?.["guid"];
    return typeof guid === "string" ? guid : null;
}

/** Start one sink immediately, isolate either a sync throw or async rejection, and make it awaitable. */
function settleSink(run: () => void | Promise<void>, report: (error: unknown) => void): Promise<void> {
    const reportSafely = (error: unknown): void => {
        try {
            report(error);
        } catch {
            // A broken logger must not turn an isolated sink failure into a second rejection.
        }
    };
    try {
        return Promise.resolve(run()).then(undefined, reportSafely);
    } catch (error) {
        reportSafely(error);
        return Promise.resolve();
    }
}

/**
 * The "serialize once → fan out to sinks" flow, wired live: subscribe the new/updated
 * message domain events, hydrate chat association, sender handle, and attachments, serialize
 * the row to the v1 DTO exactly once (now WITH `chats[]`/`handle`, matching the sync path),
 * attach a top-level `chatGuid` for robustness, then deliver to the Socket.IO sink, the
 * webhook sink, and (optionally) the push-notification sink. The producer (IMessageListener)
 * stays oblivious to the sinks.
 */
export function wireMessageFanout(bus: EventBus<DomainEvents>, deps: MessageFanoutDeps): void {
    const handler = (type: "new-message" | "updated-message") => (raw: DomainEvents["new-message"]) => {
        const row = raw ?? {};

        // Hydrate the same associations as REST, including newly available attachments on updates. A
        // hydration failure must not drop the event — degrade to an unhydrated DTO and log.
        let extra: MessageExtra | undefined;
        let chatGuid: string | null = null;
        if (deps.hydrate) {
            try {
                const h = deps.hydrate(row);
                extra = { chats: h.chats, handle: h.handle };
                if ("attachments" in h) extra.attachments = h.attachments ?? [];
                chatGuid = firstChatGuid(h.chats);
            } catch (e) {
                deps.logger?.error(
                    `live message hydration failed; event=${type}; result=emitting-unhydrated; ${formatSafeErrorMetadata(e)}`
                );
            }
        }

        const message = serializeMessage(row, extra);
        // Belt-and-suspenders: a top-level `chatGuid` alongside the hydrated `chats[]` so a
        // client can route even if it only reads the flat field. Omitted when unknown.
        const dto: Record<string, unknown> = chatGuid != null ? { ...message, chatGuid } : { ...message };

        deps.emit(type, dto);
        // Start every independent async sink before awaiting either one. Returning the aggregate
        // lets EventBus.drain() supervise accepted work during shutdown; each sink still owns its
        // exact legacy error log and resolves after reporting, so one failure never blocks another.
        const pending = [
            settleSink(
                () => deps.webhook(type, dto),
                e => deps.logger?.error(`webhook fanout (${type}) failed; ${formatSafeErrorMetadata(e)}`)
            )
        ];
        const notify = deps.notify;
        if (notify) {
            pending.push(
                settleSink(
                    () => notify(type, dto),
                    e => deps.logger?.error(`push fanout (${type}) failed; ${formatSafeErrorMetadata(e)}`)
                )
            );
        }
        return Promise.all(pending).then(() => undefined);
    };
    bus.on("new-message", handler("new-message"));
    bus.on("updated-message", handler("updated-message"));

    // Remote read (IMessageListener): `{ chatGuid, read: true, readThroughGuid, dateRead }`, which
    // the app's ReadStatusPayload accepts, to the same three sinks as the message events. The push
    // lets a phone that is not connected clear what was read on the Mac or another Apple device.
    // It is safe because the payload names its read-through message, and every app since 0.1.70
    // clears only up to that message, so a delayed copy cannot clear a newer one.
    // composeNotifications sends it at normal priority with a 2-minute V3 lifetime.
    bus.on("chat-read-status-changed", (raw: DomainEvents["chat-read-status-changed"]) => {
        const dto = {
            chatGuid: raw.chatGuid,
            read: true as const,
            readThroughGuid: raw.readThroughGuid,
            dateRead: raw.dateRead
        };
        deps.emit("chat-read-status-changed", dto);
        const pending = [
            settleSink(
                () => deps.webhook("chat-read-status-changed", dto),
                e =>
                    deps.logger?.error(
                        `webhook fanout (chat-read-status-changed) failed; ${formatSafeErrorMetadata(e)}`
                    )
            )
        ];
        const notify = deps.notify;
        if (notify) {
            pending.push(
                settleSink(
                    () => notify("chat-read-status-changed", dto),
                    e =>
                        deps.logger?.error(
                            `push fanout (chat-read-status-changed) failed; ${formatSafeErrorMetadata(e)}`
                        )
                )
            );
        }
        return Promise.all(pending).then(() => undefined);
    });

    // Deletion fanout (schema-gaps P6): IMessageListener emits `message-deleted` with a
    // raw DeletedMessageRow (delete_date in Apple nanos). Project it to the MessageDeletedV1 wire
    // DTO (dateDeleted in Unix ms) and deliver to the SAME three sinks, following the exact
    // socket/webhook/push registration pattern above. The push is a data-only sync — the app
    // removes the message from its store — never a display notification.
    bus.on("message-deleted", (raw: DomainEvents["message-deleted"]) => {
        const row = raw ?? {};
        const dto: MessageDeletedV1 = {
            guid: typeof row.guid === "string" ? row.guid : "",
            chatGuid: typeof row.chatGuid === "string" ? row.chatGuid : null,
            dateDeleted: appleDateToUnixMs(typeof row.deleteDate === "number" ? row.deleteDate : null, "nanoseconds")
        };
        deps.emit("message-deleted", dto);
        const pending = [
            settleSink(
                () => deps.webhook("message-deleted", dto),
                e =>
                    deps.logger?.error(
                        `webhook fanout (message-deleted) failed; ${formatSafeErrorMetadata(e)}`
                    )
            )
        ];
        const notify = deps.notify;
        if (notify) {
            pending.push(
                settleSink(
                    () => notify("message-deleted", dto),
                    e =>
                        deps.logger?.error(
                            `push fanout (message-deleted) failed; ${formatSafeErrorMetadata(e)}`
                        )
                )
            );
        }
        return Promise.all(pending).then(() => undefined);
    });
}
