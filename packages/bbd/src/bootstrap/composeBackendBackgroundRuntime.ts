import path from "node:path";
import { withDeviceScopes } from "../api/Operation";
import type { OperationRegistry } from "../api/registry";
import {
    composeReadPath,
    type ReadPathComposition,
    type ReadPathCompositionOptions
} from "../data/imessage/composeReadPath";
import type { NotificationsComposition } from "../notifications/composeNotifications";
import type { HelperEventRelayComposition } from "../private-api/composeHelperEventRelay";
import {
    composeRcsControlRuntime,
    type RcsControlRuntime,
    type RcsControlRuntimeOptions
} from "../rcs/composeRcsControlRuntime";
import type { RcsMediaComposition } from "../rcs/composeRcsMedia";
import type { RcsOutboundComposition } from "../rcs/composeRcsOutbound";
import {
    composeSystemRuntime,
    type SystemRuntimeComposition,
    type SystemRuntimeCompositionOptions
} from "../system/composeSystemRuntime";
import type { WebhookSubscriber } from "../webhooks/WebhookSubscriber";

export interface BackendBackgroundRuntimeOptions {
    registry: Pick<OperationRegistry, "registerAll">;
    configStore: SystemRuntimeCompositionOptions["configStore"];
    configBus: SystemRuntimeCompositionOptions["configBus"];
    logger: SystemRuntimeCompositionOptions["logger"];
    readProgramPath: SystemRuntimeCompositionOptions["readProgramPath"];
    readAutoStartReconciler: SystemRuntimeCompositionOptions["readAutoStartReconciler"];
    rcsSidecar: RcsControlRuntimeOptions["sidecar"];
    rcsEnabled: RcsControlRuntimeOptions["enabled"];
    rcsPhoneEpochGate: RcsControlRuntimeOptions["phoneEpochGate"];
    rcsCache: RcsControlRuntimeOptions["cache"];
    rcsSender: RcsControlRuntimeOptions["sender"];
    rcsMedia: Pick<RcsMediaComposition, "mediaCache">;
    emitToAuthed: RcsControlRuntimeOptions["fanout"]["emit"];
    webhook: Pick<WebhookSubscriber, "onEvent">;
    notifications: Pick<NotificationsComposition, "pushMessage" | "pushBridgeAlert">;
    helperEvents: Pick<HelperEventRelayComposition, "relayEvent">;
    emitRcsSendError: RcsOutboundComposition["emitSendError"];
    releaseFailedRcsAttempt: (tempGuid: string, attemptGuid: string) => void;
    reconcileEnabled: RcsControlRuntimeOptions["reconcileEnabled"];
    discoveryMinutes: RcsControlRuntimeOptions["discoveryMinutes"];
    userDataDirectory: string;
    privateTemporaryDirectory: string;
    chatDatabaseUnavailable: ReadPathCompositionOptions["chatDatabaseUnavailable"];
    messagesDirectory: ReadPathCompositionOptions["messagesDirectory"];
    messageReader: ReadPathCompositionOptions["messageReader"];
    deletedMessageReader: ReadPathCompositionOptions["deletedMessageReader"];
    observeDeletedMessages: ReadPathCompositionOptions["observeDeletedMessages"];
    readObservedDeletions?: ReadPathCompositionOptions["readObservedDeletions"];
    observeMessageState?: ReadPathCompositionOptions["observeMessageState"];
    domainBus: ReadPathCompositionOptions["bus"];
}

export interface BackendBackgroundRuntimeComposition {
    systemRuntime: SystemRuntimeComposition;
    rcsControlRuntime: RcsControlRuntime;
    readPath: ReadPathComposition;
}

type RcsDeliveryErrorForwarderOptions = Pick<
    BackendBackgroundRuntimeOptions,
    "emitRcsSendError" | "releaseFailedRcsAttempt"
>;

/** Preserve the listener's exact attempt identity while releasing and publishing a terminal failure. */
export function composeRcsDeliveryErrorForwarder(
    options: RcsDeliveryErrorForwarderOptions
): NonNullable<RcsControlRuntimeOptions["fanout"]["sendError"]> {
    return (bubbleGuid, chatGuid, errorCode, attemptGuid, clientAttemptGeneration) => {
        // A downstream delivery failure proves this physical attempt is terminal. Release its
        // exact reservation before fanout so a retry can reserve a fresh attempt id.
        if (attemptGuid) options.releaseFailedRcsAttempt(bubbleGuid, attemptGuid);
        options.emitRcsSendError(
            bubbleGuid,
            chatGuid,
            errorCode,
            false,
            attemptGuid,
            clientAttemptGeneration
        );
    };
}

/** Compose post-sidecar system, RCS-control, and iMessage read-path owners in order. */
export function composeBackendBackgroundRuntime(
    options: BackendBackgroundRuntimeOptions
): BackendBackgroundRuntimeComposition {
    const systemRuntime = composeSystemRuntime({
        registry: options.registry,
        configStore: options.configStore,
        configBus: options.configBus,
        logger: options.logger,
        readProgramPath: options.readProgramPath,
        readAutoStartReconciler: options.readAutoStartReconciler
    });

    const rcsControlRuntime = composeRcsControlRuntime({
        sidecar: options.rcsSidecar,
        enabled: options.rcsEnabled,
        configEvents: options.configBus,
        phoneEpochGate: options.rcsPhoneEpochGate,
        cache: options.rcsCache,
        sender: options.rcsSender,
        media: options.rcsMedia.mediaCache,
        fanout: {
            emit: (event, data) => options.emitToAuthed(event, data),
            webhook: (type, dto) => options.webhook.onEvent(type, dto),
            notify: options.notifications.pushMessage,
            // RCS typing retains the exact validated relay used for the Messages helper's typing events.
            relayEvent: options.helperEvents.relayEvent,
            sendError: composeRcsDeliveryErrorForwarder(options)
        },
        notifyBridgeDown: options.notifications.pushBridgeAlert,
        reconcileEnabled: options.reconcileEnabled,
        discoveryMinutes: options.discoveryMinutes,
        refreshSocketPath: path.join(options.userDataDirectory, "rcs-refresh.sock"),
        privateTemporaryDirectory: options.privateTemporaryDirectory,
        logger: options.logger
    });
    options.registry.registerAll(withDeviceScopes(rcsControlRuntime.operations, ["messages:write"]));

    const readPath = composeReadPath({
        chatDatabaseUnavailable: options.chatDatabaseUnavailable,
        cursorFilePath: path.join(options.userDataDirectory, "cursor.json"),
        messagesDirectory: options.messagesDirectory,
        messageReader: options.messageReader,
        deletedMessageReader: options.deletedMessageReader,
        observeDeletedMessages: options.observeDeletedMessages,
        readObservedDeletions: options.readObservedDeletions,
        observeMessageState: options.observeMessageState,
        bus: options.domainBus,
        logger: options.logger
    });

    return { systemRuntime, rcsControlRuntime, readPath };
}
