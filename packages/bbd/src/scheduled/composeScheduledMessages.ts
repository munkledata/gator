import type { Operation } from "../api/Operation";
import { buildScheduledOperations } from "../api/operations/scheduledOperations";
import type { Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import type { IdempotencyCache } from "../messaging/IdempotencyCache";
import type { MessageSender } from "../messaging/MessageSender";
import type { AttachmentStager } from "../messaging/MessageSender";
import { DrizzleScheduledMessageStore } from "./DrizzleScheduledMessageStore";
import { Scheduler } from "./Scheduler";

export interface ScheduledMessagesCompositionDeps {
    readonly connection: ApplicationDatabaseConnection;
    readonly sender: MessageSender;
    readonly logger: Logger;
    readonly idempotency: IdempotencyCache<unknown>;
    readonly onChange: () => void | Promise<void>;
    readonly intervalMs?: number;
    readonly now?: () => number;
    readonly attachmentStager?: AttachmentStager;
    readonly isExistingOneToOneIMessageChat?: (chatGuid: string) => boolean;
    readonly supportsNarrowPdf?: () => boolean;
    readonly supportsNarrowCaption?: () => boolean;
}

export interface ScheduledMessagesComposition {
    readonly operations: readonly Operation[];
    readonly service: Service;
    /** Test-only guarded trigger. Production does not retain it. */
    readonly manualTick: () => Promise<number>;
    /** Revoke the test-only manual trigger before any dependent service begins shutdown. */
    revokeManualTick(): void;
}

export function composeScheduledMessages(deps: ScheduledMessagesCompositionDeps): ScheduledMessagesComposition {
    const now = deps.now ?? Date.now;
    const onChange = deps.onChange;
    // Due rows this version cannot read are skipped, never sent and never changed. Log only when
    // their number goes from zero to some, or from some back to zero. Health stays as it is,
    // because every readable message still sends.
    let unreadableDueRows = 0;
    const store = new DrizzleScheduledMessageStore(deps.connection, {
        now,
        onUnreadableRows: count => {
            const previous = unreadableDueRows;
            unreadableDueRows = count;
            if (previous === 0 && count > 0) {
                deps.logger.warn(
                    `scheduler: stored scheduled messages could not be read and are skipped; other scheduled messages keep sending; skipped_count=${Math.min(count, 10_000)}`
                );
            } else if (previous > 0 && count === 0) {
                deps.logger.info("scheduler: no unreadable scheduled messages remain");
            }
        }
    });
    const operations = buildScheduledOperations({
        store,
        now,
        onChange,
        canSendNarrowAttachment: () => deps.sender.canSendNarrowAttachment(),
        isExistingOneToOneIMessageChat: deps.isExistingOneToOneIMessageChat,
        supportsNarrowPdf: deps.supportsNarrowPdf,
        supportsNarrowCaption: deps.supportsNarrowCaption
    });
    const scheduler = new Scheduler(store, deps.sender, deps.logger, {
        intervalMs: deps.intervalMs,
        now,
        idempotency: deps.idempotency,
        onChange,
        attachmentStager: deps.attachmentStager,
        isExistingOneToOneIMessageChat: deps.isExistingOneToOneIMessageChat,
        supportsNarrowPdf: deps.supportsNarrowPdf,
        supportsNarrowCaption: deps.supportsNarrowCaption
    });
    let manualTickActive = false;
    const manualTick = (): Promise<number> => {
        if (!manualTickActive) {
            return Promise.reject(new Error("scheduled-message test trigger is not active"));
        }
        return scheduler.tick();
    };

    return {
        operations,
        service: {
            name: "scheduler",
            start: async () => {
                await scheduler.start();
                manualTickActive = true;
            },
            stop: () => {
                manualTickActive = false;
                return scheduler.stop();
            },
            health: () => scheduler.health()
        },
        manualTick,
        revokeManualTick: () => {
            manualTickActive = false;
        }
    };
}
