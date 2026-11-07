import path from "node:path";
import { composeOperationRegistry, type OperationRegistryCompositionOptions } from "../api/composeOperationRegistry";
import type { OperationRegistry } from "../api/registry";
import type { AuthenticatedSocketHub } from "../api/composeAuthenticatedSocketHub";
import { isPublicHttpsUrl } from "../networking/webhook";
import { composeNotifications, type NotificationsComposition } from "../notifications/composeNotifications";
import { composeWebhooks, type WebhookComposition } from "../webhooks/composeWebhooks";
import { composeFaceTime } from "../facetime/composeFaceTime";
import { composeCloudflareDdns, type CloudflareDdnsComposition } from "../networking/composeCloudflareDdns";
import { composeRcsCache, type RcsCacheComposition } from "../rcs/composeRcsCache";
import { composeRcsOutbound, type RcsOutboundComposition } from "../rcs/composeRcsOutbound";
import { RcsPhoneEpochGate } from "../rcs/RcsPhoneEpochGate";
import { composeAlerts, type AlertsComposition } from "../api/composeAlerts";
import { composeErrorReports, type ErrorReportsComposition } from "../errors/composeErrorReports";
import type { BackendAccessComposition } from "./composeBackendAccess";
import type { BackendCompositionResource } from "./composeBackendCompositionGuard";
import type { BackendLocalRuntimeComposition } from "./composeBackendLocalRuntime";
import type { BackendReadModelComposition } from "./composeBackendReadModel";
import type { AttachmentWriteComposition } from "../api/composeAttachmentWrites";
import type { PrivateApiRuntimeComposition } from "../private-api/composePrivateApiRuntime";
import type { BackendLoggingComposition } from "./composeBackendLogging";
import type { CoreOperationDeps } from "../api/operations/coreOperations";
import { buildDeviceCredentialOperations } from "../api/operations/deviceCredentialOperations";
import type { NotificationsConfig } from "../config/configSchema";
import type { FileLogSink } from "../core/fileLogSink";
import type { LogBuffer } from "../core/logBuffer";
import type { Logger } from "../core/logger";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import type { DeletionObservationStore } from "../data/config-db/DeletionObservationStore";
import type { DeletionObservationCoordinator } from "../data/imessage/DeletionObservationCoordinator";
import type { DdnsFetch } from "../networking/CloudflareDdns";
import type { OutboundResolver } from "../networking/outboundRequest";
import type { FcmFetch } from "../notifications/FcmProvider";
import type { OAuthFetch } from "../notifications/fcm/googleOAuth";
import type { JwtSigner } from "../notifications/fcm/sign";
import type { TestOnlyWebPushFetch } from "../notifications/webpush/WebPushSender";
import { readRepairSnapshotSource, RepairSnapshotFence } from "../recovery/RepairSnapshotFence";
import type { EventBus } from "../core/bus";
import type { ConfigEvents, ConfigService } from "../config/ConfigService";
import { buildUrlPreviewOperations } from "../api/operations/urlPreviewOperations";
import type { MessageStateComposition } from "./composeMessageState";
import { createUrlPreviewProxy, type UrlPreviewProxy } from "../networking/urlPreviewProxy";

export interface BackendOperationCapabilityAvailability {
    rcsAvailable: boolean;
    zrokAvailable: boolean;
}

export interface BackendOperationRuntimeOptions {
    /** Created by backend.ts before message state, whose onCommitted callback emits through it. */
    authenticatedSockets: AuthenticatedSocketHub;
    backendLogging: Pick<BackendLoggingComposition, "activateRuntime">;
    /** The persistLogs setting at startup: whether bbd.log also keeps lines below warning level. */
    persistAllLogs: boolean;
    configStore: ConfigStore;
    configService: ConfigService;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    /** Stored password changes revoke sockets only when no fixed runtime password overrides them. */
    revokeSharedPasswordSocketsOnPasswordChange: boolean;
    notificationsConfig: NotificationsConfig;
    port: number;
    logger: Logger;
    firebaseSetupFetch: OAuthFetch | undefined;
    fcmFetch: FcmFetch | undefined;
    fcmSign: JwtSigner | undefined;
    webPushTestFetch: TestOnlyWebPushFetch | undefined;
    webPushTestResolver: OutboundResolver | undefined;
    urlPreviewProxy?: UrlPreviewProxy;
    applicationDatabaseConnection: ApplicationDatabaseConnection;
    deletionObservationStore: DeletionObservationStore;
    deletionObservationCoordinator: DeletionObservationCoordinator;
    messageState: MessageStateComposition;
    userDataDirectory: string;
    registerEagerResource: (resource: BackendCompositionResource) => void;
    logBuffer: LogBuffer;
    fileLogSink: FileLogSink;
    cloudflareDdnsFetch: DdnsFetch | undefined;
    access: Pick<BackendAccessComposition, "auth" | "downloadGrants" | "deviceCredentials">;
    readModel: BackendReadModelComposition;
    attachmentWrites: AttachmentWriteComposition;
    privateApi: PrivateApiRuntimeComposition;
    localRuntime: BackendLocalRuntimeComposition;
    version: OperationRegistryCompositionOptions["core"]["version"];
    capabilityMatrix: (
        availability: BackendOperationCapabilityAvailability
    ) => ReturnType<NonNullable<CoreOperationDeps["capabilityMatrix"]>>;
}

export interface BackendOperationRuntimeComposition {
    registry: OperationRegistry;
    /** Process-local dashboard alerts; later compositions raise them. */
    alerts: AlertsComposition;
    notifications: NotificationsComposition;
    webhooks: WebhookComposition;
    rcsCacheRuntime: RcsCacheComposition;
    rcsCache: RcsCacheComposition["cache"];
    errorReports: ErrorReportsComposition;
    rcsEnabled: () => boolean;
    rcsDataEnabled: () => boolean;
    rcsPhoneEpochGate: RcsPhoneEpochGate;
    rcsOutbound: RcsOutboundComposition;
    rcsSender: RcsOutboundComposition["sender"];
    emitRcsSendError: RcsOutboundComposition["emitSendError"];
    ddns: CloudflareDdnsComposition;
    urlPreview: UrlPreviewProxy;
    /** Attach the one process owner after its listener and admin surface are composed. */
    attachZrokAvailability(readAvailable: () => boolean): void;
}

/**
 * Compose, in this order: the password-change listener for the authenticated socket hub, runtime
 * logging, alerts, Notifications, Webhooks, the rcs.db cache, error reports, RCS sending, DDNS,
 * FaceTime, the device-credential operations, the repair fence, the URL preview proxy, and finally
 * the initial operation registry.
 */
export function composeBackendOperationRuntime(
    options: BackendOperationRuntimeOptions
): BackendOperationRuntimeComposition {
    const authenticatedSockets = options.authenticatedSockets;
    const emitToDeviceScopes = authenticatedSockets.emitToDeviceScopes;
    options.configBus.on("config-changed", changes => {
        if (options.revokeSharedPasswordSocketsOnPasswordChange && changes.some(change => change.key === "password")) {
            authenticatedSockets.disconnectSharedPasswordSockets();
        }
    });

    // Switch logging to its runtime mode. From now on, bbd.log also keeps lines below warning level
    // if the persistLogs setting was on when bbd started (a change saved while it runs applies at
    // its next start), and every line also goes to the onRendererLog callback, if set.
    options.backendLogging.activateRuntime(options.persistAllLogs);

    // The intentionally process-local dashboard alerts come before Notifications, which reports
    // refused push credentials to them.
    const alerts = composeAlerts({ emitToDashboard: authenticatedSockets.emitToDashboard, logger: options.logger });

    const notifications = composeNotifications({
        configStore: options.configStore,
        configService: options.configService,
        initialConfig: options.notificationsConfig,
        redirectUri: `http://127.0.0.1:${options.port}/oauth/callback`,
        emitToDashboard: authenticatedSockets.emitToDashboard,
        emitConfig: authenticatedSockets.emitToDashboard,
        logger: options.logger,
        firebaseSetupFetch: options.firebaseSetupFetch,
        fcmFetch: options.fcmFetch,
        fcmSign: options.fcmSign,
        readServerInstallationId: () => options.access.deviceCredentials.serverInstallationId(),
        reportPushCredentials: refused => alerts.reportPushCredentials(refused),
        webPushTestFetch: options.webPushTestFetch,
        webPushTestResolver: options.webPushTestResolver,
        readPushDeviceAuthority: scopes => options.access.deviceCredentials.pushDeviceAuthority(scopes)
    });

    const webhooks = composeWebhooks({
        connection: options.applicationDatabaseConnection,
        secretEnvelopeVault: options.configStore.secretEnvelopeVault,
        logger: options.logger,
        allow: isPublicHttpsUrl
    });

    // The RCS read path owns a dedicated rcs.db beside config.db. Register emergency cleanup
    // immediately after its eager open, before constructing any later capability.
    const rcsCacheRuntime = composeRcsCache({ directory: options.userDataDirectory });
    const rcsCache = rcsCacheRuntime.cache;
    const rcsPhoneEpochGate = new RcsPhoneEpochGate();
    options.registerEagerResource({
        name: rcsCacheRuntime.service.name,
        close: rcsCacheRuntime.close
    });

    // Categorized error-report diagnostics.
    const errorReports = composeErrorReports({
        directory: path.join(options.userDataDirectory, "error-reports"),
        logBuffer: options.logBuffer,
        fileLogSink: options.fileLogSink,
        isIngestionEnabled: () => Boolean(options.configStore.getConfig().errorLogIngestionEnabled)
    });

    // Keep this as a live gate: stored opt-in is re-read for every read/send/runtime decision.
    const rcsEnabled = (): boolean => Boolean(options.configStore.getConfig().rcsEnabled);
    const rcsDataEnabled = (): boolean => rcsEnabled() && rcsPhoneEpochGate.isReady();
    const rcsOutbound = composeRcsOutbound({
        enabled: rcsEnabled,
        identityReady: () => rcsPhoneEpochGate.isReady(),
        emitToPhones: (event, data) => emitToDeviceScopes(["messages:write"], event, data),
        webhook: webhooks.subscriber,
        notify: notifications.pushMessage,
        logger: options.logger
    });
    const rcsSender = rcsOutbound.sender;
    const emitRcsSendError = rcsOutbound.emitSendError;

    const ddns = composeCloudflareDdns({
        configStore: options.configStore,
        logger: options.logger,
        fetch: options.cloudflareDdnsFetch
    });
    const { privateApi, attachmentWrites } = options;
    const { sender } = privateApi;
    const { contacts, runtimeStatus, findMy, sendIdempotency } = options.localRuntime;
    const faceTime = composeFaceTime({
        linkCreator: privateApi.faceTimeLinkCreator,
        callStarter: privateApi.faceTimeCallStarter,
        callAnswerer: privateApi.faceTimeCallAnswerer,
        callLeaver: privateApi.faceTimeCallLeaver,
        idempotency: sendIdempotency
    });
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
            // True only when the shell passed a checked gator-video-poster to this run.
            supportsVideoPoster: readModel.attachmentReads.videoPosters !== undefined,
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
            supportsIMessageRestoredFeature: privateApi.supportsIMessageRestoredFeature,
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
        imessageAccount: { accountStatus: privateApi.imessageAccountStatus },
        imessageAlias: { aliasChanger: privateApi.imessageAliasChanger },
        contactOperations: contacts.operations,
        faceTimeOperations: faceTime.operations,
        findMyOperations: findMy.operations
    });

    return {
        registry,
        alerts,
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
