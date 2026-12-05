import path from "node:path";
import { composeMessageState } from "./bootstrap/composeMessageState";
import type { DaemonStartupPart } from "@bluebubbles/admin-contract";
import type { AdminCapabilityDeploymentMode } from "@bluebubbles/admin-contract/capabilities";

import type { Daemon } from "./bootstrap/daemon";
import { BackendStartupError } from "./bootstrap/startupFailure";
import type { BackendRendererLogEntry } from "./bootstrap/composeBackendLogging";
import { composeBackendAccess } from "./bootstrap/composeBackendAccess";
import { composeBackendApiRuntime } from "./bootstrap/composeBackendApiRuntime";
import { composeBackendBackgroundRuntime } from "./bootstrap/composeBackendBackgroundRuntime";
import { composeBackendDaemon } from "./bootstrap/composeBackendDaemon";
import { composeBackendDomainWorkflows } from "./bootstrap/composeBackendDomainWorkflows";
import { composeBackendFoundation } from "./bootstrap/composeBackendFoundation";
import { composeBackendLocalRuntime } from "./bootstrap/composeBackendLocalRuntime";
import { composeBackendOperationRuntime } from "./bootstrap/composeBackendOperationRuntime";
import { composeRcsMedia } from "./rcs/composeRcsMedia";
import { composeRcsSidecar } from "./rcs/composeRcsSidecar";
import { composeBackendReadModel } from "./bootstrap/composeBackendReadModel";
import { composeBackendRemoteAccess } from "./bootstrap/composeBackendRemoteAccess";
import { composeAttachmentWrites } from "./api/composeAttachmentWrites";
import { DEFAULT_UPLOAD_TIMEOUT_MS } from "./api/uploadStaging";
import { composePrivateApiRuntime } from "./private-api/composePrivateApiRuntime";
import type { Logger } from "./core/logger";
import type { LogBuffer } from "./core/logBuffer";
import type { SecretStore } from "./data/config-db/SecretStore";
import { DeletionObservationStore } from "./data/config-db/DeletionObservationStore";
import { DeletionObservationCoordinator } from "./data/imessage/DeletionObservationCoordinator";
import { isExactIMessageChat } from "./data/imessage/exactIMessageChat";
import type { AutoStartRuntimeReconciler } from "./api/operations/runtimeStatusOperations";
import type { OperationRegistry } from "./api/registry";
import type { ShellSettings } from "./host-platform/shellSettings";
import type { BackupExcluder } from "./host-platform/backupExclusion";
import type { ContactsPermissions, ContactsSource } from "./contacts/composeContacts";
import { type FindMyKeyImporter, type FindMyKeyStatusReader } from "./api/operations/findmyOperations";
import type { DdnsFetch } from "./networking/CloudflareDdns";
import type { TlsRuntimeStatus } from "./networking/TlsListenerService";
import { RCS_MEDIA_SEND_TIMEOUT_MS } from "./rcs/RcsSender";
import type { TestOnlyWebPushFetch } from "./notifications/webpush/WebPushSender";
import type { FcmFetch } from "./notifications/FcmProvider";
import type { OAuthFetch } from "./notifications/fcm/googleOAuth";
import type { JwtSigner } from "./notifications/fcm/sign";
import type { OutboundResolver } from "./networking/outboundRequest";
import { buildAdminCapabilityMatrix } from "./api/capabilityMatrix";
import { composeAuthenticatedSocketHub } from "./api/composeAuthenticatedSocketHub";
import { composeBackendAlerts, parseNativeIntegrityRejections } from "./bootstrap/composeBackendAlerts";
import { stopBackendExternalAdmission } from "./bootstrap/stopBackendExternalAdmission";
import type { UrlPreviewProxy } from "./networking/urlPreviewProxy";
import type { AppleScriptRunner } from "./messaging/appleScriptFallback";
import type { FindMyRunner } from "./findmy/FindMyLauncher";

// Reported to clients via GET /api/v1/server/info (the app's "Server version" row) and
// GET /admin/status. Injected at bundle time by esbuild (scripts/build.mjs) from the root
// package.json version, so it tracks each release instead of a frozen literal. Under tsx
// (dev / tests) the define isn't applied and process.env.BBD_VERSION is unset → "dev".
export const BBD_VERSION = process.env.BBD_VERSION ?? "dev";
export { isLanProxyMode } from "./bootstrap/composeBackendAccess";

// Keep every JSON request small, including the legacy base64 attachment operation. Large files must
// use the streamed multipart route; parsing a 100 MiB JSON exception before handler admission made
// concurrent authenticated requests capable of exhausting the daemon's memory.
const API_BODY_LIMIT = 1 * 1024 * 1024;

// One source for the streamed-upload deadline (60 minutes): the staging code sizes its slot expiry
// and its post-hand-off sweep age from this same constant, so the two can never drift apart.
const ATTACHMENT_UPLOAD_TIMEOUT_MS = DEFAULT_UPLOAD_TIMEOUT_MS;
const ATTACHMENT_UPLOAD_CONCURRENCY = 2;
// Keep every listener finite without racing the 60-minute streamed-upload deadline. The socket
// timeout is an inactivity budget (active uploads reset it); requestTimeout is the whole body
// receipt budget and stays one minute beyond the route's own timeout so the route can return 503.
const API_SERVER_TIMEOUTS = {
    connectionTimeout: 15 * 60 * 1000,
    requestTimeout: ATTACHMENT_UPLOAD_TIMEOUT_MS + 60 * 1000,
    keepAliveTimeout: 60 * 1000
} as const;

/** Closed renderer-facing shape for one already-sanitized daemon log entry. */
export type RendererLogEntry = BackendRendererLogEntry;

export interface BackendOptions {
    /** How this daemon was launched; the Electron parent supplies packaged versus development. */
    deploymentMode?: AdminCapabilityDeploymentMode;
    /** Where the writable state lives (config.db, cursor.json, sockets). Defaults to the headless path. */
    userDataPath?: string;
    /** The Messages container directory; chat.db and its watcher live under here. */
    messagesDir?: string;
    /** Override the read-only chat.db path (defaults to <messagesDir>/chat.db). */
    chatDbPath?: string;
    /** Listen port (defaults to the stored config's socketPort). */
    port?: number;
    /** Scheduler polling cadence; defaults to 15 seconds. Injectable for deterministic smoke tests. */
    schedulerIntervalMs?: number;
    /**
     * How often Message Backup checks whether a scheduled run is due; defaults to one minute. The E2E
     * daemon makes it long so no scheduled run can start during a test. Keep it at or below
     * 2,147,483,647 ms: Node runs a longer interval every millisecond instead.
     */
    messageBackupTickIntervalMs?: number;
    /** Shared scheduled-message clock for API validation, audit timestamps, and dispatch; defaults to `Date.now`. */
    scheduledMessageNow?: () => number;
    /**
     * Test-only capture of the composed Scheduler's manual tick. The callback must retain, not invoke,
     * the trigger until `startBbdBackend()` resolves. Production callers omit this seam.
     */
    captureScheduledMessageTick?: (tick: () => Promise<number>) => void;
    /**
     * Test-only: receive the live operation registry so a test can check what this daemon serves.
     * The callback must only keep the reference. Production callers omit this seam.
     */
    captureOperationRegistry?: (registry: OperationRegistry) => void;
    /** Contacts adapter (production defaults to the native macOS address book source). */
    contactsSource?: ContactsSource;
    /** Host-permission adapter (production defaults to the native macOS permission source). */
    permissions?: ContactsPermissions;
    /** Auth password (defaults to the stored config's password). */
    password?: string;
    /** Secret backend (production defaults to the macOS login Keychain). */
    secretStore?: SecretStore;
    /**
     * Trusted process-owned FCM HTTP transport. Production uses global fetch; this seam lets an
     * embedder or smoke test replace Google traffic without changing runtime configuration.
     */
    fcmFetch?: FcmFetch;
    /** Trusted process-owned FCM JWT signer. Production uses the node-crypto RS256 signer. */
    fcmSign?: JwtSigner;
    /**
     * Trusted process-owned Google transport for automatic Firebase provisioning. Production uses
     * global fetch; this seam lets an embedder or smoke test keep provider traffic fully local.
     */
    firebaseSetupFetch?: OAuthFetch;
    /**
     * Paired test-only Web Push request and DNS adapters. Production omission keeps the pinned
     * HTTPS transport and system resolver; typed test callers replace both halves together.
     */
    webPushTestAdapter?: Readonly<{
        fetch: TestOnlyWebPushFetch;
        resolver: OutboundResolver;
    }>;
    /**
     * Test-owned URL preview proxy. Production callers omit this and receive the hardened real
     * network implementation; isolated device fixtures may inject deterministic DNS/HTTP outcomes.
     */
    urlPreviewProxy?: UrlPreviewProxy;
    /**
     * Test-owned AppleScript runner shared by messaging and Message Backup. Production callers
     * omit this and receive the pinned macOS runner; isolated hosts inject a fail-closed runner.
     */
    appleScriptRunner?: AppleScriptRunner;
    /** Test-owned native Find My launcher; isolated hosts inject a fail-closed runner. */
    findMyRunner?: FindMyRunner;
    /** All-or-nothing Find My cache-path override for isolated hosts. */
    findMyCachePaths?: import("./findmy/composeFindMy").FindMyCompositionOptions["cachePaths"];
    /** Trusted process-owned public-IP/Cloudflare transport; tests inject a fully local fake. */
    cloudflareDdnsFetch?: DdnsFetch;
    /**
     * Per-boot secret reserved for the Electron main process's privileged bridge. It grants
     * password-free local-admin access through `x-bbd-local-auth`; renderer JavaScript must never
     * receive it. Undefined in headless runs, where password-auth traffic remains untrusted and
     * no local-admin bridge exists.
     */
    localAuthToken?: string;
    /**
     * Per-boot, non-admin renderer session. Electron injects `x-bbd-ui-session` at the network
     * boundary; the token is accepted only on the primary listener from a raw loopback peer and
     * always authenticates with `trusted:false`.
     */
    uiSessionToken?: string;
    /**
     * Bind the plain-HTTP listener to all interfaces (`0.0.0.0`) instead of loopback.
     * Default is `127.0.0.1` (audit S4): plain HTTP must not be reachable off-host —
     * remote clients use the TLS listener or an external reverse proxy. Opt in only for
     * a trusted LAN with no untrusted hosts.
     */
    bindAll?: boolean;
    /**
     * Trusted process-owned home root used only to derive Messages/FaceTime helper container paths.
     * Production omits this and uses `os.homedir()`; isolated hosts may supply an owned temp root.
     */
    privateApiHomeDir?: string;
    /** Exact Messages helper path/hash admitted by the Electron parent's native manifest gate. */
    verifiedMessagesHelper?: import("./private-api/composePrivateApiRuntime").VerifiedMessagesHelper;
    /** Exact narrow FaceTime helper path/hash admitted by a distinct future Electron manifest gate. */
    verifiedFaceTimeNarrowHelper?: import("./private-api/composePrivateApiRuntime").VerifiedFaceTimeNarrowHelper;
    /** Path to the bundled zrok v2 binary (the shell passes the stable packaged location). */
    zrokBinPath?: string;
    /**
     * Path to the bundled gator-video-poster program, which the Electron shell checked against its
     * native manifest. Absent means no video previews.
     */
    videoPosterBinPath?: string;
    /** Resolve the LAN address used by the explicit LAN transition; injectable for tests/E2E. */
    getLanIpv4?: () => string | null;
    /** Read bounded Find My key presence/validity without exposing key bytes or paths. */
    findMyKeyStatusReader?: FindMyKeyStatusReader;
    /** Import Find My keys; injectable so backend tests never touch a real key directory. */
    findMyKeyImporter?: FindMyKeyImporter;
    /** Root logger (defaults to a console logger). */
    logger?: Logger;
    /**
     * Bounded log buffer shared by the durable sink, local clear operation, and optional closed
     * renderer callback. Pass the SAME buffer whose sink is wired into `logger` (see
     * {@link composeBackendFoundation}) so each sanitized entry follows that one owned path.
     * Defaults to a fresh buffer wired into the default console logger.
     */
    logBuffer?: LogBuffer;
    /** Forward each sanitized runtime log entry to the Electron parent using a closed safe shape. */
    onRendererLog?: (entry: RendererLogEntry) => void;
    /** If set, the built UI bundle at this directory is served at `/` (SPA). */
    serveUiFrom?: string;
    /**
     * Where the rolling on-disk log file is written. Warnings and above are always persisted;
     * `persistLogs` includes lower levels. The shell passes `app.getPath("logs")`, the SAME folder
     * the dashboard's "Open Log Location" button opens. Falls back to `<userDataPath>/logs` for
     * headless/dev runs.
     */
    logsDir?: string;
    /**
     * Applies Time Machine exclusions to the complete sensitive-root inventory. There is no
     * default: embedders and tests stay side-effect-free unless a production entrypoint explicitly
     * supplies the macOS implementation.
     */
    backupExcluder?: BackupExcluder;
    /**
     * Reconcile the app's per-user login item. Production defaults to the real LaunchAgent-backed
     * service; isolated hosts inject a fake so boot reconciliation cannot touch the host account.
     */
    autoStartReconciler?: AutoStartRuntimeReconciler;
    /**
     * Called when a shell-only setting (currently "Hide Dock Icon") changes at runtime, so the
     * Electron shell can apply it live (show/hide the Dock) instead of only at the next launch. The
     * shell reads the initial values from {@link RunningBackend.shellSettings}; this keeps it in
     * sync afterwards. Optional — headless runs (no shell) leave it unset.
     */
    onShellSettingsChanged?: (settings: ShellSettings) => void;
}

export interface RunningBackend {
    daemon: Daemon;
    port: number;
    /** Actual built-in HTTPS listener state, kept separate from desired TLS configuration. */
    tlsStatus: TlsRuntimeStatus;
    /** Config the Electron shell applies (dock/window/OS behaviors the daemon can't). */
    shellSettings: ShellSettings;
    stop(): Promise<void>;
    /** Reject unless every admission, drain, service, and owned child stops cleanly. */
    stopStrict(): Promise<void>;
}

/**
 * Boots the full bbd backend and returns a handle. This is the embeddable entry the
 * Electron shell forks (via {@link file://./daemon-entry.ts}) and the headless
 * {@link file://./main.ts} both call — everything is injectable so the Electron host
 * can supply `app.getPath("userData")` and serve the bundled UI, while headless runs
 * fall back to sensible defaults.
 */
export async function startBbdBackend(options: BackendOptions = {}): Promise<RunningBackend> {
    // progress remembers which part of startup was running, so a failure can name it without
    // copying error text. composeAndStartBackend runs synchronously up to its first await, so the
    // option snapshots at its top are still taken before the caller gets control back.
    const progress: { part: DaemonStartupPart } = { part: "data-folders" };
    try {
        return await composeAndStartBackend(options, progress);
    } catch (error) {
        throw new BackendStartupError(progress.part, error);
    }
}

async function composeAndStartBackend(
    options: BackendOptions,
    progress: { part: DaemonStartupPart }
): Promise<RunningBackend> {
    // A test harness can retain one exact composed Scheduler trigger. Snapshot the setter before
    // the first await so later caller mutation cannot replace its generation owner during boot.
    const captureScheduledMessageTick = options.captureScheduledMessageTick;
    // Snapshot the test-only registry capture before the first await for the same reason.
    const captureOperationRegistry = options.captureOperationRegistry;
    // Capture the paired test adapter before the first await so later caller mutation cannot split
    // request transport from the resolver that bounds it. Production omits the pair entirely.
    const webPushTestAdapter = options.webPushTestAdapter;
    const webPushTestFetch = webPushTestAdapter?.fetch;
    const webPushTestResolver = webPushTestAdapter?.resolver;
    // Compose logging, owned paths, optional backup exclusion, application config, and the initial
    // rollback owner in their exact pre-runtime order.
    const foundationPreparation = composeBackendFoundation({ runtimeOptions: options });
    if (options.backupExcluder) {
        await foundationPreparation.runBackupExclusion();
    }
    progress.part = "settings";
    const applicationConfig = await foundationPreparation.composeApplicationConfig();
    const foundation = foundationPreparation.complete(applicationConfig);
    const {
        backendLogging,
        logBuffer,
        logger,
        frameworkErrors,
        environment,
        fileLog,
        applicationDatabaseConnection,
        configStore,
        configBus,
        configService,
        compositionGuard
    } = foundation;
    const {
        host,
        userDataPath,
        messagesDir,
        chatDbPath,
        messagesContainer,
        facetimeContainer,
        attachmentStagingDir,
        findMyKeysDirectory,
        privateTemporaryDirectory
    } = environment;
    let stopComposedBackend: (() => Promise<void>) | undefined;
    try {
        const access = composeBackendAccess({
            runtimeOptions: options,
            configStore,
            configBus,
            logger,
            applicationDatabaseConnection
        });
        const { config, port, auth, downloadGrants, bindHost } = access;

        progress.part = "messages-database";
        // Read-only chat.db owner and its immediate borrowed read-model consumers (Phase 3).
        const readModel = composeBackendReadModel({
            databasePath: chatDbPath,
            messagesDirectory: messagesDir,
            userDataDirectory: userDataPath,
            privateTemporaryDirectory,
            videoPosterBinPath: options.videoPosterBinPath,
            logger,
            registerEagerResource: resource => compositionGuard.register(resource),
            // Live read: toggling the setting changes the next query, no restart.
            exposeAppleScreening: () => configStore.getConfig().exposeAppleScreening === true
        });
        const {
            unavailable: readPathDegraded,
            chatReader,
            handleReader,
            attachmentReader,
            messageReader,
            deletedMessageReader,
            chatDatabase,
            attachmentReads,
            chatBackgrounds
        } = readModel;

        progress.part = "helper";
        // Write path (Phase 5): attachment staging, the AppleScript fallback, a disconnected broad
        // mutation transport, and one admitted Messages helper whose narrow commands are listed in
        // HELPER_ACTIONS_BY_ROLE (PrivateApiTransport.ts). Only Electron can hand off the exact manifest-
        // verified artifact; rich sends, broad helper events, Find My, iCloud, FaceTime, and broad
        // reinjection remain disconnected. Typing events reach the app only through their own narrow filter.
        // One gate is shared by legacy JSON attachments, multipart uploads, group photos and every
        // listener; it counts slots, bytes and objects in this process's memory.
        // Compose attachment staging first: the Private API sender borrows its exact stager.
        const attachmentWrites = composeAttachmentWrites({
            stagingDirectory: attachmentStagingDir,
            uploadConcurrency: ATTACHMENT_UPLOAD_CONCURRENCY,
            uploadTimeoutMs: ATTACHMENT_UPLOAD_TIMEOUT_MS,
            logger
        });
        const privateApi = composePrivateApiRuntime({
            messagesContainer,
            faceTimeContainer: facetimeContainer,
            privateApiOwnershipReceiptRoot: path.join(userDataPath, "private-api-ownership"),
            verifiedMessagesHelper: options.verifiedMessagesHelper,
            verifiedFaceTimeNarrowHelper: options.verifiedFaceTimeNarrowHelper,
            // FaceTime has no admitted artifact or authenticated role transport. Keep the new plain-link
            // source slice inert until its separate native review and packaging work is complete.
            enableFaceTimeLinkCreation: false,
            // Call start shares only the authenticated narrow FaceTime transport, with an independent
            // source gate. No FaceTime helper artifact is admitted in production yet.
            enableFaceTimeCallStart: false,
            // Answer and leave use separate fixed commands but helper lineage 693647 can report only
            // outcome-unknown after dispatch. Keep both source gates false in production.
            enableFaceTimeCallAnswer: false,
            enableFaceTimeCallLeave: false,
            // FP-006 owner switch, read live. It does nothing unless the admitted helper is a listed
            // FP-006 build (none is listed until the owner signs and pins it).
            imessageRestoredFeaturesEnabled: () => Boolean(configService.get().imessageRestoredFeaturesEnabled),
            // M1: every group command must name a chat.db-proved iMessage group (read-only lookups).
            imessageGroupTargetReader: chatReader,
            attachmentStagingDirectory: attachmentStagingDir,
            attachmentStager: attachmentWrites.stager,
            appleScriptRunner: options.appleScriptRunner,
            logger
        });
        const { sender } = privateApi;
        progress.part = "send-history";
        // Compose local shell settings, durable send reservations, Contacts, runtime status and Find My
        // in their exact post-Private-API order.
        const localRuntime = composeBackendLocalRuntime({
            configStore,
            configBus,
            // A function on purpose: read on every hideDockIcon change, not once here.
            readShellSettingsChanged: () => options.onShellSettingsChanged,
            sendIdempotencyDirectory: userDataPath,
            sendIdempotencyTtlMs: RCS_MEDIA_SEND_TIMEOUT_MS + 3 * 60_000,
            registerEagerResource: resource => compositionGuard.register(resource),
            privateApi,
            chatReader,
            logger,
            findMyKeysDirectory,
            privateTemporaryDirectory,
            contactsSource: options.contactsSource,
            contactsPermissions: options.permissions,
            findMyKeyStatusReader: options.findMyKeyStatusReader,
            findMyKeyImporter: options.findMyKeyImporter,
            findMyRunner: options.findMyRunner,
            findMyCachePaths: options.findMyCachePaths
        });
        const { shellSettings, sendIdempotencyRuntime, sendIdempotency, scheduledSendIdempotency, contacts, findMy } =
            localRuntime;
        progress.part = "message-sync";
        const deletionObservationStore = new DeletionObservationStore(applicationDatabaseConnection);
        deletionObservationStore.startRuntimeEpoch();
        const deletionObservationCoordinator = new DeletionObservationCoordinator(
            deletedMessageReader,
            deletionObservationStore
        );
        // Creating the socket hub only builds an object; listeners attach their Socket.IO servers to it
        // later. It comes before message state because the onCommitted callback below emits through it.
        const authenticatedSockets = composeAuthenticatedSocketHub();
        const emitToDeviceScopes = authenticatedSockets.emitToDeviceScopes;
        const messageState = composeMessageState({
            connection: applicationDatabaseConnection,
            chatDatabase: readModel.chatDatabase,
            userDataDirectory: userDataPath,
            // Observation begins after composition. Socket emission reduces latency; the durable
            // journal owns replay if no client is connected or the process stops before emission.
            onCommitted: events => {
                for (const event of events) emitToDeviceScopes(["messages:read"], "message-state-changed", event);
            }
        });
        progress.part = "notifications";
        // Compose the password-change listener, runtime logging, Notifications, Webhooks, the capability
        // owners that depend on them, and the initial operation surface, in their exact registration order.
        const operationRuntime = composeBackendOperationRuntime({
            authenticatedSockets,
            backendLogging,
            persistAllLogs: Boolean(config.persistLogs),
            configStore,
            configService,
            configBus,
            revokeSharedPasswordSocketsOnPasswordChange: options.password === undefined,
            notificationsConfig: config.notifications,
            port,
            logger,
            firebaseSetupFetch: options.firebaseSetupFetch,
            fcmFetch: options.fcmFetch,
            fcmSign: options.fcmSign,
            webPushTestFetch,
            webPushTestResolver,
            urlPreviewProxy: options.urlPreviewProxy,
            applicationDatabaseConnection,
            deletionObservationStore,
            deletionObservationCoordinator,
            messageState,
            userDataDirectory: userDataPath,
            registerEagerResource: resource => compositionGuard.register(resource),
            logBuffer,
            fileLogSink: fileLog,
            cloudflareDdnsFetch: options.cloudflareDdnsFetch,
            access,
            readModel,
            attachmentWrites,
            privateApi,
            localRuntime,
            version: BBD_VERSION,
            capabilityMatrix: availability =>
                buildAdminCapabilityMatrix({
                    platform: process.platform,
                    architecture: process.arch,
                    deploymentMode: options.deploymentMode ?? "headless",
                    primaryListener: bindHost === "127.0.0.1" ? "loopback" : "all_interfaces",
                    localAdminAvailable: Boolean(options.localAuthToken),
                    readPathAvailable: !readPathDegraded,
                    // Static product policy: the opaque helper is retired and cannot be promoted at runtime.
                    privateApiAvailable: false,
                    rcsAvailable: availability.rcsAvailable,
                    zrokAvailable: availability.zrokAvailable,
                    autoStartAvailable: Boolean(process.env.BBD_APP_EXE)
                })
        });
        const {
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
        } = operationRuntime;
        // Later composition steps keep adding to this same registry, so a test that reads it after
        // boot sees every operation the daemon serves.
        captureOperationRegistry?.(registry);

        progress.part = "scheduled-messages";
        const domainWorkflows = composeBackendDomainWorkflows({
            registry,
            connection: applicationDatabaseConnection,
            sender,
            logger,
            scheduledSendIdempotency,
            scheduledAttachmentStager: attachmentWrites.stager,
            isExistingOneToOneIMessageChat: guid => isExactIMessageChat(chatReader.getChatByGuid(guid), guid, "direct"),
            supportsNarrowPdf: privateApi.supportsIMessagePdfAttachmentUpload,
            supportsNarrowCaption: privateApi.supportsIMessageAttachmentCaptionUpload,
            emitToDashboard: authenticatedSockets.emitToDashboard,
            emitToDeviceScopes,
            scheduledMessageNow: options.scheduledMessageNow,
            schedulerIntervalMs: options.schedulerIntervalMs,
            attachScheduledMessageRevoker: revoke => compositionGuard.attachScheduledMessageRevoker(revoke),
            captureScheduledMessageTick,
            chatReader,
            handleReader,
            attachmentReader,
            webhooks,
            notifications,
            errorReports,
            configStore,
            chatDbPath,
            messagesDirectory: messagesDir,
            userDataDirectory: userDataPath,
            appleScriptRunner: options.appleScriptRunner,
            messageBackupTickIntervalMs: options.messageBackupTickIntervalMs,
            imessageTypingEvents: privateApi.imessageTypingEvents
        });
        const { scheduledMessages, messageFanout, domainBus, backups, helperEvents } = domainWorkflows;

        // Dashboard alerts for silent failures (the Messages helper staying disconnected, chat.db
        // getting no new message for a day), for Apple deregistering an iMessage address, and for a
        // bundled native payload the Electron shell refused to hand over: BBD_NATIVE_INTEGRITY_REJECTED
        // names it (names and codes only); without the alert, only the shell's startup log would know.
        const backendAlerts = composeBackendAlerts({
            alerts,
            privateApi,
            domainBus,
            emitToDeviceScopes,
            notifications,
            nativeIntegrityRejections: parseNativeIntegrityRejections(process.env.BBD_NATIVE_INTEGRITY_REJECTED),
            logger
        });

        progress.part = "runtime-setup";
        // Own the dedicated loopback target, Zrok control plane, and its admin operations in their
        // established order; shared routes and Daemon health are still attached later.
        const deploymentMode = options.deploymentMode ?? "headless";
        const remoteAccess = composeBackendRemoteAccess({
            bodyLimit: API_BODY_LIMIT,
            ...API_SERVER_TIMEOUTS,
            frameworkErrors,
            registry,
            auth,
            sockets: authenticatedSockets,
            logger,
            // A packaged/development Electron child may use only the shell-verified bundled binary.
            // Standalone headless operators use zrok v2's upstream executable name from PATH.
            zrokBinPath: options.zrokBinPath ?? (deploymentMode === "headless" ? "zrok2" : ""),
            configStore,
            configService,
            emitToPhones: (event, data) => emitToDeviceScopes(["server:read"], event, data),
            emitConfig: authenticatedSockets.emitToDashboard,
            pushNewServer: notifications.pushNewServer,
            getLanIpv4: options.getLanIpv4,
            webPushMutations: notifications.webPushMutations,
            fcmFirebaseMutations: notifications.fcmFirebaseMutations,
            cloudflareDdns: ddns.client,
            sendLedger: sendIdempotencyRuntime.sendLedger,
            version: BBD_VERSION
        });
        const { tunnelApi, zrok, adminOperations } = remoteAccess;
        attachZrokAvailability(zrok.isAvailable);

        // RCS bridge sidecar (Google Messages web-pairing). Supervised child, modeled on zrok:
        // the reviewed ARM64 `gator-rcs` binary is passed via BBD_RCS_BIN (like BBD_ZROK_BIN). Wrapper
        // commands such as `go run` are deliberately not used because their grandchild cannot be
        // covered by the privacy-shutdown process receipt. The AuthData session lives beside config.db
        // (NOT in the repo). Only constructed here; it is
        // gated on config `rcsEnabled` (start() is a no-op when disabled) and inserted into the
        // services array below. Later prompts reach the sidecar's HTTP API via `rcsSidecar.port` /
        // `rcsSidecar.secret` / `rcsSidecar.baseUrl()`.
        const rcsSidecar = composeRcsSidecar({
            binPath: process.env.BBD_RCS_BIN || undefined,
            port: Number(process.env.BBD_RCS_PORT) || undefined,
            sessionFile: path.join(userDataPath, "rcs-session.json"),
            configStore,
            configBus,
            pushBridgeAlert: notifications.pushBridgeAlert,
            logger
        });
        // RCS sending was composed above, before the sidecar existed, so it gets the sidecar here.
        rcsOutbound.attachSidecar(rcsSidecar);
        // One decrypted-media cache shared by RCS downloads, ingestion, controls and retention.
        const rcsMedia = composeRcsMedia({
            cache: rcsCache,
            sidecar: rcsSidecar,
            enabled: rcsDataEnabled,
            currentProviderEpoch: () => rcsPhoneEpochGate.currentProviderEpoch(),
            cacheDir: path.join(userDataPath, "cache", "rcs-media"),
            logger
        });
        registry.registerAll(rcsMedia.operations);

        // Compose the remaining non-HTTP supervised runtimes after the sidecar and before API routes,
        // retaining System -> RCS control registration -> iMessage read-path order.
        const backgroundRuntime = composeBackendBackgroundRuntime({
            registry,
            configStore,
            configBus,
            logger,
            programPath: process.env.BBD_APP_EXE || undefined,
            autoStartReconciler: options.autoStartReconciler,
            rcsSidecar,
            rcsEnabled,
            rcsPhoneEpochGate,
            rcsCache,
            rcsMedia,
            emitToPhones: (event, data) => emitToDeviceScopes(["messages:read"], event, data),
            webhook: webhooks.subscriber,
            notifications,
            helperEvents,
            emitRcsSendError,
            releaseFailedRcsAttempt: (tempGuid, attemptGuid) =>
                sendIdempotency.releaseFailedAttempt(tempGuid, attemptGuid),
            reconcileEnabled: () => Boolean(configService.get().rcsReconcileEnabled),
            discoveryMinutes: () => Number(configService.get().rcsDiscoveryMinutes ?? 5),
            reportRcsSync: ok => alerts.reportRcsSync(ok),
            userDataDirectory: userDataPath,
            privateTemporaryDirectory,
            chatDatabaseUnavailable: readPathDegraded,
            messagesDirectory: messagesDir,
            messageReader,
            deletedMessageReader,
            readObservedDeletions: cursor => deletionObservationCoordinator.readSince(cursor),
            observeMessageState: messageState.supported ? messageState.observe : undefined,
            domainBus
        });
        const { systemRuntime, rcsControlRuntime, readPath } = backgroundRuntime;

        // Shared route policy, tunnel attachment, and primary/TLS listener composition retain one
        // exact registry/auth/socket authority behind an ordered API runtime parent.
        const apiRuntime = composeBackendApiRuntime({
            registry,
            logger,
            auth,
            downloadGrants: downloadGrants.grants,
            attachmentReads,
            attachmentWrites,
            attachmentWriteOptions: {
                sender,
                groupPhoto: privateApi.imessageGroupPhotoSender,
                acceptsAnyGroupPrefix: () => privateApi.imessageRestoredFeatures.acceptsAnyGroupPrefix(),
                chatReader,
                isExistingOneToOneIMessageChat: guid =>
                    isExactIMessageChat(chatReader.getChatByGuid(guid), guid, "direct"),
                allowNarrowIMessagePdf: privateApi.supportsIMessagePdfAttachmentUpload,
                allowNarrowIMessageCaption: privateApi.supportsIMessageAttachmentCaptionUpload,
                rcsSender,
                rcsActive: rcsOutbound.isActive,
                rcsReady: rcsOutbound.isReady,
                rcsProviderEpoch: () => rcsPhoneEpochGate.currentProviderEpoch(),
                onRcsSendError: emitRcsSendError,
                mintRcsTmpId: input => rcsCache.mintOutboundTmpId(input),
                rcsCopyStored: tmpId => rcsCache.outboundCopyStored(tmpId),
                // Share the send ops' dedup cache: the app retries uploads under the same tempGuid,
                // and an ack-lost retry must replay the first dispatch, not re-send the picture.
                idempotency: sendIdempotency
            },
            rcsMedia,
            contacts,
            chatBackgrounds,
            firebaseSetup: notifications.firebaseSetup,
            version: BBD_VERSION,
            // A function on purpose: read when the primary listener starts and mounts its routes.
            readStaticUiDirectory: () => options.serveUiFrom,
            tunnelApi,
            port,
            host: bindHost,
            bodyLimit: API_BODY_LIMIT,
            ...API_SERVER_TIMEOUTS,
            frameworkErrors,
            sockets: authenticatedSockets,
            userDataDirectory: userDataPath,
            privateTemporaryDirectory,
            configStore,
            configService,
            emitConfig: authenticatedSockets.emitToDashboard
        });
        const { primaryHttp, tls } = apiRuntime;
        const httpService = primaryHttp.service;

        progress.part = "services";
        const backendDaemon = composeBackendDaemon({
            // The tunnel API service is ordered BEFORE Zrok so its loopback port is bound when Zrok
            // reads `backendTarget` from settings (audit F17).
            services: [
                // Opened eagerly so config can drive composition, then explicitly supervised first so
                // every listener/worker/store stops before the sole config.db connection closes.
                applicationConfig.databaseService,
                // These separately scoped databases also open eagerly. Keeping their owners before all
                // HTTP/listener/timer consumers makes reverse shutdown close each handle only after its
                // final consumer has quiesced, while config.db remains the last database to close.
                chatDatabase.service,
                rcsCacheRuntime.service,
                notifications.services.warmup,
                // Starts first/stops last so listeners are closed before the in-memory signing key is
                // erased; no new scoped read can race orderly shutdown.
                downloadGrants.service,
                // Starts before HTTP so crash leftovers are reclaimed before new uploads; reverse-order
                // shutdown stops all listeners before the cleanup timers are joined.
                attachmentWrites.sweeperService,
                errorReports.service,
                sendIdempotencyRuntime.service,
                // These outbound owners start before every HTTP/socket/helper/domain producer and stop
                // after they and the domain-bus drain quiesce. applicationDatabase remains alive for
                // the webhook store.
                webhooks.service,
                notifications.services.webPushTransport,
                privateApi.services.messagesTransport,
                privateApi.services.faceTimeNarrowTransport,
                privateApi.services.injector,
                // Reverse shutdown closes HTTP/socket callback admission first, then aborts and drains
                // accepted Firebase provisioning while config.db is still available for an entered save.
                notifications.firebaseSetup,
                // Start host-setting writers before their HTTP controls; reverse shutdown closes every
                // listener before draining Auto Start plist writes and releasing Keep Awake.
                systemRuntime.autoStart.service,
                systemRuntime.keepAwake.service,
                // Start the directly owned RCS child and media owners before HTTP can admit a lazy
                // media read. Reverse shutdown closes producers/retention first, joins every media
                // fetch/write, and only then terminates the sidecar dependency.
                rcsSidecar,
                rcsMedia.service,
                // The daemon-wide admission barrier aborts this owner before listener drain begins.
                // Its repeated reverse-order stop remains harmless and joins no new work.
                urlPreview.service,
                httpService,
                // Keep general HTTP available, but verify or scrub the persisted phone namespace
                // before any RCS listener, reconciliation, or sender producer starts. Failure leaves
                // only the RCS data gate closed; the periodic reconciler retries after startup.
                rcsControlRuntime.services.identityBootstrap,
                rcsMedia.retentionService,
                tls.service,
                tunnelApi.service,
                scheduledMessages.service,
                backups.service,
                // Reverse stop: read-path and later producers quiesce first, then accepted fanout is
                // drained before the earlier HTTP/socket and persistence-dependent services close.
                messageFanout.drainService,
                readPath.service,
                // A timer over in-memory state only; it stops before everything it reads.
                backendAlerts.monitorService,
                ddns.service,
                findMy.service,
                zrok.service,
                // The listener is ordered after its already-started sidecar/media dependencies;
                // its start() returns immediately and the read loop reconnects until /events answers.
                rcsControlRuntime.services.listener,
                // The reconciler starts after the listener. Its timer starts unconditionally but every
                // tick returns immediately unless BOTH rcsEnabled and rcsReconcileEnabled (default
                // false) are on, so starting it here costs nothing until the flag is flipped — which is
                // what makes the flag a live on/off switch rather than a redeploy.
                rcsControlRuntime.services.reconciler,
                // Outbound action admission starts after its sidecar and read-side dependencies.
                // Each request carries the sidecar child generation it was issued for, so the
                // control plane needs no pause or resume of the sender around unpair.
                rcsSender,
                // Pairing, unpairing, status, and Firefox refresh admission starts only after every
                // borrowed RCS dependency. Reverse stop ends the scheduled refresh first, then
                // closes and exactly drains control work before sender or read-side teardown.
                rcsControlRuntime.services.controlPlane,
                // The 5-minute Firefox cookie refresh calls the control plane, so its timer starts
                // only after that dependency. Reverse shutdown clears the timer and waits for a run
                // already under way while the control plane is still open.
                rcsControlRuntime.services.scheduledRefresh
            ],
            hostPlatform: host,
            logger,
            configEvents: configBus,
            beginNotificationStop: () => notifications.beginStop(),
            beginExternalAdmissionStop: () =>
                stopBackendExternalAdmission({
                    urlPreview: urlPreview.service,
                    rcsMediaDispatch: attachmentWrites.rcsMediaDispatchGate,
                    listeners: [httpService, tls.service, tunnelApi.service]
                }),
            revokeScheduledMessageTick: compositionGuard.revokeScheduledMessageTick,
            attachHealth: health => adminOperations.attachHealth(health)
        });
        const daemon = backendDaemon.daemon;
        stopComposedBackend = backendDaemon.stop;
        await backendDaemon.start();

        return {
            daemon,
            get port() {
                return primaryHttp.readPort();
            },
            get tlsStatus() {
                return tls.service.status();
            },
            shellSettings: shellSettings.readCurrent(),
            stop: backendDaemon.stop,
            stopStrict: backendDaemon.stopStrict
        };
    } catch (error) {
        // A failure after service startup (for example, final shell-state capture) must stop every
        // listener/timer/child before the emergency database rollback closes borrowed resources.
        await stopComposedBackend?.();
        // Covers failures while composing services as well as Supervisor/Daemon startup rollback.
        // Owners are idempotent because rollback may already have stopped them.
        compositionGuard.rollback();
        throw error;
    }
}
