import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes, X509Certificate } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import { Server as SocketServer } from "socket.io";

import { Daemon } from "./bootstrap/daemon";
import { HeadlessHostPlatform } from "./host-platform/electron-adapter";
import { createConsoleLogger, type Logger } from "./core/logger";
import { LogBuffer, bufferedConsoleSink } from "./core/logBuffer";
import { createFileLogSink } from "./core/fileLogSink";
import { DrizzleConfigStore } from "./data/config-db/DrizzleConfigStore";
import { VaultedConfigStore } from "./data/config-db/VaultedConfigStore";
import { MacKeychainSecretStore } from "./data/config-db/SecretStore";
import { ConfigService, type ConfigEvents } from "./config/ConfigService";
import { EventBus } from "./core/bus";
import { OperationRegistry } from "./api/registry";
import { buildCoreOperations } from "./api/operations/coreOperations";
import { buildAdminOperations } from "./api/operations/adminOperations";
import { buildAdminCommandOperations } from "./api/operations/adminCommandOperations";
import { buildReadOperations } from "./api/operations/readOperations";
import { mountFastify } from "./api/fastifyAdapter";
import { mountSocket, AUTHED_ROOM } from "./api/socketAdapter";
import { RateLimiter } from "./api/auth";
import { serveStaticUi } from "./api/staticUi";
import { openChatDbOrEmpty } from "./data/imessage/connection";
import { introspectSchema } from "./data/imessage/schema";
import { ChatReader } from "./data/imessage/ChatReader";
import { StatsReader } from "./data/imessage/StatsReader";
import { MacPermissions } from "./host-platform/MacPermissions";
import { HelperInjector, MacHelperProcessRunner, type InjectableTarget } from "./host-platform/HelperInjector";
import { helperDylibDir } from "./host-platform/capabilities";
import { AutoStartService } from "./host-platform/autoStart";
import { readShellSettings, type ShellSettings } from "./host-platform/shellSettings";
import { HandleReader } from "./data/imessage/HandleReader";
import { AttachmentReader } from "./data/imessage/AttachmentReader";
import { AttachmentStreamer } from "./data/imessage/AttachmentStreamer";
import { ImageProcessor } from "./data/imessage/imageProcessing";
import { AttachmentDimensionService } from "./data/imessage/attachmentDimensions";
import { mountAttachmentRoutes } from "./api/attachmentRoutes";
import { mountAttachmentUploadRoute } from "./api/attachmentUploadRoutes";
import { mountRcsAttachmentRoutes } from "./api/rcsAttachmentRoutes";
import { mountContactAvatarRoutes } from "./api/contactAvatarRoutes";
import { mountChatBackgroundRoutes } from "./api/chatBackgroundRoutes";
import { mountGroupIconRoute } from "./api/groupIconRoutes";
import { excludeFromBackups } from "./host-platform/backupExclusion";
import { parseHelperEvent } from "./private-api/eventValidation";
import { FramedUdsTransport } from "./private-api/PrivateApiTransport";
import { AppleScriptFallback } from "./messaging/appleScriptFallback";
import { OsascriptRunner } from "./messaging/OsascriptRunner";
import { MessageSender, type SendResult } from "./messaging/MessageSender";
import { IdempotencyCache } from "./messaging/IdempotencyCache";
import { buildActionOperations } from "./api/operations/actionOperations";
import { buildHandleOperations } from "./api/operations/handleOperations";
import { buildIcloudOperations } from "./api/operations/icloudOperations";
import { ContactsService } from "./contacts/ContactsService";
import { MacContactsSource } from "./contacts/MacContactsSource";
import { buildContactsOperations } from "./api/operations/contactsOperations";
import { FaceTimeService } from "./facetime/FaceTimeService";
import { FindMyService } from "./findmy/FindMyService";
import { FindMyDevicesReader } from "./findmy/FindMyDevicesReader";
import { FindMyItemsReader } from "./findmy/FindMyItemsReader";
import { FindMyItemGroupsReader } from "./findmy/FindMyItemGroupsReader";
import { FindMyLauncher } from "./findmy/FindMyLauncher";
import { buildFaceTimeOperations } from "./api/operations/facetimeOperations";
import { buildFindMyOperations } from "./api/operations/findmyOperations";
import { DrizzleScheduledMessageStore } from "./scheduled/DrizzleScheduledMessageStore";
import { Scheduler } from "./scheduled/Scheduler";
import { buildScheduledOperations } from "./api/operations/scheduledOperations";
import type { DomainEvents } from "./events";
import { MessageReader } from "./data/imessage/MessageReader";
import { DeletedMessageReader } from "./data/imessage/DeletedMessageReader";
import { IMessageListener } from "./data/imessage/IMessageListener";
import { ChatDbWatcher } from "./data/imessage/watcher";
import { FileCursorStore } from "./data/imessage/FileCursorStore";
import { DrizzleWebhookStore } from "./webhooks/DrizzleWebhookStore";
import { WebhookSubscriber } from "./webhooks/WebhookSubscriber";
import { WebhookDispatcher, isPublicHttpUrl } from "./networking/webhook";
import { CloudflareDdns } from "./networking/CloudflareDdns";
import { CertificateService, hostFromServerAddress } from "./networking/CertificateService";
import { AcmeService } from "./networking/AcmeService";
import { LETS_ENCRYPT_PRODUCTION, LETS_ENCRYPT_STAGING } from "./networking/acme/AcmeClient";
import { ZrokTunnel } from "./networking/ZrokTunnel";
import { RcsSidecarService } from "./rcs/RcsSidecarService";
import { CaffeinateService } from "./system/CaffeinateService";
import { RcsListener } from "./rcs/RcsListener";
import { RcsReconciler } from "./rcs/RcsReconciler";
import { RcsCacheStore } from "./rcs/RcsCacheStore";
import { RcsMediaCache } from "./rcs/RcsMediaCache";
import { RcsSender } from "./rcs/RcsSender";
import { buildRcsOperations } from "./api/operations/rcsOperations";
import { buildWebhookOperations } from "./api/operations/webhookOperations";
import { buildErrorReportOperations } from "./api/operations/errorReportOperations";
import { ErrorReportStore } from "./errors/ErrorReportStore";
import { buildBackupOperations } from "./api/operations/backupOperations";
import { buildMessageBackupOperations } from "./api/operations/messageBackupOperations";
import { DrizzleBackupRunStore } from "./message-backup/DrizzleBackupRunStore";
import { MessageBackupService } from "./message-backup/MessageBackupService";
import { DrizzleBackupStore } from "./backups/DrizzleBackupStore";
import { wireMessageFanout } from "./serialize/messageFanout";
import { capMessagePushPayload } from "./serialize/pushPayloadCap";
import { buildNotificationRegistry } from "./notifications/buildNotificationRegistry";
import { createWebPushTransport } from "./notifications/webpush/WebPushSender";
import { parseServiceAccount } from "./notifications/fcm/serviceAccount";
import { encryptFcmPayload, FCM_ENCRYPTION_TYPE } from "./notifications/fcm/fcmPayloadCrypto";
import { FirebaseSetupService } from "./notifications/fcm/FirebaseSetupService";
import { mountFirebaseSetupRoutes } from "./api/firebaseSetupRoutes";
import type { OAuthFetch } from "./notifications/fcm/googleOAuth";
import type { Service } from "./core/lifecycle";

// Reported to clients via GET /api/v1/server/info (the app's "Server version" row) and
// GET /admin/status. Injected at bundle time by esbuild (scripts/build.mjs) from the root
// package.json version, so it tracks each release instead of a frozen literal. Under tsx
// (dev / tests) the define isn't applied and process.env.BBD_VERSION is unset → "dev".
export const BBD_VERSION = process.env.BBD_VERSION ?? "dev";

// Fastify defaults bodyLimit to 1 MB. The legacy base64 JSON `send-attachment` op is bounded by
// this (it buffers the whole body in memory), so keep a modest raise for any small base64 caller —
// but real attachment sends now use the STREAMED multipart upload route below, which is not bound
// by bodyLimit at all.
const API_BODY_LIMIT = 100 * 1024 * 1024;

// Per-file ceiling for the streamed multipart upload route. The file is piped to disk (never held
// in memory), so this bounds disk use, not RAM — set generously to cover large videos (~2 GB).
const ATTACHMENT_UPLOAD_LIMIT = 2 * 1024 * 1024 * 1024;

export interface BackendOptions {
    /** Where the writable state lives (config.db, cursor.json, sockets). Defaults to the headless path. */
    userDataPath?: string;
    /** The Messages container directory; chat.db and its watcher live under here. */
    messagesDir?: string;
    /** Override the read-only chat.db path (defaults to <messagesDir>/chat.db). */
    chatDbPath?: string;
    /** Listen port (defaults to the stored config's socketPort). */
    port?: number;
    /** Auth password (defaults to the stored config's password). */
    password?: string;
    /**
     * Per-boot secret that marks the local admin UI as trusted. The Electron shell
     * generates it, passes it here, and injects it into its own renderer; presented as
     * the `x-bbd-local-auth` header, it grants password-free access — never the source
     * IP (audit S1). Undefined in headless runs (everything uses the password).
     */
    localAuthToken?: string;
    /**
     * Bind the plain-HTTP listener to all interfaces (`0.0.0.0`) instead of loopback.
     * Default is `127.0.0.1` (audit S4): plain HTTP must not be reachable off-host —
     * remote clients use the TLS listener or an external reverse proxy. Opt in only for
     * a trusted LAN with no untrusted hosts.
     */
    bindAll?: boolean;
    /** Private-API handshake secret (defaults to a fresh random secret each boot). */
    privateApiSecret?: string;
    /** Path to the bundled `zrok` binary (the shell passes the packaged location). */
    zrokBinPath?: string;
    /** Root logger (defaults to a console logger). */
    logger?: Logger;
    /**
     * Recent-log ring buffer backing the app's read-only `get-logs` channel. Pass the SAME buffer
     * whose sink is wired into `logger` (see {@link bufferedConsoleSink}) so captured lines are
     * readable. Defaults to a fresh buffer wired into the default console logger.
     */
    logBuffer?: LogBuffer;
    /** If set, the built UI bundle at this directory is served at `/` (SPA). */
    serveUiFrom?: string;
    /**
     * The directory that CONTAINS `appResources/` (the shell passes `process.resourcesPath`).
     * Used to locate the bundled helper dylibs for injection. Unset in headless/dev runs ⇒
     * helper injection is skipped.
     */
    resourcesDir?: string;
    /**
     * Where the rolling on-disk log file is written when `persistLogs` is enabled — the shell
     * passes `app.getPath("logs")`, the SAME folder the dashboard's "Open Log Location" button
     * opens. Falls back to `<userDataPath>/logs` for headless/dev runs.
     */
    logsDir?: string;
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
    /** Config the Electron shell applies (dock/window/OS behaviors the daemon can't). */
    shellSettings: ShellSettings;
    stop(): Promise<void>;
}

/**
 * Boots the full bbd backend and returns a handle. This is the embeddable entry the
 * Electron shell forks (via {@link file://./daemon-entry.ts}) and the headless
 * {@link file://./main.ts} both call — everything is injectable so the Electron host
 * can supply `app.getPath("userData")` and serve the bundled UI, while headless runs
 * fall back to sensible defaults.
 */
export async function startBbdBackend(options: BackendOptions = {}): Promise<RunningBackend> {
    const bootAt = Date.now();
    // Ring buffer of recent log lines so the app's "Server Logs" screen can read them over the
    // password-authed API (no on-disk log file exists). The caller (daemon-entry) creates the
    // buffer, wires its sink into its own logger, and passes BOTH here so get-logs sees the lines;
    // headless/dev falls back to a fresh buffer wired into the default console logger.
    const logBuffer = options.logBuffer ?? new LogBuffer(500);
    const logger = options.logger ?? createConsoleLogger("bbd", { sink: bufferedConsoleSink(logBuffer) });
    const host = new HeadlessHostPlatform();
    const userDataPath = options.userDataPath ?? host.userDataPath();
    const messagesDir = options.messagesDir ?? path.join(os.homedir(), "Library", "Messages");
    const chatDbPath = options.chatDbPath ?? path.join(messagesDir, "chat.db");
    // Keep config.db (0600 but not encrypted at rest — server password + non-vaulted config)
    // out of Time Machine / iCloud backups (audit F18). Best-effort, non-blocking, macOS-only.
    void excludeFromBackups(userDataPath, logger);

    // Attach the durable log sink BEFORE anything that can fail during construction.
    //
    // This used to be wired ~200 lines further down, AFTER VaultedConfigStore.create — so the
    // boot-time secret migration's failures went only to the in-memory ring buffer and died with
    // the process. The FCM vaulting failure was invisible on disk for that reason. Whether the
    // user asked for verbose logs lives in config, which we cannot read until the store exists, so
    // start with warn-and-above (always durable) and upgrade to everything once config is loaded.
    const fileLog = createFileLogSink(options.logsDir ?? path.join(userDataPath, "logs"));
    const PERSISTED_LEVELS = new Set(["warn", "error", "fatal"]);
    let persistAll = false;
    logBuffer.onPush = entry => {
        if (persistAll || PERSISTED_LEVELS.has(entry.level)) fileLog?.write(entry);
    };

    const dbPath = path.join(userDataPath, "config.db");
    // Keep long-lived cloud credentials (FCM service-account key, OAuth secret, Cloudflare/zrok
    // tokens, VAPID key) in the macOS Keychain instead of the plaintext config.db (audit F18).
    // VaultedConfigStore migrates any existing plaintext secrets on first run, redacts them from
    // disk, and re-hydrates them in memory so every consumer reads them as before. On a host with
    // no usable keychain it degrades to the plaintext DrizzleConfigStore behavior.
    const configStore = await VaultedConfigStore.create(
        new DrizzleConfigStore(dbPath),
        new MacKeychainSecretStore(),
        logger
    );
    // Hoisted so the helper injector can subscribe to runtime config toggles.
    const configBus = new EventBus<ConfigEvents>();
    const configService = new ConfigService(configStore, configBus, logger);
    const config = configStore.getConfig();
    const port = options.port ?? config.socketPort;
    // The actual listening port, resolved after listen() — lets callers pass port 0 for
    // an OS-assigned free port (tests) and reflects the real port back to the shell.
    let boundPort = port;
    const auth = {
        // Read the password LIVE from the store on every check, never a boot-time snapshot
        // (audit 2026-07-30). A snapshot means rotating the password leaves the running daemon
        // still accepting the OLD one until the next restart — so an operator rotating a
        // credential they believe is compromised has not actually revoked anything, and gets
        // no signal that the change didn't take. Confirmed live on prod before the fix.
        // An explicit `options.password` (tests, headless overrides) still wins.
        get password(): string {
            return options.password ?? configStore.getConfig().password;
        },
        localToken: options.localAuthToken,
        // Brute-force lockout for the password path (audit S5): 10 failures / 60s per IP.
        rateLimiter: new RateLimiter()
    };
    // Plain HTTP binds to loopback unless explicitly opted into all-interfaces (audit S4).
    // The "LAN URL" connection mode is exactly that opt-in: the user has chosen direct,
    // password-authed LAN access (no tunnel/TLS), so we MUST bind 0.0.0.0 or the advertised
    // LAN address is unreachable. Driven by `proxy_service === 'lan-url'` (what the UI persists
    // when LAN URL is selected), in addition to the BBD_BIND_ALL env opt-in.
    // NOTE: `set-config` camelCases keys before persisting (mapKeys(patch, toCamel)), so the
    // stored key is `proxyService` — read that first, with the legacy snake key as a fallback,
    // or LAN URL mode silently never binds 0.0.0.0 (it always read undefined before).
    const cfgRec = config as Record<string, unknown>;
    const lanMode = String(cfgRec.proxyService ?? cfgRec.proxy_service ?? "").toLowerCase() === "lan-url";
    const bindHost = options.bindAll || lanMode ? "0.0.0.0" : "127.0.0.1";
    if (lanMode && !options.bindAll) logger.info("LAN URL mode: binding plain HTTP to 0.0.0.0 for direct LAN access");

    // Read-only chat.db readers (Phase 3) feeding the migrated read operations.
    const { db: chatDb, degraded: readPathDegraded } = openChatDbOrEmpty(chatDbPath);
    if (readPathDegraded) {
        logger.warn(
            `chat.db unavailable at ${chatDbPath} — Full Disk Access not granted? Read path (chats/messages/stats) degraded to empty; restart after granting access.`
        );
    }
    const schema = introspectSchema(chatDb);
    const chatReader = new ChatReader(chatDb, schema);
    const handleReader = new HandleReader(chatDb, schema.handle);
    const attachmentReader = new AttachmentReader(chatDb, schema.attachment);
    const messageReader = new MessageReader(chatDb, schema.message);
    // Deletion detection (schema-gaps P6): reads the "Recently Deleted" join table when this macOS
    // has it. `enabled` gates supports_message_deleted; it also seeds the cursor's maxDeleteDate so
    // historical deletions don't replay (below). Disabled automatically on a degraded/empty chat.db
    // (the table won't exist), so it never throws.
    const deletedMessageReader = new DeletedMessageReader(chatDb);
    const attachmentStreamer = new AttachmentStreamer(chatDb);
    // sips-backed image resize/transcode + dimensions for the attachment routes (no native dep).
    const imageProcessor = new ImageProcessor(logger);
    // Fills image height/width on serialized attachments (reuses the streamer's path guard + the
    // sips reader; images-only, guid-cached forever since attachment bytes are immutable).
    const attachmentDimensions = new AttachmentDimensionService(attachmentStreamer, imageProcessor);

    // Populate the server-info display fields the fork never set (so the UI showed blank):
    // the Mac's registered iMessage email (from chat.db) and a computer identifier (its
    // hostname). Best-effort + fire-and-forget so a detection failure never blocks boot.
    void (async () => {
        try {
            const detected_imessage = chatReader.detectOwnEmail() ?? "";
            const computer_id = os.hostname();
            await configService.update({ detected_imessage, computer_id } as Partial<typeof config>);
            logger.info(`server-info populated: computer_id=${computer_id}, iMessage email ${detected_imessage ? "detected" : "not found"}`);
        } catch (e) {
            logger.error("failed to populate server-info (iMessage email / computer id)", e);
        }
    })();

    // Write path (Phase 5): the hardened private-API transport + the send service.
    //
    // CRITICAL: Messages.app / FaceTime.app are SANDBOXED — inside them `NSHomeDirectory()`
    // resolves to the app's CONTAINER (~/Library/Containers/<bundle>/Data), and the sandbox
    // blocks filesystem access OUTSIDE that container. So the injected helper can only read a
    // rendezvous file / reach a UDS that lives INSIDE its own container. We therefore bind
    // each transport's socket + write its rendezvous under the target app's container (the
    // daemon is not sandboxed, so it can write there). The socket name is kept short because
    // a UDS path is capped at ~104 bytes (sun_path) and the container prefix is already long.
    const appContainer = (bundleId: string): string =>
        path.join(os.homedir(), "Library", "Containers", bundleId, "Data");
    const helperRendezvous = (containerDir: string, file: string): string =>
        path.join(containerDir, "Library", "Application Support", "bluebubbles-helper", file);
    const messagesContainer = appContainer("com.apple.MobileSMS");
    const facetimeContainer = appContainer("com.apple.FaceTime");

    const transport = new FramedUdsTransport({
        socketPath: path.join(messagesContainer, "bb-pa.sock"),
        secret: options.privateApiSecret ?? randomBytes(24).toString("hex"),
        // Rendezvous file the injected dylib reads (via NSHomeDirectory → its container) to
        // discover the socket path + secret; it can't inherit our env.
        handshakeFilePath: helperRendezvous(messagesContainer, "handshake.json"),
        logger
    });
    // FaceTime helper gets its OWN socket + rendezvous file (in the FaceTime container).
    // FramedUdsTransport is single-client (a new connection evicts the prior), so Messages
    // and FaceTime helpers must not share a socket.
    const transportFt = new FramedUdsTransport({
        socketPath: path.join(facetimeContainer, "bb-pa-ft.sock"),
        secret: randomBytes(24).toString("hex"),
        handshakeFilePath: helperRendezvous(facetimeContainer, "handshake-ft.json"),
        logger
    });

    // Loads the helper dylibs INTO Messages.app / FaceTime.app — the injection step the
    // legacy server did and the new daemon was missing (so the transport socket had no
    // client). Needs the shell's bundled-resources dir; headless/dev runs skip injection.
    const helperDir = options.resourcesDir
        ? path.join(options.resourcesDir, "appResources", "private-api", helperDylibDir())
        : null;
    const helperTargets: InjectableTarget[] = [];
    if (helperDir) {
        helperTargets.push({
            appName: "Messages",
            dylibPath: path.join(helperDir, "BlueBubblesHelper.dylib"),
            isEnabled: () => configStore.getConfig().enablePrivateApi
        });
        // The FaceTime helper dylib only ships for macos11 (Big Sur+); don't register the
        // target on older macOS, where enabling FT PA would just dead-end on a missing dylib.
        if (helperDylibDir() === "macos11") {
            helperTargets.push({
                appName: "FaceTime",
                dylibPath: path.join(helperDir, "BlueBubblesFaceTimeHelper.dylib"),
                isEnabled: () => configStore.getConfig().enableFtPrivateApi
            });
        }
    }
    const helperInjector = new HelperInjector({ runner: new MacHelperProcessRunner(), logger, targets: helperTargets });
    // Re-evaluate injection when the relevant toggles flip at runtime.
    configBus.on("config-changed", changes => {
        if (changes.some(c => c.key === "enablePrivateApi" || c.key === "enableFtPrivateApi")) {
            void helperInjector.refresh();
        }
    });
    // Apply "Hide Dock Icon" live: when the toggle flips at runtime, re-read the shell settings and
    // hand them to the Electron shell so it can show/hide the Dock without a relaunch (issue #105).
    configBus.on("config-changed", changes => {
        if (changes.some(c => c.key === "hideDockIcon")) {
            options.onShellSettingsChanged?.(readShellSettings(configStore.getConfig() as unknown as Record<string, unknown>));
        }
    });

    const sender = new MessageSender(transport, new AppleScriptFallback(new OsascriptRunner(), logger), logger);
    // Dedups a retried send by client tempGuid so an over-eager retry doesn't send twice. TTL must
    // cover the app's outgoing-queue backoff ladder (retries at +30s/60s/120s/240s/480s ≈ 8 min
    // after the last failure), so an ack-lost retry near the ladder's end still replays the cached
    // ack instead of dispatching a duplicate.
    const sendIdempotency = new IdempotencyCache<SendResult>({ ttlMs: 10 * 60_000 });
    const contacts = new ContactsService(new MacContactsSource(), logger);
    // Hoisted so a lifecycle Service can warm + periodically refresh the friends cache
    // (otherwise GET /findmy/friends is empty until a client POSTs /friends/refresh).
    const findmy = new FindMyService(transport, logger);
    // Launches Find My.app on demand to force Apple to rewrite fresh device/item coordinates
    // (macOS 14.4+ only updates the cache while the app runs). Backs the refresh-findmy-* ops and
    // the open-on-startup boot behavior below.
    const findMyLauncher = new FindMyLauncher(logger);
    // Two Socket.IO servers may be live: one on the loopback plain-HTTP listener (local
    // UI) and one on the public TLS listener. Declared early so the admin-command
    // dispatcher can emit() to clients once they exist.
    let plainIo: SocketServer | null = null;
    let tlsIo: SocketServer | null = null;
    // The tunnel's dedicated API-only Socket.IO (audit F17); a ref box so emitToAuthed (defined
    // here) can reach the instance the tunnel service creates later, and broadcast to
    // tunnel-connected clients too.
    const tunnelIoRef: { current: SocketServer | null } = { current: null };
    // Server-push only ever reaches authenticated sockets (audit S6): they join
    // AUTHED_ROOM at handshake, so an unauthenticated connection sees nothing.
    const emitToAuthed = (event: string, data: unknown): void => {
        plainIo?.to(AUTHED_ROOM).emit(event, data);
        tlsIo?.to(AUTHED_ROOM).emit(event, data);
        tunnelIoRef.current?.to(AUTHED_ROOM).emit(event, data);
    };
    // Opt-in rolling on-disk log file (config `persistLogs`). Writes to the shell's logs dir — the
    // exact folder the dashboard's "Open Log Location" button opens — so that button surfaces real
    // logs. Off by default; applied at boot (toggling takes effect on the next restart). Falls back
    // to <userDataPath>/logs when the shell didn't pass a logs dir (headless/dev).
    //
    // ALWAYS-ON for warn/error/fatal. `persistLogs` now only governs info/debug (the noisy
    // majority). Rationale, learned the hard way: during the 2026-07-23 RCS outage the sidecar's
    // fatal error and the supervisor's give-up warning both existed — and both died with the
    // process, because the ONLY sink was a 500-entry in-memory ring buffer and persistLogs was
    // off. The incident had to be reconstructed from file mtimes. Warn-and-above is low-volume
    // by construction, so keeping it durable costs almost nothing and is the difference between
    // a diagnosable failure and a guess. Lines are already redaction-processed before reaching a
    // sink, so this writes no secrets.
    // The file sink itself was attached far earlier (before the config store is built) so boot
    // failures reach disk; here we only raise its verbosity to what the user configured and add
    // the socket fan-out, which needs `emitToAuthed` and so cannot exist until now.
    persistAll = Boolean(config.persistLogs);
    // Stream every buffered log line to authed clients as `new-log` — the Server Logs screen
    // listens for this event; without a producer it never populated. `level` maps to the UI's
    // `type` (it hides `debug` unless the debug toggle is on). Also tee to the file sink.
    logBuffer.onPush = entry => {
        emitToAuthed("new-log", { message: entry.line, type: entry.level });
        if (persistAll || PERSISTED_LEVELS.has(entry.level)) fileLog?.write(entry);
    };
    // Report a FAILED outbound RCS send to the app as `message-send-error`, keyed by the app's
    // `tempGuid` so the RN client flips the matching optimistic bubble to a failed/retry state
    // (see its dbEventSink `message-send-error` handler, which matches on guid/tempGuid). Used by
    // the immediate-ack media path (a send-phase failure) and by RcsListener (a delivery-phase
    // `failed` frame). Mirrors the socket event the iMessage helper already emits, and reuses the
    // same socket + webhook sinks. NB: `webhookSubscriber` is declared further below; this closure
    // is only ever invoked at request/event time (long after wiring), so the forward reference is
    // safe.
    //
    // `retryable` distinguishes the two failure phases for the app's auto-retry policy:
    // TRUE only for a SEND-PHASE transport/bridge failure (nothing reached Google — an automatic
    // re-send can help and can never duplicate); FALSE (default) for delivery-phase `failed`
    // frames (Google ACCEPTED the message, so a blind re-send risks a duplicate) and for
    // rejections re-sending can't fix. The app only auto-re-enqueues when true.
    const emitRcsSendError = (tempGuid: string, chatGuid: string, errorCode: number, retryable = false): void => {
        const dto = { guid: tempGuid, tempGuid, chatGuid, error: errorCode || 1, isFromMe: true, retryable };
        emitToAuthed("message-send-error", dto);
        webhookSubscriber
            .onEvent("message-send-error", dto)
            .catch(e => logger.error("webhook onEvent(message-send-error) failed", e));
    };

    // The RCS read path: a dedicated `rcs.db` cache beside config.db (message/attachment cache —
    // NOT config/secret, so kept out of the chmod-0600/VACUUM/backup-excluded config.db lifecycle).
    // Declared before the registry so the read operations can merge RCS rows (Prompt 6); the
    // listener (below) writes into the same store.
    const rcsCache = new RcsCacheStore(path.join(userDataPath, "rcs.db"));
    // Categorized on-disk sink for uploaded client error reports (fingerprint + JSONL per issue).
    const errorReportStore = new ErrorReportStore(path.join(userDataPath, "error-reports"));
    // Live `rcsEnabled` gate reused by the read-op merge + the RCS attachment route: when false,
    // every read response is byte-identical to the chat.db-only path (frozen-contract guarantee).
    const rcsEnabled = (): boolean => Boolean((configStore.getConfig() as Record<string, unknown>).rcsEnabled);

    // The RCS outbound router: `actionOperations` routes `send-message`/`mark-chat-read`/typing on
    // an `RCS;-;` guid (and `new-chat` with service RCS) through the sidecar instead of the iMessage
    // MessageSender. `source` is a getter because `rcsSidecar` is constructed further down (after the
    // registry); the closure is only dereferenced at request time, so the temporal order is safe.
    const rcsSender = new RcsSender({ source: () => rcsSidecar, logger });

    const registry = new OperationRegistry()
        .registerAll(
            buildCoreOperations({
                configStore,
                version: BBD_VERSION,
                // Reflect the LIVE capability: true only when this macOS exposes the Recently-Deleted
                // table (reader enabled), so the app gates `message-deleted` on real support (P6).
                supportsMessageDeleted: deletedMessageReader.enabled
            })
        )
        .registerAll(buildAdminOperations({ configService, version: BBD_VERSION, startedAt: Date.now() }))
        .registerAll(
            buildReadOperations({
                chatReader,
                handleReader,
                attachmentReader,
                messageReader,
                deletedMessageReader,
                rcsCacheStore: rcsCache,
                rcsEnabled,
                attachmentDimensions
            })
        )
        .registerAll(
            buildActionOperations({
                sender,
                chatReader,
                rcsSender,
                rcsCache,
                rcsEnabled,
                onRcsSendError: emitRcsSendError,
                idempotency: sendIdempotency,
                // Deferred: rcsSidecar is constructed below (same trick as RcsSender's `source`);
                // only ever dereferenced at request time. Down/restarting child → fast 503.
                rcsReady: () => rcsSidecar.isRunning()
            })
        )
        .registerAll(buildHandleOperations({ sender }))
        .registerAll(buildIcloudOperations({ sender }))
        .registerAll(buildContactsOperations({ contacts }))
        .registerAll(buildFaceTimeOperations({ facetime: new FaceTimeService(transportFt, logger) }))
        .registerAll(
            buildFindMyOperations({
                findmy,
                devices: new FindMyDevicesReader(),
                items: new FindMyItemsReader(),
                itemGroups: new FindMyItemGroupsReader(),
                launcher: findMyLauncher
            })
        );

    // Scheduled messages (persisted in the config DB) + the scheduler service.
    const scheduledStore = new DrizzleScheduledMessageStore(dbPath);
    registry.registerAll(buildScheduledOperations({ store: scheduledStore }));
    const scheduler = new Scheduler(scheduledStore, sender, logger);

    // Webhooks + the live read -> serialize-once -> socket + webhook + push fanout.
    const domainBus = new EventBus<DomainEvents>();
    const webhookStore = new DrizzleWebhookStore(dbPath);
    // SSRF guard ON by default (audit S5): webhooks may only target public http(s) hosts.
    const webhookSubscriber = new WebhookSubscriber(
        webhookStore,
        new WebhookDispatcher({ logger, allow: isPublicHttpUrl }),
        logger
    );
    registry.registerAll(buildWebhookOperations({ store: webhookStore }));
    // Client error-report ingestion (opt-in via `errorLogIngestionEnabled`; the server-info
    // capability reflects the same flag so the app only uploads when it's on).
    registry.registerAll(
        buildErrorReportOperations({
            store: errorReportStore,
            isEnabled: () =>
                Boolean((configStore.getConfig() as Record<string, unknown>).errorLogIngestionEnabled)
        })
    );

    // Client theme/settings backup sync (Batch 8). A save/delete emits the
    // theme-backup-*/settings-backup-* events to BOTH the socket clients and the webhook
    // subscribers — the producer the dashboard's re-added webhook options now have.
    const emitDomain = (event: string, data: unknown): void => {
        emitToAuthed(event, data);
        webhookSubscriber.onEvent(event, data).catch(e => logger.error(`webhook onEvent(${event}) failed`, e));
    };
    registry.registerAll(buildBackupOperations({ store: new DrizzleBackupStore(dbPath), emit: emitDomain }));

    // Message backup (message-backup/ — DISTINCT from the theme/settings blobs above):
    // scheduled chat.db snapshots + JSON conversation exports + incremental attachment
    // copies to a local folder or a self-mounted SMB share. Settings are read live from
    // config on every tick/run, so toggling them needs no restart and no config-changed
    // hook. The SMB password reaches this closure fully hydrated (VaultedConfigStore).
    const messageBackupService = new MessageBackupService({
        settings: () => {
            const cfg = configStore.getConfig();
            return {
                enabled: Boolean(cfg.messageBackupEnabled),
                destinationType: cfg.messageBackupDestinationType,
                folderPath: cfg.messageBackupFolderPath,
                smbUrl: cfg.messageBackupSmbUrl,
                smbUsername: cfg.messageBackupSmbUsername,
                smbPassword: cfg.messageBackupSmbPassword,
                interval: cfg.messageBackupInterval,
                retainSnapshots: cfg.messageBackupRetainSnapshots
            };
        },
        runStore: new DrizzleBackupRunStore(dbPath),
        chatDbPath,
        attachmentRoot: path.join(messagesDir, "Attachments"),
        tmpDir: path.join(userDataPath, "cache", "message-backup"),
        emit: emitToAuthed,
        logger,
        runner: new OsascriptRunner()
    });
    registry.registerAll(buildMessageBackupOperations({ service: messageBackupService }));

    // Forward live Private-API helper events (typing indicators, read receipts,
    // group rename/participant changes, incoming FaceTime, etc.) to socket + webhook
    // clients. The transport always supported pushed events; the fork simply never
    // subscribed, so only chat.db-polled new/updated-message events reached clients
    // (audit: real-time event regression). new-message/updated-message still come from
    // the chat.db watcher below; these are the everything-else live events.
    // Validate the helper frame's envelope before relaying it to sockets + webhooks — a
    // malformed/malicious frame (non-object data, empty event) is dropped, not forwarded.
    const forwardHelperEvent = (event: string, data: Record<string, unknown>): void => {
        const valid = parseHelperEvent(event, data);
        if (!valid) {
            logger.warn(`dropped malformed helper event "${event}"`);
            return;
        }
        emitToAuthed(event, valid);
        // A webhook dispatch failure must not become an unhandled rejection (audit F19).
        webhookSubscriber.onEvent(event, valid).catch(e => logger.error(`webhook onEvent(${event}) failed`, e));
    };
    transport.onEvent(forwardHelperEvent);
    // The FaceTime helper is on its OWN socket (single-client transport), so its pushed
    // events (incoming-facetime, ft-call-status-changed) arrive on transportFt — subscribe it
    // too or those call notifications are silently dropped.
    transportFt.onEvent(forwardHelperEvent);

    // Push notifications. Both providers read their credentials live from the config
    // store, so configuring FCM (service account) or Web Push (VAPID keys) after boot
    // takes effect without a restart.
    const webPushTransport = createWebPushTransport({
        logger,
        // SSRF guard (audit F16): the subscription endpoint is fetched server-side, so refuse
        // any non-public host — same predicate the webhook dispatcher uses above.
        allow: isPublicHttpUrl,
        vapid: () => {
            const wp = configStore.getConfig().notifications.webpush;
            if (!wp.vapidPublicKey || !wp.vapidPrivateKey) return null;
            return {
                publicKey: wp.vapidPublicKey,
                privateKey: wp.vapidPrivateKey,
                subject: wp.vapidSubject || "mailto:webpush@gator.local"
            };
        }
    });
    const notifications = buildNotificationRegistry(config.notifications, logger, {
        fcmCredentials: () => parseServiceAccount(configStore.getConfig().notifications.fcm.serviceAccount ?? null),
        // Encrypt FCM data bodies when encryptComs is on AND a password is set (reads live
        // config so toggling it takes effect without a restart). null → plaintext.
        encryptData: json => {
            const c = configStore.getConfig();
            if (!c.encryptComs || !c.password) return null;
            return { data: encryptFcmPayload(json, c.password), encryptionType: FCM_ENCRYPTION_TYPE };
        },
        webpush: webPushTransport,
        // Auto-prune a device whose push target is permanently dead (FCM UNREGISTERED / Web Push
        // 410 Gone). Keyed by the device row id — the registry hands back the full Device on failure.
        onDeadDevice: device => configStore.removeDevice(device.id)
    });
    // Pre-mint the FCM OAuth token off the send hot path so the first push after an idle stretch
    // isn't delayed by a blocking token exchange. Best-effort; a no-op until FCM is configured.
    void notifications.warmUp();

    // Send a test push to every registered device (the dashboard's "Send Test Notification"
    // button). Reuses the same dispatch/encryption path as real notifications, so a green result
    // proves the whole pipeline (credentials -> provider -> device) works. Returns per-provider
    // counts; dead targets are pruned by onDeadDevice as a side effect, exactly like a live send.
    const testPush = async (): Promise<{
        total: number;
        sent: number;
        failed: number;
        errors: string[];
    }> => {
        const devices = await configStore.listDevices();
        const results = await notifications.dispatch(devices, {
            type: "test-notification",
            data: { title: "Gator", body: "Test notification from your Gator server 🐊" },
            priority: "high"
        });
        const sent = results.filter(r => r.result.ok).length;
        // Return the actual failure reasons, not just a count. A bare `failed: 2` tells the user
        // nothing actionable — "FCM send returned HTTP 403: …" tells them their service account is
        // wrong. This is the primary self-diagnosis surface for push, so it must explain itself.
        const errors = results
            .filter(r => !r.result.ok)
            .map(r => `${r.device.provider} ${r.device.id}: ${(r.result as { error: Error }).error.message}`);
        return { total: results.length, sent, failed: results.length - sent, errors };
    };

    // The push sink shared by the iMessage fanout and the RCS listener. BOTH new- and
    // updated-message are pushed, but they play different roles on the device:
    //   • new-message   → wakes a backgrounded/killed app AND posts a chat notification.
    //   • updated-message (delivered/read/edit/unsend) → a SILENT status sync: the app writes
    //     date_delivered/date_read to its DB and repaints "Delivered", but shows NO notification
    //     (the client's buildMessageIntents returns nothing for updates). Without this, a receipt
    //     that lands while the app is backgrounded never arrives — the socket is gone and the
    //     forward-only catch-up sync can't re-fetch a status-only change — so "Delivered" stalls
    //     at "Sent" until the chat is reopened. Data-only (never a display notification), so it
    //     cannot re-alert. Encryption (FCM AEAD_GCM_V1 / Web Push) lives inside
    //     `notifications.dispatch` — reused, never duplicated.
    //   • message-deleted (P6) → also a SILENT data-only sync: the app removes the message from its
    //     store. Never a display notification, so it can't alert. Same dispatch/encryption path.
    const pushMessageSink = async (
        type: "new-message" | "updated-message" | "message-deleted",
        dto: unknown
    ): Promise<void> => {
        const devices = await configStore.listDevices();
        if (devices.length === 0) return;
        // Only new-message produces a user-visible notification on the client; updated-message
        // (delivered/read/edit) and message-deleted are SILENT data-only syncs. Send the silent ones
        // at NORMAL priority so they don't burn the app's finite FCM high-priority (Doze) wake quota —
        // once that quota is exhausted Android downgrades the REAL new-message pushes to normal and
        // defers them to maintenance windows (minutes late). Reserve "high" strictly for new-message.
        const priority = type === "new-message" ? "high" : "normal";
        // Trim an over-long new-message body so the assembled FCM data stays under the 4096-byte cap
        // (esp. with encryptComs base64 inflation) rather than being rejected with HTTP 400 and
        // silently dropped. Guids/chats are preserved so the app re-fetches the full body on open.
        const data =
            type === "new-message" && dto !== null && typeof dto === "object"
                ? capMessagePushPayload(dto as Record<string, unknown>)
                : dto;
        const results = await notifications.dispatch(devices, { type, data, priority });
        // Surface a partial/total delivery failure. The registry logs each device's own error;
        // this one line gives the SHAPE of the outage (2 of 2 failed = the pipeline is down, 1 of 2
        // = one dead phone) without having to correlate per-device lines. Previously the results
        // array was discarded entirely, so a completely broken push path was silent.
        const failed = results.filter(r => !r.result.ok).length;
        if (failed > 0) {
            logger.warn(`push fanout (${type}): ${failed}/${results.length} device deliveries failed`);
        }
    };

    // One-shot "RCS bridge down" push (Prompt 10). The RcsListener calls this ONCE per down
    // transition (deduped by alert type), so this fires a single system push — not per poll. The
    // payload carries no message content (a fixed status string + the alert reason), so there is
    // nothing to redact for hide-preview. A distinct `type` lets the app render a status
    // notification rather than a chat message.
    const pushBridgeAlert = async (info: { alertType: string; title: string; body: string }): Promise<void> => {
        const devices = await configStore.listDevices();
        if (devices.length === 0) return;
        await notifications.dispatch(devices, {
            type: "rcs-bridge-down",
            data: { title: info.title, body: info.body, reason: info.alertType },
            priority: "high"
        });
    };

    // Offline URL rediscovery (Batch 9): when the public tunnel URL rotates, the socket "new-server"
    // emit only reaches clients whose socket is still UP — which excludes the very apps that need it
    // (backgrounded/offline, socket dropped when the old URL died). So ALSO push the new URL via FCM,
    // which Google delivers to a backgrounded app, letting it rediscover the server and reconnect.
    const pushNewServer = async (url: string): Promise<void> => {
        const devices = await configStore.listDevices();
        if (devices.length === 0) return;
        await notifications.dispatch(devices, {
            type: "new-server",
            data: { server_address: url },
            priority: "high"
        });
    };

    // Automatic Firebase setup (Google OAuth -> provision project -> service account).
    // The redirect lands on the loopback /oauth/callback route mounted below.
    const firebaseSetup = new FirebaseSetupService({
        fetch: globalThis.fetch as unknown as OAuthFetch,
        redirectUri: `http://127.0.0.1:${port}/oauth/callback`,
        saveServiceAccount: async account => {
            const n = configStore.getConfig().notifications;
            await configService.update({ notifications: { ...n, fcm: { ...n.fcm, enabled: true, serviceAccount: account } } });
        },
        emit: state => emitToAuthed("firebase-setup-status", state),
        logger
    });

    // Cloudflare dynamic DNS — reads its (flat camelCase) settings from the live config each tick.
    const cloudflareDdns = new CloudflareDdns(() => {
        const c = configStore.getConfig() as Record<string, unknown>;
        return {
            enabled: Boolean(c.cloudflareDdnsEnabled),
            apiToken: String(c.cloudflareDdnsApiToken ?? ""),
            record: String(c.cloudflareDdnsRecord ?? ""),
            zone: String(c.cloudflareDdnsZone ?? ""),
            proxied: Boolean(c.cloudflareDdnsProxied),
            intervalSeconds: Number(c.cloudflareDdnsIntervalSeconds ?? 300)
        };
    }, { logger });

    // zrok tunnel — a real public-URL provider (replaces the dead config-only stub). It
    // proxies to the loopback API and writes the acquired https URL back as the server
    // address so clients can pair with it.
    const zrok = new ZrokTunnel({
        binPath: options.zrokBinPath ?? "zrok",
        settings: () => {
            const c = configStore.getConfig() as Record<string, unknown>;
            return {
                enabled: c.tunnelProvider === "zrok" || Boolean(c.enable_zrok),
                token: String(c.zrok_token ?? ""),
                reservedName: c.zrok_reserved_name ? String(c.zrok_reserved_name) : undefined,
                // Target the dedicated API-only listener (withUi:false), NOT the loopback admin
                // listener, so the tunnel never re-exposes the admin SPA or the /oauth/callback
                // route (audit F17). Falls back to the main port only if the tunnel listener
                // somehow failed to bind (degraded — still better than no tunnel).
                backendTarget: `127.0.0.1:${tunnelPort || boundPort}`
            };
        },
        onUrl: async url => {
            await configService.update({ serverAddress: url } as Record<string, unknown>);
            emitToAuthed("new-server", url);
            // Reach the offline apps the socket can't (fire-and-forget; a push failure must not
            // roll back the URL update or crash the tunnel callback).
            await pushNewServer(url).catch(e => logger.error("push(new-server) failed", e));
        },
        logger
    });

    // RCS bridge sidecar (Google Messages web-pairing). Supervised child, modeled on zrok:
    // the per-arch `gator-rcs` binary is passed via BBD_RCS_BIN (like BBD_ZROK_BIN); with no
    // bundled binary a dev checkout falls back to `go run .` in packages/rcs-sidecar. The
    // AuthData session lives beside config.db (NOT in the repo). Only constructed here; it is
    // gated on config `rcsEnabled` (start() is a no-op when disabled) and inserted into the
    // services array below. Later prompts reach the sidecar's HTTP API via `rcsSidecar.port` /
    // `rcsSidecar.secret` / `rcsSidecar.baseUrl()`.
    const rcsSidecar = new RcsSidecarService({
        binPath: process.env.BBD_RCS_BIN || undefined,
        devRepoDir:
            process.env.BBD_RCS_REPO_DIR ||
            // dist/ → packages/bbd → packages/rcs-sidecar in a dev checkout (typeof guard: __dirname
            // is undefined under ESM source, defined in the bundled CJS daemon).
            (typeof __dirname !== "undefined" ? path.resolve(__dirname, "../../rcs-sidecar") : undefined),
        port: Number(process.env.BBD_RCS_PORT) || undefined,
        sessionFile: path.join(userDataPath, "rcs-session.json"),
        settings: () => {
            const c = configStore.getConfig() as Record<string, unknown>;
            return {
                enabled: Boolean(c.rcsEnabled),
                pingMinutes: Number(c.rcsPingMinutes ?? 20)
            };
        },
        // SUPERVISOR-DRIVEN ALERTING. The other "RCS is down" push (notifyBridgeDown, below)
        // is driven by an `alert` line on the sidecar's OWN /events stream — so it can only
        // fire while the sidecar is alive, which makes it structurally incapable of reporting
        // the worst outage. This one is driven by the supervisor's own observation of a dead
        // child, and is what turns a four-day silent outage into a push within a minute.
        // RcsSidecarService announces exactly once per descent into the slow ladder, so this
        // is not a notification loop.
        onFault: fault => {
            if (fault.kind !== "burst-exhausted" && fault.kind !== "spawn-failed") return;
            void pushBridgeAlert({
                alertType: "SIDECAR_DEAD",
                title: "RCS bridge is down",
                body:
                    fault.nextRetryMs > 0
                        ? `The Google Messages bridge keeps failing to start. Retrying every ${Math.round(fault.nextRetryMs / 60_000)} min — you may need to re-authenticate on the server dashboard.`
                        : "The Google Messages bridge could not be started. Check the server dashboard."
            }).catch(e => logger.error("push(rcs sidecar fault) failed", e));
        },
        logger
    });

    // Live RCS toggle: without this hook `start()` had exactly ONE call site (boot), so the
    // operator's most natural remedy — flip RCS off and back on — silently did nothing.
    // Mirrors the `autoCaffeinate` hook above.
    configBus.on("config-changed", changes => {
        if (changes.some(c => c.key === "rcsEnabled" || c.key === "rcsPingMinutes")) {
            void rcsSidecar.refresh().catch(e => logger.error("rcs sidecar refresh failed", e));
        }
    });

    // The RCS media byte cache (decrypt-once → serve-from-disk), SHARED by the download route (lazy
    // fill on first view) and the listener (EAGER fill the moment media arrives — see `prefetchMedia`
    // below — so a picture is captured while it's still fetchable from Google). Size-capped so the
    // eager fetch-everything can't grow the cache without bound.
    const rcsMediaCache = new RcsMediaCache({
        cacheDir: path.join(userDataPath, "cache", "rcs-media"),
        sidecar: rcsSidecar,
        lookup: mediaID => rcsCache.getAttachmentByMediaId(mediaID),
        logger
    });

    // "Keep macOS Awake" (config `autoCaffeinate`): runs a supervised `caffeinate` that holds a
    // power assertion for as long as it lives, so a headless server never idle-sleeps. Live toggle:
    // the config-changed hook below starts/stops it the moment the switch flips (no daemon restart).
    const caffeinate = new CaffeinateService({
        settings: () => ({ enabled: Boolean(configStore.getConfig().autoCaffeinate) }),
        logger
    });
    configBus.on("config-changed", changes => {
        if (changes.some(c => c.key === "autoCaffeinate")) caffeinate.refresh();
    });

    // "Auto Start Method" (config `autoStartMethod`): places/removes a per-user launchd LaunchAgent
    // in ~/Library/LaunchAgents so the Gator app starts at login ('login-item'). The Electron shell
    // hands us the app executable to launch via BBD_APP_EXE; a headless/dev run has none, so the
    // feature is a no-op there. The effect lands at the NEXT login — we deliberately don't
    // live-(un)load the agent that supervises this very app (see AutoStartService). Reconcile once
    // at boot (re-create a deleted plist / clear a stale one), then keep it in sync when the
    // dropdown flips. Legacy `autoStart` boolean changes are honored too — coerceLegacy folds that
    // key into `autoStartMethod` on read.
    // No StandardOut/ErrorPath: launchd requires the log dir to exist at spawn time (login),
    // but this server keeps logs in an in-memory buffer and doesn't guarantee that dir — a
    // missing path would make launchd refuse to start the job. Default (/dev/null) is safe.
    const autoStart = new AutoStartService({
        programPath: process.env.BBD_APP_EXE || undefined,
        logger
    });
    void autoStart.apply(configStore.getConfig().autoStartMethod);
    configBus.on("config-changed", changes => {
        if (changes.some(c => c.key === "autoStartMethod" || c.key === "autoStart")) {
            void autoStart.apply(configStore.getConfig().autoStartMethod);
        }
    });

    // Admin-gated RCS control ops (pairing + status) — thin proxies onto the sidecar's loopback
    // HTTP API. `adminOnly: true` restricts them to the trusted local dashboard (x-bbd-local-auth).
    registry.registerAll(
        buildRcsOperations({
            rcs: rcsSidecar,
            enabled: rcsEnabled,
            logger
        })
    );

    // The SINGLE `/events` consumer (merges the Prompt-4 alert relay + message/conversation
    // ingestion — only ONE stream connection). Runs as a supervised service (added below);
    // disabled bridge = no connection. Fans RCS messages out through the SAME sinks as iMessage:
    // socket (emitToAuthed), the webhook subscriber, and the shared push sink (FCM AEAD_GCM_V1).
    // Writes into `rcsCache` (declared before the registry so the read ops read the same store).
    const rcsListener = new RcsListener({
        source: rcsSidecar,
        enabled: rcsEnabled,
        cache: rcsCache,
        fanout: {
            emit: (event, data) => emitToAuthed(event, data),
            webhook: (type, dto) => webhookSubscriber.onEvent(type, dto),
            notify: pushMessageSink,
            // Typing relays through the SAME path as the iMessage helper's typing events (socket +
            // webhook), so RCS typing reaches clients in the identical shape.
            relayEvent: (event, data) => forwardHelperEvent(event, data),
            // A Google-side delivery failure (`failed` frame) → `message-send-error` on the app,
            // reusing the same emitter as the immediate-ack send path so both flip the bubble.
            sendError: (bubbleGuid, chatGuid, errorCode) => emitRcsSendError(bubbleGuid, chatGuid, errorCode)
        },
        // One push when the bridge drops (auth-expired / phone-offline / browser-inactive), deduped
        // by the listener so it fires only on the down-transition.
        notifyBridgeDown: pushBridgeAlert,
        // Eagerly cache each arriving attachment's bytes while still fetchable (keeps pictures loaded).
        prefetchMedia: mediaID => rcsMediaCache.prefetch(mediaID),
        logger
    });

    // The forward reconciler — the periodic "what does the phone have that I don't?" sweep.
    // DEFAULT OFF (`rcsReconcileEnabled`), and the flag is read fresh every tick so it can be
    // turned on and off on a live server with no redeploy and no restart of anything else.
    //
    // Recovered messages reuse the listener's sinks EXCEPT push: they reach socket + webhook so a
    // connected client updates immediately, but a four-day recovery must not fire four days of
    // notifications. (Today the backward backfill fans out nothing at all, so this is strictly
    // more than the existing history path does.)
    const rcsReconciler = new RcsReconciler({
        source: rcsSidecar,
        cache: rcsCache,
        enabled: rcsEnabled,
        reconcileEnabled: () => Boolean(configService.get().rcsReconcileEnabled),
        discoveryMinutes: () => Number(configService.get().rcsDiscoveryMinutes ?? 5),
        // Delegate to the listener, which already owns the conversation lookup + chat mapping.
        // It fans out to socket + webhook with push:false — see fanoutRecovered.
        onRecovered: (msg, isNew) => rcsListener.fanoutRecovered(msg, isNew),
        prefetchMedia: mediaID => rcsMediaCache.prefetch(mediaID),
        logger
    });

    // The listener owns the /events stream, so it is the only thing that sees the sidecar's
    // alerts — it forwards the two that matter to the reconciler.
    rcsListener.setReconcilerHooks({
        hintDiscovery: () => rcsReconciler.hintDiscovery(),
        setThrottled: on => rcsReconciler.setThrottled(on)
    });

    const certsDir = path.join(userDataPath, "certs");
    const certService = new CertificateService(certsDir, logger);
    let tlsApp: FastifyInstance | null = null;

    // Dedicated API-only listener for the zrok tunnel (audit F17). The tunnel must NOT proxy
    // the loopback `app` (which is mounted withUi:true → serves the admin SPA + the
    // unauthenticated /oauth/callback whose isLoopback guard is defeated by same-host tunnel
    // traffic). This instance is mounted withUi:false — JSON API only, no SPA, no callback —
    // and bound to loopback on an OS-assigned port; zrok targets THIS port instead.
    let tunnelApp: FastifyInstance | null = null;
    let tunnelPort = 0;

    // Let's Encrypt (dns-01 via Cloudflare). Reuses the Cloudflare DDNS token + zone; the
    // cert domain defaults to the configured serverAddress host. onCert hot-reloads the
    // running HTTPS listener on renewal (no restart) via the TLS socket's secure context.
    const acme = new AcmeService({
        certsDir,
        cert: certService,
        logger,
        settings: () => {
            const c = configStore.getConfig() as Record<string, unknown>;
            return {
                enabled: c.tlsMode === "letsencrypt",
                email: String(c.acmeEmail ?? ""),
                domain: String(c.tlsDomain ?? "") || hostFromServerAddress(c.serverAddress) || "",
                directoryUrl: c.acmeStaging ? LETS_ENCRYPT_STAGING : LETS_ENCRYPT_PRODUCTION,
                cloudflareToken: String(c.cloudflareDdnsApiToken ?? ""),
                cloudflareZone:
                    String(c.cloudflareDdnsZone ?? "") ||
                    (hostFromServerAddress(c.serverAddress)?.split(".").slice(-2).join(".") ?? "")
            };
        },
        onCert: material => {
            try {
                (tlsApp?.server as { setSecureContext?: (o: { key: string; cert: string }) => void } | undefined)?.setSecureContext?.(
                    { key: material.key, cert: material.cert }
                );
                logger.info("hot-reloaded the TLS listener with the renewed certificate");
            } catch (e) {
                logger.warn(`could not hot-reload TLS cert (a restart will pick it up): ${(e as Error)?.message ?? e}`);
            }
        }
    });

    // Describe the certificate the HTTPS listener is (or would be) serving, parsed from
    // the actual cert on disk — domain, expiry, issuer — for the UI's TLS status panel.
    const tlsInfo = (): Record<string, unknown> => {
        const c = configStore.getConfig() as Record<string, unknown>;
        const mode = String(c.tlsMode ?? "self-signed");
        const configuredDomain = String(c.tlsDomain ?? "") || hostFromServerAddress(c.serverAddress) || null;
        const certPath =
            mode === "letsencrypt"
                ? path.join(certsDir, "le-cert.pem")
                : mode === "custom"
                  ? String(c.tlsCertPath ?? "") || null
                  : path.join(certsDir, "cert.pem");

        let certExpiry: string | null = null;
        let issuer: string | null = null;
        let subjectAltName: string | null = null;
        let domain = configuredDomain;
        try {
            if (certPath && fs.existsSync(certPath)) {
                const x = new X509Certificate(fs.readFileSync(certPath));
                certExpiry = new Date(x.validTo).toISOString();
                const cn = /CN=([^\n,/]+)/.exec(x.issuer ?? "")?.[1] ?? null;
                issuer = cn ?? (x.issuer ? x.issuer.split("\n")[0]! : null);
                subjectAltName = x.subjectAltName ?? null;
                const subjectCn = /CN=([^\n,/]+)/.exec(x.subject ?? "")?.[1];
                if (subjectCn) domain = subjectCn;
            }
        } catch {
            /* unparseable cert — leave fields null */
        }
        return {
            enabled: Boolean(c.tlsEnabled),
            port: Number(c.tlsPort ?? 1235),
            mode,
            domain,
            customCert: Boolean(c.tlsCertPath && c.tlsKeyPath),
            hasCert: certExpiry != null,
            certExpiry,
            issuer,
            subjectAltName
        };
    };

    // The admin-command dispatcher — the UI's former-IPC channels over HTTP.
    registry.registerAll(
        buildAdminCommandOperations({
            configService,
            configStore,
            cloudflareDdns,
            zrok,
            acme,
            tlsInfo,
            firebaseSetup,
            chatReader,
            contacts,
            scheduledStore,
            webhookStore,
            transport,
            transportFt,
            helperInjector,
            stats: new StatsReader(chatDb),
            permissions: new MacPermissions(),
            version: BBD_VERSION,
            emit: (event, data) => emitToAuthed(event, data),
            // Backs the "Send Test Notification" dashboard button.
            testPush,
            // RCS bridge health for the `get-rcs-status` read channel (the app's Server Health
            // screen). Cached /status from the supervisor + last alert from the listener; never a
            // synchronous re-proxy into the sidecar.
            rcs: {
                enabled: rcsEnabled,
                isRunning: () => rcsSidecar.isRunning(),
                lastStatus: () => rcsSidecar.lastStatus(),
                lastAlert: () => rcsListener.lastAlert()
            },
            logger,
            logBuffer
        })
    );

    // Seed maxDeleteDate to the CURRENT max delete_date on first run / upgrade from a pre-P6 cursor
    // file, so the up-to-30-days of already-in-Recently-Deleted rows aren't replayed as
    // `message-deleted` (DeletedMessageReader / FileCursorStore). Lazy — only queried at load().
    const cursorStore = new FileCursorStore(path.join(userDataPath, "cursor.json"), {
        seedMaxDeleteDate: () => deletedMessageReader.currentMaxDeleteDate()
    });
    const listener = new IMessageListener(messageReader, cursorStore, domainBus, logger, deletedMessageReader);
    // A poll failure (transient SQLITE_BUSY/IOERR on chat.db) must not become an unhandled
    // rejection that crashes the daemon (audit F19) — log and let the next watcher tick retry.
    const watcher = new ChatDbWatcher(
        messagesDir,
        () => {
            listener.poll().catch(e => logger.error("chat.db poll failed (will retry on next change)", e));
        },
        // Shorten the FSEvents-drop backstop 60s → 5s (poll is a cheap incremental ROWID delta), and
        // cap debounce coalescing at 1s so a continuous WAL-commit stream can't defer pickup for long.
        { reconcileMs: 5_000, debounceMaxWaitMs: 1_000 }
    );

    const app = Fastify({ bodyLimit: API_BODY_LIMIT });

    wireMessageFanout(domainBus, {
        emit: (type, dto) => emitToAuthed(type, dto),
        webhook: (type, dto) => webhookSubscriber.onEvent(type, dto),
        logger,
        // Resolve the live message's chat association + sender handle from the raw row so the
        // emitted DTO carries chats[]/handle like the sync (query-messages) path does (audit
        // F1). The raw readSince row only has message-table columns, so batch-hydrate by ROWID
        // (chats) and handle_id (sender). One message per event → single-element batches.
        hydrate: row => {
            const rowId = Number(row["ROWID"]);
            const chats = Number.isFinite(rowId) ? chatReader.getChatsForMessages([rowId]).get(rowId) ?? [] : [];
            const handleId = Number(row["handle_id"]);
            const handle =
                Number.isFinite(handleId) && handleId > 0
                    ? handleReader.getHandlesByRowIds([handleId]).get(handleId) ?? null
                    : null;
            return { chats, handle };
        },
        // Only fresh inserts get a push; updates (edits/reactions hitting existing rows)
        // ride the socket/webhook sinks but shouldn't re-alert the device. Shared with the
        // RCS listener so both paths encrypt/deliver identically (audit F19).
        notify: pushMessageSink
    });

    // Mounts the API + attachment + firebase + health routes on a Fastify instance.
    // `withUi` controls whether the bundled admin SPA is served from this listener — we
    // serve it only on the loopback listener so the admin UI isn't exposed on the public
    // TLS endpoint (native clients use the API directly).
    const mountApiRoutes = (target: FastifyInstance, withUi: boolean): void => {
        // Stream uploads straight to disk (throwFileSizeLimit:false → an over-limit file is flagged,
        // not thrown, so the route returns a clean error). Loaded before listen(), so request.parts()
        // is available by the time requests arrive.
        target.register(fastifyMultipart, {
            throwFileSizeLimit: false,
            limits: { fileSize: ATTACHMENT_UPLOAD_LIMIT, files: 1, fields: 20 }
        });
        mountFastify(target, registry, { logger, auth });
        mountAttachmentRoutes(target, { streamer: attachmentStreamer, imageProcessor, auth });
        // Streamed attachment upload (large videos) — sends by on-disk path, never buffering base64.
        mountAttachmentUploadRoute(target, {
            sender,
            rcsSender,
            rcsActive: () => Boolean(rcsEnabled() && rcsSender),
            rcsReady: () => rcsSidecar.isRunning(),
            onRcsSendError: emitRcsSendError,
            // Share the send ops' dedup cache: the app retries uploads under the same tempGuid,
            // and an ack-lost retry must replay the first dispatch, not re-send the picture.
            idempotency: sendIdempotency,
            auth,
            logger,
            // Stage uploads next to the helper handshake (INSIDE the Messages container) so the
            // sandboxed helper can read the file it's asked to attach — a /var/folders temp is
            // outside the container and unreadable to it.
            imessageStagingDir: helperRendezvous(messagesContainer, "uploads")
        });
        // Group-chat photo SET (multipart image upload) — sends by on-disk path via the helper's
        // `update-group-photo`. The matching REMOVE is the DELETE operation in actionOperations.ts.
        mountGroupIconRoute(target, {
            sender,
            auth,
            logger,
            imessageStagingDir: helperRendezvous(messagesContainer, "uploads")
        });
        // RCS media bytes (Prompt 6) — its own path so the iMessage attachment route is untouched.
        // Streams decrypted bytes from the loopback sidecar with a fetched-once on-disk cache.
        mountRcsAttachmentRoutes(target, {
            cache: rcsCache,
            mediaCache: rcsMediaCache,
            enabled: rcsEnabled,
            auth,
            logger
        });
        mountContactAvatarRoutes(target, { contacts, auth });
        mountChatBackgroundRoutes(target, {
            chatReader,
            messagesDir,
            cacheDir: path.join(userDataPath, "cache", "backgrounds"),
            auth
        });
        // The OAuth callback + the static admin SPA are LOCAL-UI-ONLY surfaces (audit F17):
        // Google only ever redirects to the loopback 127.0.0.1 callback, and the admin SPA must
        // never be reachable through a public tunnel/TLS endpoint. Gating both on `withUi`
        // means the tunnel/TLS API instances (mounted withUi:false) expose ONLY the
        // password/local-token-guarded JSON API — not the unauthenticated callback (whose
        // isLoopback(request.ip) guard is meaningless for same-host tunnel traffic) nor the SPA.
        if (withUi) mountFirebaseSetupRoutes(target, firebaseSetup);
        // Unauthenticated liveness/readiness probe for the shell/launchd watchdog.
        // Leaks only liveness + whether the chat.db read path is degraded — no secrets.
        target.get("/api/v1/health", async () => ({
            ok: true,
            degraded: readPathDegraded,
            uptimeMs: Date.now() - bootAt
        }));
        if (withUi && options.serveUiFrom) serveStaticUi(target, options.serveUiFrom);
    };

    const httpService: Service = {
        name: "http",
        async start() {
            mountApiRoutes(app, true);
            await app.listen({ port, host: bindHost });
            const addr = app.server.address();
            if (addr && typeof addr === "object") boundPort = addr.port;
            plainIo = new SocketServer(app.server, { allowEIO3: true });
            mountSocket(plainIo, registry, { logger, auth });
            logger.info(`API listening on ${bindHost}:${boundPort}`);
        },
        async stop() {
            plainIo?.close();
            await app.close();
        }
    };

    // Optional built-in TLS listener for remote clients (audit S4 / restored self-signed
    // HTTPS capability). Binds 0.0.0.0 with a self-signed (or user-supplied) cert so the
    // daemon can terminate TLS itself instead of requiring an external reverse proxy.
    const tlsService: Service = {
        name: "tls",
        async start() {
            const c = configStore.getConfig();
            if (!c.tlsEnabled) return;
            const host = hostFromServerAddress(c.serverAddress);

            // Acquire the cert for the configured mode, but NEVER let a TLS misconfig
            // (e.g. Let's Encrypt selected before an email/domain is saved) crash the whole
            // daemon: on failure, fall back to a self-signed cert so HTTPS still comes up;
            // if even that fails, skip the HTTPS listener and keep serving over loopback.
            let material;
            try {
                if (c.tlsMode === "custom" || (c.tlsCertPath && c.tlsKeyPath)) {
                    material = certService.loadFrom(c.tlsCertPath, c.tlsKeyPath);
                } else if (c.tlsMode === "letsencrypt") {
                    // Issue (or load a still-valid) Let's Encrypt cert, then keep it renewed.
                    material = await acme.ensure();
                    acme.startRenewal();
                } else {
                    material = await certService.ensureSelfSigned("Gator", host ? [host] : []);
                }
            } catch (e) {
                logger.warn(
                    `TLS '${c.tlsMode}' setup failed (${(e as Error)?.message ?? e}); falling back to a self-signed certificate`
                );
                try {
                    material = await certService.ensureSelfSigned("Gator", host ? [host] : []);
                } catch (e2) {
                    logger.error(
                        `self-signed TLS fallback also failed (${(e2 as Error)?.message ?? e2}); HTTPS listener disabled`
                    );
                    return;
                }
            }

            tlsApp = Fastify({ https: { key: material.key, cert: material.cert }, bodyLimit: API_BODY_LIMIT });
            mountApiRoutes(tlsApp, false);
            await tlsApp.listen({ port: c.tlsPort, host: "0.0.0.0" });
            tlsIo = new SocketServer(tlsApp.server, { allowEIO3: true });
            mountSocket(tlsIo, registry, { logger, auth });
            logger.info(`TLS API (${c.tlsMode}) listening on 0.0.0.0:${c.tlsPort}`);
        },
        async stop() {
            acme.stop();
            tlsIo?.close();
            await tlsApp?.close();
        }
    };

    // Dedicated API-only listener the zrok tunnel proxies to (audit F17). Loopback-bound on an
    // OS-assigned port, mounted withUi:false — no admin SPA, no /oauth/callback — so a public
    // tunnel can never reach those local-only surfaces. Started before zrok so its port is set
    // when zrok reads its settings. Cheap (one extra loopback listener); kept always-on so
    // enabling the tunnel at runtime needs no restart.
    const tunnelService: Service = {
        name: "tunnel-api",
        async start() {
            tunnelApp = Fastify({ bodyLimit: API_BODY_LIMIT });
            mountApiRoutes(tunnelApp, false);
            await tunnelApp.listen({ port: 0, host: "127.0.0.1" });
            const addr = tunnelApp.server.address();
            if (addr && typeof addr === "object") tunnelPort = addr.port;
            const io = new SocketServer(tunnelApp.server, { allowEIO3: true });
            mountSocket(io, registry, { logger, auth });
            tunnelIoRef.current = io;
            logger.info(`tunnel API (no UI) listening on 127.0.0.1:${tunnelPort}`);
        },
        async stop() {
            tunnelIoRef.current?.close();
            tunnelIoRef.current = null;
            await tunnelApp?.close();
        }
    };

    const transportService: Service = {
        name: "private-api",
        start: () => transport.start(),
        stop: () => transport.stop()
    };

    const transportFtService: Service = {
        name: "private-api-ft",
        start: () => transportFt.start(),
        stop: () => transportFt.stop()
    };

    // Starts the inject loops (non-blocking). Ordered AFTER both transports so the sockets +
    // rendezvous files exist before we relaunch Messages/FaceTime (which read them on connect).
    const injectorService: Service = {
        name: "helper-injector",
        start: () => helperInjector.start(),
        stop: () => helperInjector.stop()
    };

    const schedulerService: Service = {
        name: "scheduler",
        start: () => scheduler.start(),
        stop: () => scheduler.stop()
    };

    const messageBackupBgService: Service = {
        name: "message-backup",
        start: () => messageBackupService.start(),
        stop: () => messageBackupService.stop()
    };

    const ddnsService: Service = {
        name: "cloudflare-ddns",
        start: () => cloudflareDdns.start(),
        stop: () => cloudflareDdns.stop()
    };

    // Warm + periodically refresh the FindMy friends cache. start() is void + best-effort
    // (swallows a missing key / disconnected helper) so it never rolls back Supervisor.start().
    // Also honors `open_findmy_on_startup`: briefly launch Find My.app so Apple refreshes the
    // device/item coordinate caches at boot. Best-effort + fire-and-forget so it never blocks or
    // fails startup (the friends cache warm is the load-bearing part).
    const findMyService: Service = {
        name: "findmy",
        start: () => {
            const cfg = configStore.getConfig() as Record<string, unknown>;
            if (Boolean(cfg.openFindmyOnStartup ?? cfg.open_findmy_on_startup)) {
                findMyLauncher.launchAndHide().catch(e => logger.warn("open-findmy-on-startup failed", e));
            }
            return findmy.start();
        },
        stop: () => findmy.stop()
    };

    const zrokService: Service = {
        name: "zrok",
        start: () => zrok.start(),
        stop: () => zrok.stop()
    };

    const readPathService: Service = {
        name: "read-path",
        start: async () => {
            // Nothing to read/watch without chat.db; the daemon still serves everything else.
            if (readPathDegraded) return;
            await listener.init();
            watcher.start();
        },
        stop: () => {
            if (!readPathDegraded) watcher.stop();
        }
    };

    const daemon = new Daemon({
        // tunnelService is ordered BEFORE zrokService so its loopback port is bound when zrok
        // reads `backendTarget` from settings (audit F17).
        services: [
            transportService,
            transportFtService,
            injectorService,
            httpService,
            tlsService,
            tunnelService,
            schedulerService,
            messageBackupBgService,
            readPathService,
            ddnsService,
            findMyService,
            caffeinate,
            zrokService,
            // RCS sidecar last: it depends on nothing else and its start() no-ops unless
            // rcsEnabled (like zrok), so it never blocks/rolls back the core services.
            rcsSidecar,
            // The listener is ordered AFTER the sidecar so the child is (being) spawned first;
            // its start() returns immediately and the read loop reconnects until /events answers.
            rcsListener,
            // The reconciler last of all. Its timer starts unconditionally but every tick returns
            // immediately unless BOTH rcsEnabled and rcsReconcileEnabled (default false) are on,
            // so starting it here costs nothing until the flag is flipped — which is what makes
            // the flag a live on/off switch rather than a redeploy.
            rcsReconciler
        ],
        hostPlatform: host,
        logger
    });
    await daemon.start();

    return {
        daemon,
        get port() {
            return boundPort;
        },
        shellSettings: readShellSettings(configStore.getConfig() as unknown as Record<string, unknown>),
        stop: () => daemon.stop()
    };
}
