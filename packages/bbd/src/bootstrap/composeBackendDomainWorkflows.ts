import path from "node:path";
import { withDeviceScopes } from "../api/Operation";
import { AdminDashboardEvents } from "@bluebubbles/admin-contract";
import type { AuthenticatedSocketHub } from "../api/composeAuthenticatedSocketHub";
import type { OperationRegistry } from "../api/registry";
import { composeBackups, type BackupComposition } from "../backups/composeBackups";
import type { Logger } from "../core/logger";
import { formatSafeErrorMetadata } from "../core/safeError";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import type { ErrorReportsComposition } from "../errors/composeErrorReports";
import type { NotificationsComposition } from "../notifications/composeNotifications";
import { composeHelperEventRelay, type HelperEventRelayComposition } from "../private-api/composeHelperEventRelay";
import type { PrivateApiTransport } from "../private-api/PrivateApiTransport";
import {
    composeScheduledMessages,
    type ScheduledMessagesComposition,
    type ScheduledMessagesCompositionDeps
} from "../scheduled/composeScheduledMessages";
import {
    composeMessageFanout,
    type MessageFanoutComposition,
    type MessageFanoutCompositionOptions
} from "../serialize/composeMessageFanout";
import type { WebhookComposition } from "../webhooks/composeWebhooks";
import type { AppleScriptRunner } from "../messaging/appleScriptFallback";

const DOMAIN_EVENT_DRAIN_TIMEOUT_MS = 5_000;

export interface BackendDomainWorkflowsOptions {
    registry: Pick<OperationRegistry, "registerAll">;
    connection: ScheduledMessagesCompositionDeps["connection"];
    sender: ScheduledMessagesCompositionDeps["sender"];
    logger: Logger;
    scheduledSendIdempotency: ScheduledMessagesCompositionDeps["idempotency"];
    scheduledAttachmentStager: ScheduledMessagesCompositionDeps["attachmentStager"];
    isExistingOneToOneIMessageChat: NonNullable<ScheduledMessagesCompositionDeps["isExistingOneToOneIMessageChat"]>;
    supportsNarrowPdf: NonNullable<ScheduledMessagesCompositionDeps["supportsNarrowPdf"]>;
    supportsNarrowCaption: NonNullable<ScheduledMessagesCompositionDeps["supportsNarrowCaption"]>;
    /** Message Backup status and scheduled-message changes for the dashboard's socket. */
    emitToDashboard: AuthenticatedSocketHub["emitToDashboard"];
    emitToDeviceScopes: AuthenticatedSocketHub["emitToDeviceScopes"];
    schedulerIntervalMs?: number;
    scheduledMessageNow?: () => number;
    attachScheduledMessageRevoker: (revoke: () => void) => void;
    captureScheduledMessageTick?: (tick: () => Promise<number>) => void;
    chatReader: MessageFanoutCompositionOptions["chatReader"];
    handleReader: MessageFanoutCompositionOptions["handleReader"];
    attachmentReader: MessageFanoutCompositionOptions["attachmentReader"];
    webhooks: Pick<WebhookComposition, "operations" | "subscriber">;
    notifications: Pick<NotificationsComposition, "pushMessage">;
    errorReports: Pick<ErrorReportsComposition, "ingestionOperations">;
    configStore: Pick<ConfigStore, "getConfig">;
    chatDbPath: string;
    messagesDirectory: string;
    userDataDirectory: string;
    appleScriptRunner?: AppleScriptRunner;
    messageBackupTickIntervalMs?: number;
    imessageTypingEvents: Pick<PrivateApiTransport, "onEvent">;
}

export interface BackendDomainWorkflowsComposition {
    scheduledMessages: ScheduledMessagesComposition;
    messageFanout: MessageFanoutComposition;
    domainBus: MessageFanoutComposition["bus"];
    backups: BackupComposition;
    helperEvents: HelperEventRelayComposition;
}

/** Compose the post-registry scheduled, fanout, backup, and helper-event workflows in fixed order. */
export function composeBackendDomainWorkflows(
    options: BackendDomainWorkflowsOptions
): BackendDomainWorkflowsComposition {
    const registry = options.registry;
    const logger = options.logger;
    const emitMessagesRead = (event: string, data: unknown): void =>
        options.emitToDeviceScopes(["messages:read"], event, data);
    const emitMessagesWrite = (event: string, data: unknown): void =>
        options.emitToDeviceScopes(["messages:write"], event, data);
    const emitClientState = (event: string, data: unknown): void =>
        options.emitToDeviceScopes(["client-state:read-write"], event, data);
    const captureScheduledMessageTick = options.captureScheduledMessageTick;
    const scheduledMessageNow = options.scheduledMessageNow ?? Date.now;
    // Phones with messages:write and the dashboard both reload their scheduled-message list on it.
    // The dashboard's socket is not in the phones' rooms, so it gets its own copy.
    const emitScheduledMessageUpdate = (): void => {
        const { name, payload } = AdminDashboardEvents.scheduledMessageUpdate;
        emitMessagesWrite(name, payload);
        options.emitToDashboard(name, payload);
    };
    const scheduledMessages = composeScheduledMessages({
        connection: options.connection,
        sender: options.sender,
        logger,
        idempotency: options.scheduledSendIdempotency,
        attachmentStager: options.scheduledAttachmentStager,
        isExistingOneToOneIMessageChat: options.isExistingOneToOneIMessageChat,
        supportsNarrowPdf: options.supportsNarrowPdf,
        supportsNarrowCaption: options.supportsNarrowCaption,
        onChange: emitScheduledMessageUpdate,
        intervalMs: options.schedulerIntervalMs,
        now: scheduledMessageNow
    });
    options.attachScheduledMessageRevoker(scheduledMessages.revokeManualTick);
    registry.registerAll(withDeviceScopes(scheduledMessages.operations, ["messages:write"]));
    captureScheduledMessageTick?.(scheduledMessages.manualTick);

    // Webhooks + the live read -> serialize-once -> socket + webhook + push fanout.
    const messageFanout = composeMessageFanout({
        chatReader: options.chatReader,
        handleReader: options.handleReader,
        attachmentReader: options.attachmentReader,
        emit: emitMessagesRead,
        webhook: (type, dto) => options.webhooks.subscriber.onEvent(type, dto),
        notify: options.notifications.pushMessage,
        logger,
        drainTimeoutMs: DOMAIN_EVENT_DRAIN_TIMEOUT_MS
    });
    const domainBus = messageFanout.bus;
    registry.registerAll(options.webhooks.operations);
    // Client error-report ingestion remains after Webhooks and before Backups.
    registry.registerAll(withDeviceScopes(options.errorReports.ingestionOperations, ["error-reports:write"]));

    // Client theme/settings backups emit to sockets first, then independently dispatch Webhooks.
    const emitDomain = (event: string, data: unknown): void => {
        emitClientState(event, data);
        options.webhooks.subscriber
            .onEvent(event, data)
            .catch(error =>
                logger.error(
                    `backend: webhook delivery failed; source=backup-domain; ${formatSafeErrorMetadata(error)}`
                )
            );
    };
    const backups = composeBackups({
        connection: options.connection,
        emitClientBackupEvent: emitDomain,
        configStore: options.configStore,
        chatDbPath: options.chatDbPath,
        attachmentRoot: path.join(options.messagesDirectory, "Attachments"),
        temporaryDirectory: path.join(options.userDataDirectory, "cache", "message-backup"),
        emitMessageBackupEvent: options.emitToDashboard,
        logger,
        runner: options.appleScriptRunner,
        messageBackupTickIntervalMs: options.messageBackupTickIntervalMs
    });
    registry.registerAll(withDeviceScopes(backups.operations, ["client-state:read-write"]));

    // Relay the Messages helper's typing-indicator events to "messages:read" sockets and to webhooks.
    const helperEvents = composeHelperEventRelay({
        imessageTypingEvents: options.imessageTypingEvents,
        emitToPhones: emitMessagesRead,
        webhook: options.webhooks.subscriber,
        logger
    });

    return { scheduledMessages, messageFanout, domainBus, backups, helperEvents };
}
