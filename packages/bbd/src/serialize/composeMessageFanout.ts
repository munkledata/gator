import { EventBus } from "../core/bus";
import { createEventBusDrainService, type Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { AttachmentReader } from "../data/imessage/AttachmentReader";
import type { ChatReader } from "../data/imessage/ChatReader";
import type { HandleReader } from "../data/imessage/HandleReader";
import type { DomainEvents } from "../events";
import { wireMessageFanout, type MessageFanoutEvent } from "./messageFanout";

export interface MessageFanoutCompositionOptions {
    readonly chatReader: ChatReader;
    readonly handleReader: HandleReader;
    readonly attachmentReader: AttachmentReader;
    readonly emit: (type: string, dto: unknown) => void;
    readonly webhook: (type: string, dto: unknown) => void | Promise<void>;
    readonly notify: (type: MessageFanoutEvent, dto: unknown) => void | Promise<void>;
    readonly logger: Logger;
    readonly drainTimeoutMs: number;
}

export interface MessageFanoutComposition {
    readonly bus: EventBus<DomainEvents>;
    readonly drainService: Service;
}

/** Own the incoming-message bus, its sole fanout subscriber, and the shutdown drain barrier. */
export function composeMessageFanout(options: MessageFanoutCompositionOptions): MessageFanoutComposition {
    const bus = new EventBus<DomainEvents>((_event, error) =>
        options.logger.error(`backend: event listener failed; bus=domain; ${formatSafeErrorMetadata(error)}`)
    );
    wireMessageFanout(bus, {
        emit: options.emit,
        webhook: options.webhook,
        logger: options.logger,
        hydrate: row => {
            const rowId = Number(row["ROWID"]);
            const chats = Number.isFinite(rowId)
                ? (options.chatReader.getChatsForMessages([rowId]).get(rowId) ?? [])
                : [];
            const handleId = Number(row["handle_id"]);
            const handle =
                Number.isFinite(handleId) && handleId > 0
                    ? (options.handleReader.getHandlesByRowIds([handleId]).get(handleId) ?? null)
                    : null;
            const guid = row["guid"];
            try {
                const attachments =
                    typeof guid === "string" && guid.length > 0
                        ? options.attachmentReader.getMessageAttachments(guid)
                        : [];
                return { chats, handle, attachments };
            } catch (error) {
                // Optional metadata must not discard the routing already resolved above. Omit
                // attachments: an empty list would falsely claim a successful, empty lookup.
                options.logger.error(`live attachment hydration failed; ${formatSafeErrorMetadata(error)}`);
                return { chats, handle };
            }
        },
        notify: options.notify
    });

    return {
        bus,
        drainService: createEventBusDrainService(bus, options.logger, {
            name: "domain-events",
            timeoutMs: options.drainTimeoutMs
        })
    };
}
