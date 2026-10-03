import { composeOperationRegistry, type OperationRegistryCompositionOptions } from "../api/composeOperationRegistry";
import type { OperationRegistry } from "../api/registry";
import {
    composeBackendDeliveryRuntime,
    type BackendDeliveryRuntimeComposition,
    type BackendDeliveryRuntimeOptions
} from "./composeBackendDeliveryRuntime";
import type { BackendAccessComposition } from "./composeBackendAccess";
import type { BackendCompositionResource } from "./composeBackendCompositionGuard";
import type { BackendLocalRuntimeComposition } from "./composeBackendLocalRuntime";
import {
    composeBackendOperationCapabilities,
    type BackendOperationCapabilitiesComposition,
    type BackendOperationCapabilitiesOptions
} from "./composeBackendOperationCapabilities";
import type { BackendReadModelComposition } from "./composeBackendReadModel";
import type { BackendWritePathComposition } from "./composeBackendWritePath";
import type { BackendLoggingComposition } from "./composeBackendLogging";
import type { CoreOperationDeps } from "../api/operations/coreOperations";
import { buildDeviceCredentialOperations } from "../api/operations/deviceCredentialOperations";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import type { DeletionObservationStore } from "../data/config-db/DeletionObservationStore";
import type { DeletionObservationCoordinator } from "../data/imessage/DeletionObservationCoordinator";
import { readRepairSnapshotSource, RepairSnapshotFence } from "../recovery/RepairSnapshotFence";
import type { EventBus } from "../core/bus";
import type { ConfigEvents } from "../config/ConfigService";
import { buildUrlPreviewOperations } from "../api/operations/urlPreviewOperations";
import type { MessageStateComposition } from "./composeMessageState";
import { createUrlPreviewProxy, type UrlPreviewProxy } from "../networking/urlPreviewProxy";

export interface BackendOperationCapabilityAvailability {
    rcsAvailable: boolean;
    zrokAvailable: boolean;
}

export interface BackendOperationRuntimeOptions {
    backendLogging: Pick<BackendLoggingComposition, "activateRuntime">;
    readPersistAllLogs: () => boolean;
    configStore: ConfigStore;
    configService: BackendDeliveryRuntimeOptions["configService"];
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    revokeSharedPasswordSocketsOnPasswordChange: boolean;
    readNotificationsConfig: BackendDeliveryRuntimeOptions["readNotificationsConfig"];
    port: BackendDeliveryRuntimeOptions["port"];
    logger: BackendDeliveryRuntimeOptions["logger"];
    readFirebaseSetupFetch: BackendDeliveryRuntimeOptions["readFirebaseSetupFetch"];
    readFcmFetch: BackendDeliveryRuntimeOptions["readFcmFetch"];
    readFcmSign: BackendDeliveryRuntimeOptions["readFcmSign"];
    webPushTestFetch: BackendDeliveryRuntimeOptions["webPushTestFetch"];
    webPushTestResolver: BackendDeliveryRuntimeOptions["webPushTestResolver"];
    urlPreviewProxy?: UrlPreviewProxy;
    applicationDatabaseConnection: BackendDeliveryRuntimeOptions["applicationDatabaseConnection"];
    deletionObservationStore: DeletionObservationStore;
    deletionObservationCoordinator: DeletionObservationCoordinator;
    messageState: MessageStateComposition;
    userDataDirectory: BackendOperationCapabilitiesOptions["userDataDirectory"];
    registerEagerResource: (resource: BackendCompositionResource) => void;
    logBuffer: BackendOperationCapabilitiesOptions["logBuffer"];
    fileLogSink: BackendOperationCapabilitiesOptions["fileLogSink"];
    readCloudflareDdnsFetch: BackendOperationCapabilitiesOptions["readCloudflareDdnsFetch"];
    access: Pick<BackendAccessComposition, "auth" | "downloadGrants" | "deviceCredentials">;
    readModel: BackendReadModelComposition;
    writePath: BackendWritePathComposition;
    localRuntime: BackendLocalRuntimeComposition;
    version: OperationRegistryCompositionOptions["core"]["version"];
    capabilityMatrix: (
        availability: BackendOperationCapabilityAvailability
    ) => ReturnType<NonNullable<CoreOperationDeps["capabilityMatrix"]>>;
}

export interface BackendOperationRuntimeComposition {
    deliveryRuntime: BackendDeliveryRuntimeComposition;
    operationCapabilities: BackendOperationCapabilitiesComposition;
    registry: OperationRegistry;
    authenticatedSockets: BackendDeliveryRuntimeComposition["authenticatedSockets"];
    emitToAuthed: BackendDeliveryRuntimeComposition["emitToAuthed"];
    emitToDeviceScopes: BackendDeliveryRuntimeComposition["emitToDeviceScopes"];
    notifications: BackendDeliveryRuntimeComposition["notifications"];
    webhooks: BackendDeliveryRuntimeComposition["webhooks"];
    rcsCacheRuntime: BackendOperationCapabilitiesComposition["rcsCacheRuntime"];
    rcsCache: BackendOperationCapabilitiesComposition["rcsCache"];
    errorReports: BackendOperationCapabilitiesComposition["errorReports"];
    rcsEnabled: BackendOperationCapabilitiesComposition["rcsEnabled"];
    rcsDataEnabled: BackendOperationCapabilitiesComposition["rcsDataEnabled"];
    rcsPhoneEpochGate: BackendOperationCapabilitiesComposition["rcsPhoneEpochGate"];
    rcsOutbound: BackendOperationCapabilitiesComposition["rcsOutbound"];
    rcsSender: BackendOperationCapabilitiesComposition["rcsSender"];
    emitRcsSendError: BackendOperationCapabilitiesComposition["emitRcsSendError"];
    ddns: BackendOperationCapabilitiesComposition["ddns"];
    urlPreview: UrlPreviewProxy;
    /** Attach the one process owner after its listener and admin surface are composed. */
    attachZrokAvailability(readAvailable: () => boolean): void;
}

/** Compose delivery, its dependent capabilities, then the initial operation registry. */
export function composeBackendOperationRuntime(
    options: BackendOperationRuntimeOptions
): BackendOperationRuntimeComposition {
    const deliveryRuntime = composeBackendDeliveryRuntime({
        activateRuntimeLogging: () => options.backendLogging.activateRuntime(options.readPersistAllLogs()),
        configBus: options.configBus,
        revokeSharedPasswordSocketsOnPasswordChange: options.revokeSharedPasswordSocketsOnPasswordChange,
        configStore: options.configStore,
        configService: options.configService,
        readNotificationsConfig: options.readNotificationsConfig,
        port: options.port,
        logger: options.logger,
        readFirebaseSetupFetch: options.readFirebaseSetupFetch,
        readFcmFetch: options.readFcmFetch,
        readFcmSign: options.readFcmSign,
        webPushTestFetch: options.webPushTestFetch,
        webPushTestResolver: options.webPushTestResolver,
        applicationDatabaseConnection: options.applicationDatabaseConnection,
        deviceCredentials: options.access.deviceCredentials
    });
    const { authenticatedSockets, emitToAuthed, emitToDeviceScopes, notifications, webhooks } = deliveryRuntime;

    const operationCapabilities = composeBackendOperationCapabilities({
        userDataDirectory: options.userDataDirectory,
        registerEagerResource: options.registerEagerResource,
        logBuffer: options.logBuffer,
        fileLogSink: options.fileLogSink,
        configStore: options.configStore,
        emitToAuthed: (event, data) => emitToDeviceScopes(["messages:write"], event, data),
        webhook: webhooks.subscriber,
        notify: notifications.pushMessage,
        logger: options.logger,
        readCloudflareDdnsFetch: options.readCloudflareDdnsFetch,
        faceTimeLinkCreator: options.writePath.privateApi.faceTimeLinkCreator,
        faceTimeCallStarter: options.writePath.privateApi.faceTimeCallStarter,
        faceTimeCallAnswerer: options.writePath.privateApi.faceTimeCallAnswerer,
        faceTimeCallLeaver: options.writePath.privateApi.faceTimeCallLeaver,
        faceTimeIdempotency: options.localRuntime.sendIdempotency
    });
    const {
        rcsCacheRuntime,
        rcsCache,
        errorReports,
        alerts,
        rcsEnabled,
        rcsDataEnabled,
        rcsPhoneEpochGate,
        rcsOutbound,
        rcsSender,
        emitRcsSendError,
        ddns,
        faceTime
    } = operationCapabilities;
    const { privateApi, attachmentWrites } = options.writePath;
    const { sender } = privateApi;
    const { contacts, runtimeStatus, findMy, sendIdempotency } = options.localRuntime;
    const readModel = options.readModel;
    let readZrokAvailable: (() => boolean) | null = null;
    const attachZrokAvailability = (candidate: () => boolean): void => {
        if (typeof candidate !== "function") {
            throw new TypeError("Zrok availability owner must be callable");
        }
        if (readZrokAvailable !== null) {
            throw new Error("Zrok availability owner is already attached");
        }
        readZrokAvailable = candidate;
    };
    const capabilityMatrix = (): ReturnType<NonNullable<CoreOperationDeps["capabilityMatrix"]>> => {
        let zrokAvailable = false;
        try {
            zrokAvailable = readZrokAvailable?.() ?? false;
        } catch {
            // Capability discovery is observational. A broken optional owner fails closed instead
            // of turning the local-admin capability route into a second runtime failure.
        }
        return options.capabilityMatrix({
            rcsAvailable: rcsOutbound.isAvailable(),
            zrokAvailable
        });
    };
    const deviceCredentialOperations = buildDeviceCredentialOperations({
        store: options.access.deviceCredentials,
        configStore: options.configStore,
        sockets: authenticatedSockets,
        logger: options.logger
    });
    const repairSnapshotFence = new RepairSnapshotFence({
        chatDatabaseAvailable: () => !readModel.unavailable && readModel.database.open,
        readChatDataVersion: () => readModel.database.pragma("data_version", { simple: true }) as number,
        readConfigAuthority: () => options.configService.snapshot().authority,
        prepareDeletionLedger: () => {
            // Classify only the Apple source read as temporarily unavailable. A failure in Gator's
            // durable observation ledger remains an internal error instead of being hidden as chat.db.
            options.deletionObservationCoordinator.observeCurrent(readRepairSnapshotSource);
        },
        readDeletionAuthority: () => options.deletionObservationStore.readAuthority(),
        readRcsEnabled: rcsEnabled,
        messageState: {
            prepare: options.messageState.observe,
            authority: options.messageState.authority,
            checkpoint: owner => options.messageState.store.checkpointAtHead(owner)
        }
    });
    const urlPreview = options.urlPreviewProxy ?? createUrlPreviewProxy();
    const registry = composeOperationRegistry({
        downloadGrantOperations: options.access.downloadGrants.operations,
        urlPreviewOperations: buildUrlPreviewOperations({ proxy: urlPreview }),
        core: {
            configStore: options.configStore,
            configService: options.configService,
            deviceCredentials: options.access.deviceCredentials,
            version: options.version,
            // Stored opt-in is not a capability until the verified sidecar is attached.
            rcsAvailable: rcsOutbound.isAvailable,
            testPush: notifications.testPush,
            // Reflect the live database capability rather than a static advertised flag.
            supportsMessageDeleted: readModel.deletedMessageReader.enabled,
            supportsMessageSearch: readModel.messageReader.supportsTextSearch,
            messageStateProviderEpoch: () => options.messageState.available() ? options.messageState.providerEpoch() : null,
            supportsIMessageAvailability: () => privateApi.imessageAvailability.isConnected(),
            supportsIMessageAccountStatus: privateApi.supportsIMessageAccountStatus,
            supportsIMessageAliasChange: privateApi.supportsIMessageAliasChange,
            supportsIMessageReadState: privateApi.supportsIMessageReadState,
            supportsIMessageEdit: privateApi.supportsIMessageEdit,
            supportsIMessageUnsend: privateApi.supportsIMessageUnsend,
            supportsIMessageRemoteDelete: privateApi.supportsIMessageRemoteDelete,
            supportsIMessageEffects: privateApi.supportsIMessageEffects,
            supportsIMessageMentions: privateApi.supportsIMessageMentions,
            supportsIMessageFormattedMessages: privateApi.supportsIMessageFormattedMessages,
            supportsIMessagePlainText: privateApi.supportsIMessagePlainText,
            supportsIMessageGroupRename: privateApi.supportsIMessageGroupRename,
            supportsIMessageGroupPhoto: privateApi.supportsIMessageGroupPhoto,
            supportsIMessageGroupParticipantAdd: privateApi.supportsIMessageGroupParticipantAdd,
            supportsIMessageGroupParticipantRemove: privateApi.supportsIMessageGroupParticipantRemove,
            supportsIMessageGroupLeave: privateApi.supportsIMessageGroupLeave,
            supportsIMessageTyping: privateApi.supportsIMessageTyping,
            supportsIMessageNewChat: privateApi.supportsIMessageNewChat,
            supportsIMessageAttachmentUpload: privateApi.supportsIMessageAttachmentUpload,
            supportsIMessageVoiceUpload: privateApi.supportsIMessageVoiceUpload,
            supportsIMessagePdfAttachmentUpload: privateApi.supportsIMessagePdfAttachmentUpload,
            supportsIMessageAttachmentCaptionUpload: privateApi.supportsIMessageAttachmentCaptionUpload,
            supportsIMessageReactions: privateApi.supportsIMessageReactions,
            supportsIMessageScheduledAttachment: privateApi.supportsIMessageScheduledAttachment,
            supportsIMessageContact: privateApi.supportsIMessageContact,
            supportsIMessageReplies: privateApi.supportsIMessageReplies,
            supportsIMessageLocation: privateApi.supportsIMessageLocation,
            supportsFaceTimeLinkCreation: privateApi.supportsFaceTimeLinkCreation,
            supportsFaceTimeCallStart: privateApi.supportsFaceTimeCallStart,
            supportsFaceTimeCallAnswer: privateApi.supportsFaceTimeCallAnswer,
            supportsFaceTimeCallLeave: privateApi.supportsFaceTimeCallLeave,
            rcsProviderEpoch: () => rcsPhoneEpochGate.currentProviderEpoch(),
            supportsRcsSendAttemptOwnership: () => sendIdempotency.hasDurablePersistence(),
            capabilityMatrix
        },
        deviceCredentialOperations,
        diagnosticOperations: errorReports.diagnosticsOperations,
        alertOperations: alerts.operations,
        runtimeStatusOperations: runtimeStatus.operations,
        read: {
            chatReader: readModel.chatReader,
            handleReader: readModel.handleReader,
            attachmentReader: readModel.attachmentReader,
            messageReader: readModel.messageReader,
            deletedMessageReader: readModel.deletedMessageReader,
            deletionObservationStore: options.deletionObservationStore,
            deletionObservationCoordinator: options.deletionObservationCoordinator,
            messageState: options.messageState,
            rcsCacheStore: rcsCache,
            rcsEnabled: rcsDataEnabled,
            rcsProviderEpoch: () => rcsPhoneEpochGate.currentProviderEpoch(),
            attachmentDimensions: readModel.attachmentReads.dimensions
        },
        repairSnapshotFence,
        messageState: options.messageState,
        statsOperations: readModel.stats.operations,
        action: {
            sender,
            imessageEdit: privateApi.imessageEditSender,
            imessageUnsend: privateApi.imessageUnsendSender,
            imessageRemoteDelete: privateApi.imessageRemoteDeleteSender,
            imessageEffect: privateApi.imessageEffectSender,
            imessageMention: privateApi.imessageMentionSender,
            imessageFormatted: privateApi.imessageFormattedSender,
            imessageText: privateApi.imessageTextSender,
            imessageGroupRename: privateApi.imessageGroupRenameSender,
            imessageGroupPhoto: privateApi.imessageGroupPhotoSender,
            imessageGroupParticipantAdd: privateApi.imessageGroupParticipantAdder,
            imessageGroupParticipantRemove: privateApi.imessageGroupParticipantRemover,
            imessageGroupLeave: privateApi.imessageGroupLeaver,
            imessageAvailability: privateApi.imessageAvailability,
            imessageAccountStatus: privateApi.imessageAccountStatus,
            imessageReadState: privateApi.imessageReadStateSender,
            imessageTyping: privateApi.imessageTypingSender,
            chatReader: readModel.chatReader,
            rcsSender,
            rcsCache,
            rcsEnabled,
            onRcsSendError: emitRcsSendError,
            // Legacy JSON and streamed uploads retain one aggregate RCS dispatch budget.
            rcsMediaDispatchGate: attachmentWrites.rcsMediaDispatchGate,
            idempotency: sendIdempotency,
            // Down or restarting sidecars remain a fast unavailable response.
            rcsReady: rcsOutbound.isReady,
            rcsProviderEpoch: () => rcsPhoneEpochGate.currentProviderEpoch()
        },
        handle: { imessageAvailability: privateApi.imessageAvailability },
        icloud: { sender },
        imessageAccount: { accountStatus: privateApi.imessageAccountStatus },
        imessageAlias: { aliasChanger: privateApi.imessageAliasChanger },
        contactOperations: contacts.operations,
        faceTimeOperations: faceTime.operations,
        findMyOperations: findMy.operations
    });

    return {
        deliveryRuntime,
        operationCapabilities,
        registry,
        authenticatedSockets,
        emitToAuthed,
        emitToDeviceScopes,
        notifications,
        webhooks,
        rcsCacheRuntime,
        rcsCache,
        errorReports,
        rcsEnabled,
        rcsDataEnabled,
        rcsPhoneEpochGate,
        rcsOutbound,
        rcsSender,
        emitRcsSendError,
        ddns,
        urlPreview,
        attachZrokAvailability
    };
}
