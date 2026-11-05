import { z } from "zod";
import {
    AUTO_START_METHOD_VALUES,
    CONFIG_PORT_MAX,
    CONFIG_PORT_MIN,
    isAcceptedConfigPatchKey,
    LEGACY_AUTO_START_METHOD_VALUES,
    LEGACY_TUNNEL_PROVIDER_VALUES,
    MESSAGE_BACKUP_DESTINATION_TYPE_VALUES,
    MESSAGE_BACKUP_INTERVAL_VALUES,
    RCS_PING_MINUTES_MAX,
    RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS,
    RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS,
    RETIRED_ZROK_CONFIG_KEYS,
    RETIRED_ZROK_TOKEN_CONFIG_KEYS,
    SETUP_STATE_VALUES,
    TLS_MODE_VALUES,
    TUNNEL_PROVIDER_VALUES,
    WholeNumberSchema
} from "@bluebubbles/admin-contract";
import {
    CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
} from "./cloudflareDdnsPolicy";

/**
 * The declarative config schema.
 *
 * Replaces the legacy `handleConfigUpdate` chain and the stringly-typed config DB
 * with one validated, defaulted, typed source of truth. Reading config that has
 * been `parse`d guarantees every field is present and correctly typed; the reconcile
 * loop (ConfigService) diffs and broadcasts changes.
 */

export const ProviderNameSchema = z.enum(["fcm", "webpush"]);

/** Primary listener port shared by canonical runtime config and its legacy dashboard alias. */
const SocketPortSchema = z.number().int().min(CONFIG_PORT_MIN).max(CONFIG_PORT_MAX);

/**
 * Public-address storage shape shared by canonical config and its legacy dashboard alias.
 * Secure-URL policy stays at ConfigService so historical strings remain boot-recoverable.
 */
const ServerAddressSchema = z.string();

/** Historical proxy labels are open-ended; null is the reviewed explicit-clear value. */
export const ProxyServiceSchema = z.string().nullable();

/** Legacy UI preference; absence remains distinct and the dashboard defaults it to false. */
const StartViaTerminalSchema = z.boolean();

/** Retired pre-daemon HTTPS toggle; retained only as a typed compatibility leaf. */
const UseCustomCertificateSchema = z.boolean();

/** Boot-and-live shell preference; absence remains distinct and all consumers default it to false. */
const HideDockIconSchema = z.boolean();

/** Boot-only shell preference; absence remains distinct and the current shell defaults it to false. */
const StartMinimizedSchema = z.boolean();

/** Shipped FaceTime event-mode flag; runtime disposition remains separate compatibility work. */
const FaceTimeCallingSchema = z.boolean();

/** Find My startup preference shared by canonical runtime config and its legacy dashboard alias. */
const OpenFindmyOnStartupSchema = z.boolean();

/** Legacy Keep Awake dashboard alias; canonical runtime settings remain authoritative. */
const AutoCaffeinateAliasSchema = z.boolean();

/** Legacy auto-start toggle shared by canonical migration state and its dashboard alias. */
const AutoStartSchema = z.boolean();

/** Current host-login modes accepted by the canonical runtime setting. */
const AutoStartMethodSchema = z.enum(AUTO_START_METHOD_VALUES);

/** Exact auto-start method values shipped by the retired dashboard/database contract. */
const LegacyAutoStartMethodAliasSchema = z.enum(LEGACY_AUTO_START_METHOD_VALUES);

/** Messages Private API opt-in shared by canonical runtime config and its dashboard alias. */
const EnablePrivateApiSchema = z.boolean();

/** FaceTime Private API opt-in shared by canonical runtime config and its dashboard alias. */
const EnableFtPrivateApiSchema = z.boolean();

/** Current tunnel modes accepted by the daemon's runtime authority. */
const TunnelProviderSchema = z.enum(TUNNEL_PROVIDER_VALUES);

/** Exact compatibility labels recognized by the dashboard, including removed Cloudflare mode. */
const LegacyTunnelProviderAliasSchema = z.enum(LEGACY_TUNNEL_PROVIDER_VALUES);

/** Public Zrok admission shared by the two historical runtime spellings. */
const ZrokEnabledSchema = z.boolean();

/** Built-in HTTPS admission shared by canonical runtime config and its dashboard alias. */
const TlsEnabledSchema = z.boolean();

/** Built-in HTTPS listener port shared by canonical runtime config and its dashboard alias. */
const TlsPortSchema = z.number().int().min(CONFIG_PORT_MIN).max(CONFIG_PORT_MAX);

/** Built-in HTTPS certificate source shared by canonical runtime config and its dashboard alias. */
const TlsModeSchema = z.enum(TLS_MODE_VALUES);

/** Built-in HTTPS certificate/key paths shared by canonical runtime config and dashboard aliases. */
const TlsCertificateFilePathSchema = z.string();

/** Message Backup scheduler admission shared by canonical runtime config and its dashboard alias. */
const MessageBackupEnabledSchema = z.boolean();

/** Message Backup destination mode shared by canonical runtime config and its dashboard alias. */
const MessageBackupDestinationTypeSchema = z.enum(MESSAGE_BACKUP_DESTINATION_TYPE_VALUES);

/** Message Backup folder path shared by canonical runtime config and its legacy dashboard alias. */
const MessageBackupFolderPathSchema = z.string();

/**
 * Message Backup SMB address storage shape shared by canonical config and its dashboard alias.
 * Credential-free URL policy remains at ConfigService, sanitizeConfig, and the mount boundary so
 * historical strings stay boot-compatible and recoverable without becoming public or mountable.
 */
const MessageBackupSmbUrlSchema = z.string();

/** Message Backup SMB username shared by canonical runtime config and its legacy dashboard alias. */
const MessageBackupSmbUsernameSchema = z.string();

/** Message Backup SMB credential shared by the canonical vault path and its write-only alias. */
const MessageBackupSmbPasswordSchema = z.string();

/** Message Backup cadence shared by canonical runtime config and its legacy dashboard alias. */
const MessageBackupIntervalSchema = z.enum(MESSAGE_BACKUP_INTERVAL_VALUES);

/** Message Backup snapshot retention shared by canonical runtime config and its dashboard alias. */
const MessageBackupRetainSnapshotsSchema = WholeNumberSchema.min(1);

/** ACME account email shared by canonical runtime config and its legacy dashboard alias. */
const AcmeEmailSchema = z.string();

/** ACME directory selection shared by canonical runtime config and its legacy dashboard alias. */
const AcmeStagingSchema = z.boolean();

/** Cloudflare DDNS enablement shared by canonical runtime config and its legacy dashboard alias. */
const CloudflareDdnsEnabledSchema = z.boolean();

/** Cloudflare API credential shared by the canonical vault path and its write-only alias. */
const CloudflareDdnsApiTokenSchema = z.string();

/** Cloudflare DDNS record name shared by canonical runtime config and its legacy dashboard alias. */
const CloudflareDdnsRecordSchema = z.string();

/** Cloudflare DDNS zone name shared by canonical runtime config and its legacy dashboard alias. */
const CloudflareDdnsZoneSchema = z.string();

/** Cloudflare DDNS proxy mode shared by canonical runtime config and its legacy dashboard alias. */
const CloudflareDdnsProxiedSchema = z.boolean();

/** Cloudflare DDNS cadence shared by canonical runtime config and its legacy dashboard alias. */
const CloudflareDdnsIntervalSecondsSchema = z
    .number()
    .finite()
    .int()
    .min(CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS)
    .max(CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS);

/** RCS recovered-history admission shared by canonical runtime config and its legacy dashboard alias. */
const RcsReconcileEnabledSchema = z.boolean();
/** FP-006 owner switch for the restored iMessage helper features; see IMessageRestoredFeatures.ts. */
const IMessageRestoredFeaturesEnabledSchema = z.boolean();

/** FCM payload-encryption gate shared by canonical runtime config and its legacy dashboard alias. */
const EncryptComsSchema = z.boolean();

/** RCS discovery cadence shared by canonical runtime config and its legacy dashboard alias. */
const RcsDiscoveryMinutesSchema = WholeNumberSchema.min(1);

/**
 * libgm accepts whole-minute liveness pings in [1 minute, 4 hours). Keep the user-visible
 * configuration inside that effective range instead of persisting a value the sidecar ignores.
 */
const RcsPingMinutesSchema = z.number().int().min(1).max(RCS_PING_MINUTES_MAX);

/** The exact pre-range policy, used only to recognize values an older build validly persisted. */
const PreviouslyAcceptedRcsPingMinutesSchema = WholeNumberSchema.min(1);

/**
 * Remaining product-independent dashboard aliases and the exact schemas shared with their
 * canonical runtime fields. Keep this table leaf-oriented: persisted repair may retire one
 * malformed projection without changing either healthy siblings or canonical runtime authority.
 */
const ProductIndependentAliasSchemas = {
    tls_domain: z.string(),
    rcs_enabled: z.boolean(),
    rcs_ping_minutes: RcsPingMinutesSchema
} as const;

/** Legacy dashboard logging aliases; canonical runtime settings remain authoritative. */
const PersistLogsAliasSchema = z.boolean();
const ErrorLogIngestionEnabledAliasSchema = z.boolean();
/** Legacy dashboard alias for the Apple screening exposure switch. */
const ExposeAppleScreeningAliasSchema = z.boolean();

/** Version of the JSON configuration payload stored in the `config` row. */
export const CURRENT_CONFIG_SCHEMA_VERSION = 1 as const;

/** Authoritative first-run state. Legacy tutorial booleans are migrated into this field. */
export const SetupStateSchema = z.enum(SETUP_STATE_VALUES);
export type SetupState = z.infer<typeof SetupStateSchema>;

/**
 * The final reviewed spellings that previously depended on the root passthrough surface.
 *
 * Keep every leaf optional: none receives an alias default, and the two Zrok leaves retain their
 * historical absence semantics. Generic unknown-field handling remains a separate migration batch.
 */
const RemainingAcceptedConfigSchemas = {
    config_schema_version: z.literal(CURRENT_CONFIG_SCHEMA_VERSION),
    setup_state: SetupStateSchema,
    tutorialIsDone: z.boolean(),
    tutorial_is_done: z.boolean(),
    cloudflare_ddns_api_token: CloudflareDdnsApiTokenSchema,
    message_backup_smb_password: MessageBackupSmbPasswordSchema,
    enableZrok: ZrokEnabledSchema,
    enable_zrok: ZrokEnabledSchema
} as const;

/** Whether a payload came from an absent row or an already-persisted installation. */
export type ConfigPayloadProvenance = "fresh" | "persisted";

const NotificationsConfigShape = z
    .object({
        /**
         * The default provider new devices register against. **FCM** (Firebase Cloud
         * Messaging) is the push path for the BlueBubbles app, delivered via the HTTP
         * v1 API from an uploaded service account. Web Push is an opt-in browser provider.
         */
        defaultProvider: ProviderNameSchema.default("fcm"),
        fcm: z
            .object({
                enabled: z.boolean().default(true),
                /**
                 * The Firebase service-account JSON (HTTP v1). Holds a private key, so it
                 * is stripped from the authenticated config API (see coreOperations).
                 * Stored as the parsed object or the raw string; {@link parseServiceAccount}
                 * accepts either.
                 */
                serviceAccount: z.unknown().optional(),
                /**
                 * The user's own Google OAuth client (a "Desktop app" client ID, no secret)
                 * for the automatic setup flow. Optional: when unset, only the manual
                 * service-account upload is available.
                 */
                oauthClientId: z.string().optional(),
                /** Only needed if the OAuth client is a "Web application" type. */
                oauthClientSecret: z.string().optional()
            })
            .prefault({}),
        webpush: z
            .object({
                enabled: z.boolean().default(false),
                vapidPublicKey: z.string().optional(),
                vapidPrivateKey: z.string().optional(),
                vapidSubject: z.string().optional()
            })
            .prefault({})
    })
    .prefault({});

/**
 * Tolerate config persisted by an earlier build: a stored `defaultProvider` of
 * `"unifiedpush"` (the removed provider) would otherwise fail the enum and crash the
 * daemon on boot. Remap it to `"fcm"` and drop the dead `unifiedpush` sub-object
 * before validating.
 */
export const NotificationsConfigSchema = z.preprocess(val => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
        const v = { ...(val as Record<string, unknown>) };
        if (v.defaultProvider === "unifiedpush") v.defaultProvider = "fcm";
        delete v.unifiedpush;
        return v;
    }
    return val;
}, NotificationsConfigShape);

const ConfigSchemaCore = z
    .object({
        // Deliberately required rather than field-defaulted: persisted payloads must pass through
        // migrateConfigPayload, where row provenance can be considered before defaults erase it.
        configSchemaVersion: z.literal(CURRENT_CONFIG_SCHEMA_VERSION),
        // Projection-only schema metadata. The canonical field above remains the sole version
        // authority, including future-version rejection before any persisted rewrite.
        config_schema_version: RemainingAcceptedConfigSchemas.config_schema_version.optional(),
        setupState: SetupStateSchema,
        // Projection-only setup metadata. Direct dashboard writes canonicalize this spelling before
        // storage; a raw persisted alias never overrides the canonical setup decision.
        setup_state: RemainingAcceptedConfigSchemas.setup_state.optional(),
        // Temporary setup compatibility leaves. Persisted rows migrate valid v0 booleans into
        // setupState and remove both spellings; direct current callers retain valid typed values.
        tutorialIsDone: RemainingAcceptedConfigSchemas.tutorialIsDone.optional(),
        tutorial_is_done: RemainingAcceptedConfigSchemas.tutorial_is_done.optional(),
        socketPort: SocketPortSchema.default(1234),
        socket_port: SocketPortSchema.optional(),
        serverAddress: ServerAddressSchema.default(""),
        server_address: ServerAddressSchema.optional(),
        password: z.string().default(""),
        autoCaffeinate: z.boolean().default(false),
        auto_caffeinate: AutoCaffeinateAliasSchema.optional(),
        // Legacy on/off auto-start toggle. Superseded by `autoStartMethod` below (coerceLegacy
        // migrates a stored canonical `autoStart: true` forward only when the method is absent).
        // Keep the snake alias independent so typing storage cannot create a host login item.
        autoStart: AutoStartSchema.default(false),
        auto_start: AutoStartSchema.optional(),
        // "Auto Start Method" — the dropdown. The UI writes snake_case `auto_start_method`;
        // set-config camelCases it to `autoStartMethod`. 'unset' = off, 'login-item' = start at
        // login. (A former 'launch-agent'/crash-persistent option was removed — coerceLegacy folds
        // it into 'login-item'.) Consumed by AutoStartService (host-platform/autoStart.ts) via the
        // config-changed bus in backend.ts.
        autoStartMethod: AutoStartMethodSchema.default("unset"),
        // Preserve the exact retired values for legacy projection only. The alias is never promoted
        // into canonical host authority; current UI normalization owns its display compatibility.
        auto_start_method: LegacyAutoStartMethodAliasSchema.optional(),
        // Retain historical values so an older saved `true` remains visible and can be turned off.
        // Neither spelling has runtime authority, and the public write path rejects new `true` values.
        enablePrivateApi: EnablePrivateApiSchema.default(false),
        enable_private_api: EnablePrivateApiSchema.optional(),
        enableFtPrivateApi: EnableFtPrivateApiSchema.default(false),
        // Retained projection-only spelling for disabling an older FaceTime value.
        enable_ft_private_api: EnableFtPrivateApiSchema.optional(),
        // Retained as a typed persistence/client-compatibility field. Sensitive FCM payloads no
        // longer derive a key from the shared password: enrolled devices use their random V2 key,
        // while devices without one receive metadata-only wakes regardless of this legacy toggle.
        encryptComs: EncryptComsSchema.default(false),
        encrypt_coms: EncryptComsSchema.optional(),
        // Cloudflare tunnel was removed as an option; a legacy stored "cloudflare" is
        // coerced to "none" by parseConfig's preprocess so it can't fail the enum on boot.
        tunnelProvider: TunnelProviderSchema.default("none"),
        // Preserve the four dashboard compatibility values for projection only. The alias is never
        // promoted into canonical tunnel authority or normalized from "cloudflare" to "none".
        tunnel_provider: LegacyTunnelProviderAliasSchema.optional(),
        // Both historical enablement spellings still have live runtime authority. Type them
        // independently without adding defaults or changing canonical/alias collision behavior.
        enableZrok: RemainingAcceptedConfigSchemas.enableZrok.optional(),
        enable_zrok: RemainingAcceptedConfigSchemas.enable_zrok.optional(),
        // Both spellings remain typed while the legacy dashboard compatibility boundary exists.
        // Do not narrow this to an enum: older builds persisted several provider display labels.
        proxyService: ProxyServiceSchema.optional(),
        proxy_service: ProxyServiceSchema.optional(),
        // The current dashboard still reads and writes the snake_case spelling. Type both leaves
        // without inventing a daemon/shell effect or changing healthy legacy collision behavior.
        startViaTerminal: StartViaTerminalSchema.optional(),
        start_via_terminal: StartViaTerminalSchema.optional(),
        // The retired server used this flag to switch its main Dynamic-DNS listener to HTTPS. The
        // current daemon's separate TLS listener is controlled only by tlsEnabled/tlsMode below.
        // Type both historical leaves without mapping them onto that security-sensitive runtime.
        useCustomCertificate: UseCustomCertificateSchema.optional(),
        use_custom_certificate: UseCustomCertificateSchema.optional(),
        // Preserve the shell's canonical-only boot/live read and the dashboard's legacy alias
        // projection; typing storage must not make an alias-only persisted value hide the Dock.
        hideDockIcon: HideDockIconSchema.optional(),
        hide_dock_icon: HideDockIconSchema.optional(),
        // Preserve the shell's canonical-only boot read and the dashboard's legacy alias projection;
        // this slice types storage but does not reconcile those established consumer semantics.
        startMinimized: StartMinimizedSchema.optional(),
        start_minimized: StartMinimizedSchema.optional(),
        // This shipped setting selected legacy versus lifecycle FaceTime events in the retired
        // backend. Keep both public spellings typed without inventing behavior in the new daemon.
        facetimeCalling: FaceTimeCallingSchema.optional(),
        facetime_calling: FaceTimeCallingSchema.optional(),
        // Cloudflare dynamic DNS — keep a custom-domain A record pointed at the
        // server's current public IP (for a home/dynamic-IP server). Flat keys so the
        // UI's snake_case <-> camelCase mapping round-trips them like the other config.
        cloudflareDdnsEnabled: CloudflareDdnsEnabledSchema.default(false),
        cloudflare_ddns_enabled: CloudflareDdnsEnabledSchema.optional(),
        cloudflareDdnsApiToken: CloudflareDdnsApiTokenSchema.default(""),
        // Accepted only as a write compatibility leaf. Generic admin writes map it to the
        // canonical vault path, while raw persisted aliases are cleanup-only.
        cloudflare_ddns_api_token: RemainingAcceptedConfigSchemas.cloudflare_ddns_api_token.optional(),
        cloudflareDdnsRecord: CloudflareDdnsRecordSchema.default(""),
        cloudflare_ddns_record: CloudflareDdnsRecordSchema.optional(),
        cloudflareDdnsZone: CloudflareDdnsZoneSchema.default(""),
        cloudflare_ddns_zone: CloudflareDdnsZoneSchema.optional(),
        cloudflareDdnsProxied: CloudflareDdnsProxiedSchema.default(false),
        cloudflare_ddns_proxied: CloudflareDdnsProxiedSchema.optional(),
        cloudflareDdnsIntervalSeconds: CloudflareDdnsIntervalSecondsSchema.default(
            CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS
        ),
        cloudflare_ddns_interval_seconds: CloudflareDdnsIntervalSecondsSchema.optional(),
        // Built-in TLS: when enabled, bbd serves HTTPS on tlsPort (0.0.0.0) for remote
        // clients, in addition to the primary plain-HTTP listener (loopback by default, or
        // all interfaces after an explicit LAN choice).
        tlsEnabled: TlsEnabledSchema.default(false),
        // Preserve the dashboard's historical wire spelling as projection-only storage. Only the
        // canonical setting may expose the dedicated HTTPS listener on all network interfaces.
        tls_enabled: TlsEnabledSchema.optional(),
        tlsPort: TlsPortSchema.default(1235),
        // Preserve the dashboard's historical wire spelling as projection-only storage. Only the
        // canonical setting selects the dedicated HTTPS listener's next-boot port.
        tls_port: TlsPortSchema.optional(),
        // How the cert is sourced: a self-signed cert (default; triggers client trust
        // warnings), a real Let's Encrypt cert via the Cloudflare dns-01 challenge, or a
        // user-supplied cert/key on disk.
        tlsMode: TlsModeSchema.default("self-signed"),
        // Preserve the dashboard's historical wire spelling as projection-only storage. Only the
        // canonical setting selects the certificate source used by the HTTPS listener.
        tls_mode: TlsModeSchema.optional(),
        tlsCertPath: TlsCertificateFilePathSchema.default(""),
        // Preserve the dashboard's historical wire spelling as projection-only storage. Only the
        // canonical path can select the certificate file read when the HTTPS listener starts.
        tls_cert_path: TlsCertificateFilePathSchema.optional(),
        tlsKeyPath: TlsCertificateFilePathSchema.default(""),
        // Preserve the dashboard's historical wire spelling as projection-only storage. Only the
        // canonical path can select the private-key file read when the HTTPS listener starts.
        tls_key_path: TlsCertificateFilePathSchema.optional(),
        // The certificate domain (CN/SAN). Empty -> derived from serverAddress's host.
        tlsDomain: ProductIndependentAliasSchemas.tls_domain.default(""),
        // Preserve the exact historical projection string. Only the canonical domain participates
        // in certificate identity selection or issuance.
        tls_domain: ProductIndependentAliasSchemas.tls_domain.optional(),
        // Let's Encrypt (dns-01): the account email and a staging toggle for testing.
        // Issuance reuses the Cloudflare DDNS token + zone for the _acme-challenge record.
        acmeEmail: AcmeEmailSchema.default(""),
        acme_email: AcmeEmailSchema.optional(),
        acmeStaging: AcmeStagingSchema.default(false),
        acme_staging: AcmeStagingSchema.optional(),
        // RCS bridge (Google Messages web-pairing sidecar). Off by default — enabling it
        // spawns the supervised `gator-rcs` child (see rcs/RcsSidecarService.ts). rcsPingMinutes
        // is the libgm liveness-ping cadence handed to the sidecar (NotifyDittoActivity default 20).
        rcsEnabled: ProductIndependentAliasSchemas.rcs_enabled.default(false),
        // Keep the dashboard projection independent: only the canonical value starts or stops the
        // supervised sidecar.
        rcs_enabled: ProductIndependentAliasSchemas.rcs_enabled.optional(),
        rcsPingMinutes: ProductIndependentAliasSchemas.rcs_ping_minutes.default(20),
        // Keep the dashboard projection independent: only the canonical cadence can restart or
        // configure the supervised sidecar.
        rcs_ping_minutes: ProductIndependentAliasSchemas.rcs_ping_minutes.optional(),
        // The forward reconciler (rcs/RcsReconciler.ts) — the periodic "what does the phone have
        // that I don't?" sweep. DEFAULT FALSE ON PURPOSE: it is the first RCS component that
        // WRITES recovered history rather than only recording facts. It shipped dark at first; since
        // the Nov 2026 review it is on by default, because the live stream alone loses any text that
        // arrives while the sidecar restarts. Turning it off needs no redeploy and no restart.
        rcsReconcileEnabled: RcsReconcileEnabledSchema.default(true),
        rcs_reconcile_enabled: RcsReconcileEnabledSchema.optional(),
        // FP-006: the owner's switch for the restored iMessage features (group tapbacks, replies,
        // edits, effects, read state, cards, multi-file attachments, subjects). DEFAULT FALSE. Each
        // feature is advertised only when this is on AND the running helper is a listed FP-006
        // build (private-api/IMessageRestoredFeatures.ts). Read on every server-info and request.
        imessageRestoredFeaturesEnabled: IMessageRestoredFeaturesEnabledSchema.default(false),
        imessage_restored_features_enabled: IMessageRestoredFeaturesEnabledSchema.optional(),
        // Minutes between conversation-list discoveries. The sweep itself runs every 60s off
        // stored state; this only bounds how often we re-ask the phone for the conversation list.
        rcsDiscoveryMinutes: RcsDiscoveryMinutesSchema.default(5),
        rcs_discovery_minutes: RcsDiscoveryMinutesSchema.optional(),
        // Briefly launch Find My.app at startup so Apple refreshes the device/item coordinate
        // caches (the only lever on macOS 14.4+). The dashboard persists the snake_case
        // `open_findmy_on_startup`; this typed key is what the daemon reads.
        openFindmyOnStartup: OpenFindmyOnStartupSchema.default(false),
        open_findmy_on_startup: OpenFindmyOnStartupSchema.optional(),
        // Message backup — periodic archive of chat.db snapshots, per-conversation JSON
        // exports, and incremental attachment copies to a local folder or an SMB share the
        // daemon mounts itself (message-backup/MessageBackupService.ts). Flat keys so the
        // UI's snake_case <-> camelCase mapping round-trips them like the other config.
        messageBackupEnabled: MessageBackupEnabledSchema.default(false),
        message_backup_enabled: MessageBackupEnabledSchema.optional(),
        messageBackupDestinationType: MessageBackupDestinationTypeSchema.default("folder"),
        message_backup_destination_type: MessageBackupDestinationTypeSchema.optional(),
        messageBackupFolderPath: MessageBackupFolderPathSchema.default(""),
        message_backup_folder_path: MessageBackupFolderPathSchema.optional(),
        // e.g. "smb://server/share" (a Windows-style "//server/share" is normalized on use).
        messageBackupSmbUrl: MessageBackupSmbUrlSchema.default(""),
        message_backup_smb_url: MessageBackupSmbUrlSchema.optional(),
        messageBackupSmbUsername: MessageBackupSmbUsernameSchema.default(""),
        message_backup_smb_username: MessageBackupSmbUsernameSchema.optional(),
        // Vaulted in the macOS Keychain (VaultedConfigStore) and stripped from every
        // config read path (sanitize.ts).
        messageBackupSmbPassword: MessageBackupSmbPasswordSchema.default(""),
        // Accepted only as a write compatibility leaf. Generic admin writes map it to the
        // canonical vault path, while raw persisted aliases are cleanup-only.
        message_backup_smb_password: RemainingAcceptedConfigSchemas.message_backup_smb_password.optional(),
        messageBackupInterval: MessageBackupIntervalSchema.default("daily"),
        message_backup_interval: MessageBackupIntervalSchema.optional(),
        messageBackupRetainSnapshots: MessageBackupRetainSnapshotsSchema.default(7),
        message_backup_retain_snapshots: MessageBackupRetainSnapshotsSchema.optional(),
        // Warn/error/fatal lines always go to the rolling file in the app's logs dir. When on,
        // include lower-level entries that reach the log buffer too. Applied at boot; toggling it
        // takes effect on the next restart.
        persistLogs: z.boolean().default(false),
        // Keep the dashboard alias optional: synthesizing false would override a healthy canonical
        // true in the established legacy projection even when no alias was persisted.
        persist_logs: PersistLogsAliasSchema.optional(),
        // Accept client error-report uploads (POST /api/v1/error-reports) and write categorized
        // (fingerprinted) logs to <userData>/error-reports. Off by default — opt-in on the receiving
        // side (like persistLogs); the server advertises `supports_error_log_upload` = this flag, so
        // the app only uploads once the operator turns it on. Applied live (no restart).
        errorLogIngestionEnabled: z.boolean().default(false),
        error_log_ingestion_enabled: ErrorLogIngestionEnabledAliasSchema.optional(),
        // Send Apple's Messages screening flags to clients: `isFiltered` on chats (chat.is_filtered)
        // and `isSpam` on messages (message.is_spam). Off by default; while off the fields are
        // omitted entirely and server info advertises `supports_apple_screening: false`. Applied
        // live (no restart).
        exposeAppleScreening: z.boolean().default(false),
        expose_apple_screening: ExposeAppleScreeningAliasSchema.optional(),
        notifications: NotificationsConfigSchema
    })
    // Persisted-load migration removes arbitrary historical leaves into storage-private quarantine
    // before this parser runs. Every fresh/direct caller must fail visibly on an unknown key.
    .strict()
    // Shallow config patches use explicit undefined as an in-memory deletion marker, and zod keeps
    // an optional field that the input set to explicit undefined as an own undefined key. Drop
    // every such key here. Only optional fields can be undefined at this point: zod has already
    // filled every defaulted field and rejected an undefined required one. Proxy alone has reviewed
    // canonical precedence; the typed compatibility fields keep their established collision behavior.
    .transform(config => {
        const normalized = { ...config };
        const hasDefinedCanonicalProxyService = normalized.proxyService !== undefined;
        for (const key of Object.keys(normalized) as Array<keyof typeof normalized>) {
            if (normalized[key] === undefined) delete normalized[key];
        }
        if (hasDefinedCanonicalProxyService) delete normalized.proxy_service;
        return normalized;
    })
    .prefault({ configSchemaVersion: CURRENT_CONFIG_SCHEMA_VERSION, setupState: "required" });

const UNKNOWN_CONFIG_FIELDS_MESSAGE = "Unknown configuration fields are not allowed";
const RETIRED_CONFIG_KEY_SET: ReadonlySet<string> = new Set([
    ...RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS,
    ...RETIRED_ZROK_CONFIG_KEYS,
    ...RETIRED_ZROK_TOKEN_CONFIG_KEYS,
    ...RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS
]);

function isRetiredConfigKey(key: PropertyKey): key is string {
    return typeof key === "string" && RETIRED_CONFIG_KEY_SET.has(key);
}

function hasPlainRecordPrototype(value: object): boolean {
    const prototype = Reflect.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * Give the strict schema only reviewed own fields while adding fixed, value-free issues for every
 * unsupported own key. Filtering first prevents Zod's normal strict-object diagnostic from
 * reflecting private unknown key names. It also closes symbol, non-enumerable, inherited, and
 * prototype-like edge cases consistently for direct consumers.
 */
export const ConfigSchema = z.preprocess((input, context) => {
    if (input && typeof input === "object" && !Array.isArray(input)) {
        const record = input as Record<string, unknown>;
        const acceptedEntries: Array<[string, unknown]> = [];
        let hasUnknownField = false;
        try {
            if (!hasPlainRecordPrototype(record)) {
                hasUnknownField = true;
            } else {
                for (const issue of retiredConfigIssues(record)) context.addIssue(issue);
                for (const key of Reflect.ownKeys(record)) {
                    if (isAcceptedConfigPatchKey(key)) {
                        const descriptor = Reflect.getOwnPropertyDescriptor(record, key);
                        if (!descriptor || !Object.hasOwn(descriptor, "value")) {
                            hasUnknownField = true;
                            continue;
                        }
                        acceptedEntries.push([key, descriptor.value]);
                    } else if (!isRetiredConfigKey(key)) {
                        hasUnknownField = true;
                    }
                }
            }
        } catch {
            hasUnknownField = true;
        }
        if (hasUnknownField) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: [],
                message: UNKNOWN_CONFIG_FIELDS_MESSAGE
            });
        }
        return Object.fromEntries(acceptedEntries);
    }
    return input;
}, ConfigSchemaCore);

export type Config = z.infer<typeof ConfigSchema>;
export type NotificationsConfig = z.infer<typeof NotificationsConfigSchema>;

/** Coerce removed/renamed enum values from older builds before validation. */
function coerceLegacy(input: unknown): unknown {
    if (input && typeof input === "object" && !Array.isArray(input)) {
        const v = { ...(input as Record<string, unknown>) };
        // Cloudflare tunnel was removed as an option.
        if (v.tunnelProvider === "cloudflare") v.tunnelProvider = "none";
        // Auto-start method migration (the boolean `autoStart` toggle became `autoStartMethod`):
        // (1) The 'launch-agent' (crash-persistent) option was removed — fold it into 'login-item'
        //     so a user who had it keeps auto-starting at login, just without the KeepAlive relaunch.
        if (v.autoStartMethod === "launch-agent") v.autoStartMethod = "login-item";
        // (2) Coerce any other legacy/unknown method (old builds also had a 'none') to 'unset' so a
        //     stale value can't fail the enum and crash boot — same guard style as tunnelProvider.
        if (v.autoStartMethod !== undefined && !AutoStartMethodSchema.safeParse(v.autoStartMethod).success) {
            v.autoStartMethod = "unset";
        }
        // (3) Carry the old boolean forward: `autoStart: true` -> start at login, when the new key
        //     isn't already set, so users who had auto-start on keep it after upgrading.
        if (v.autoStartMethod === undefined && v.autoStart === true) {
            v.autoStartMethod = "login-item";
        }
        return v;
    }
    return input;
}

const ConfigPayloadRecordSchema = z.record(z.string(), z.unknown());
const ConfigSchemaVersionSchema = z.number().finite().int().min(0);
const CurrentSetupStateSchema = z.object({ setupState: SetupStateSchema });
const LEGACY_TUTORIAL_KEYS = ["tutorialIsDone", "tutorial_is_done"] as const;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key);
}

/** A fixed, value-free issue for one retired key; both `context.addIssue` and `new z.ZodRealError` take it. */
type RetiredConfigIssue = { code: "custom"; path: PropertyKey[]; message: string };

/** Reject retired identity leaves without reflecting their submitted values. */
function retiredRuntimeIdentityConfigIssues(record: Readonly<Record<string, unknown>>): RetiredConfigIssue[] {
    const issues: RetiredConfigIssue[] = [];
    for (const key of RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            issues.push({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: "Runtime identity is read-only and cannot be stored in configuration"
            });
        }
    }
    return issues;
}

/** Reject retired reserved-share leaves without reflecting their submitted values. */
function retiredZrokConfigIssues(record: Readonly<Record<string, unknown>>): RetiredConfigIssue[] {
    const issues: RetiredConfigIssue[] = [];
    for (const key of RETIRED_ZROK_CONFIG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            issues.push({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: "Reserved Zrok configuration is retired and cannot be stored"
            });
        }
    }
    return issues;
}

/** Reject retired Zrok enrollment credentials without reflecting their submitted values. */
function retiredZrokTokenConfigIssues(record: Readonly<Record<string, unknown>>): RetiredConfigIssue[] {
    const issues: RetiredConfigIssue[] = [];
    for (const key of RETIRED_ZROK_TOKEN_CONFIG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            issues.push({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: "Zrok enrollment credentials are retired and cannot be stored"
            });
        }
    }
    return issues;
}

/** Reject the retired Auto Lock switch without reflecting its submitted value. */
function retiredAutoLockMacConfigIssues(record: Readonly<Record<string, unknown>>): RetiredConfigIssue[] {
    const issues: RetiredConfigIssue[] = [];
    for (const key of RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            issues.push({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: "Auto Lock Mac is retired and cannot be stored"
            });
        }
    }
    return issues;
}

function retiredConfigIssues(record: Readonly<Record<string, unknown>>): RetiredConfigIssue[] {
    return [
        ...retiredRuntimeIdentityConfigIssues(record),
        ...retiredZrokConfigIssues(record),
        ...retiredZrokTokenConfigIssues(record),
        ...retiredAutoLockMacConfigIssues(record)
    ];
}

/** Reject retired identity leaves without reflecting their submitted values. */
export function assertNoRetiredRuntimeIdentityConfigFields(record: Readonly<Record<string, unknown>>): void {
    const issues = retiredRuntimeIdentityConfigIssues(record);
    // ZodRealError is Zod 4's ZodError that is also a real Error, like the ones `.parse()` throws.
    if (issues.length > 0) throw new z.ZodRealError(issues);
}

/** Reject every retired config leaf at direct mutation boundaries. */
export function assertNoRetiredConfigFields(record: Readonly<Record<string, unknown>>): void {
    const issues = retiredConfigIssues(record);
    if (issues.length > 0) throw new z.ZodRealError(issues);
}

function copyConfigPayload(input: unknown): Record<string, unknown> {
    // An absent input is the historical `parseConfig()` spelling for a fresh/default payload.
    // Persisted callers pass the decoded row object, so nulls and arrays still fail validation.
    return input === undefined ? {} : ConfigPayloadRecordSchema.parse(input);
}

export interface ConfigPayloadMigrationResult {
    readonly config: Config;
    readonly quarantinedUnknownFields: Readonly<Record<string, unknown>>;
}

function unknownConfigFieldsError(): z.ZodError {
    return new z.ZodRealError([
        {
            code: z.ZodIssueCode.custom,
            path: [],
            message: UNKNOWN_CONFIG_FIELDS_MESSAGE
        }
    ]);
}

/**
 * Split a raw payload before any compatibility repair. Persisted JSON may contain historical
 * top-level fields that this build does not understand; direct/fresh callers may not. The twelve
 * retired identity, Zrok and Auto Lock inputs remain in the migration half so their established
 * safety cleanup still runs instead of quietly archiving them.
 */
function prepareConfigPayload(
    input: unknown,
    quarantineUnknownFields: boolean
): { migrationInput: Record<string, unknown>; quarantinedUnknownFields: Record<string, unknown> } {
    const source = input === undefined ? {} : input;
    if (!source || typeof source !== "object" || Array.isArray(source)) {
        ConfigPayloadRecordSchema.parse(source);
    }
    const record = source as Record<PropertyKey, unknown>;

    const migrationEntries: Array<[string, unknown]> = [];
    const quarantineEntries: Array<[string, unknown]> = [];
    let hasUnsupportedUnquarantinableKey = false;
    try {
        if (!hasPlainRecordPrototype(record)) {
            hasUnsupportedUnquarantinableKey = true;
        } else {
            for (const key of Reflect.ownKeys(record)) {
                if (typeof key !== "string") {
                    hasUnsupportedUnquarantinableKey = true;
                    continue;
                }
                const descriptor = Reflect.getOwnPropertyDescriptor(record, key);
                if (!descriptor || !Object.hasOwn(descriptor, "value")) {
                    hasUnsupportedUnquarantinableKey = true;
                    continue;
                }
                const entry: [string, unknown] = [key, descriptor.value];
                if (isAcceptedConfigPatchKey(key) || isRetiredConfigKey(key)) {
                    migrationEntries.push(entry);
                } else if (quarantineUnknownFields) {
                    quarantineEntries.push(entry);
                } else {
                    hasUnsupportedUnquarantinableKey = true;
                }
            }
        }
    } catch {
        hasUnsupportedUnquarantinableKey = true;
    }
    if (hasUnsupportedUnquarantinableKey) throw unknownConfigFieldsError();

    const migrationInput = Object.fromEntries(migrationEntries);
    // Version-check only the inert own-data copy. Storage callers can therefore promise that a
    // downgrade-incompatible row is never rewritten or partially moved into quarantine, without
    // executing a hostile accessor supplied to a direct/in-process boundary.
    configPayloadVersion(migrationInput);

    return {
        migrationInput,
        quarantinedUnknownFields: Object.fromEntries(quarantineEntries)
    };
}

function configPayloadVersion(payload: Record<string, unknown>): 0 | typeof CURRENT_CONFIG_SCHEMA_VERSION {
    if (!hasOwn(payload, "configSchemaVersion")) return 0;

    const version = ConfigSchemaVersionSchema.parse(payload.configSchemaVersion);
    if (version > CURRENT_CONFIG_SCHEMA_VERSION) {
        throw new z.ZodRealError([
            {
                code: z.ZodIssueCode.custom,
                path: ["configSchemaVersion"],
                message: `Unsupported config schema version ${version}; current version is ${CURRENT_CONFIG_SCHEMA_VERSION}`
            }
        ]);
    }
    return version as 0 | typeof CURRENT_CONFIG_SCHEMA_VERSION;
}

/**
 * Read the historical setup flag using the same precedence as the compatibility boundary:
 * an actual boolean snake_case value wins over camelCase. Non-boolean passthrough data is not
 * trustworthy setup evidence and is treated as absent.
 */
function legacyTutorialSetupState(payload: Record<string, unknown>): SetupState | undefined {
    const value =
        typeof payload.tutorial_is_done === "boolean"
            ? payload.tutorial_is_done
            : typeof payload.tutorialIsDone === "boolean"
              ? payload.tutorialIsDone
              : undefined;
    return value === undefined ? undefined : value ? "complete" : "required";
}

function withoutLegacyTutorialFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of LEGACY_TUTORIAL_KEYS) delete migrated[key];
    return migrated;
}

/**
 * Repair the final non-authoritative persisted compatibility leaves before strict validation.
 *
 * Healthy metadata aliases remain projection-only and byte-exact. The two raw snake-case
 * credential leaves are always discarded instead of promoted: no current runtime or Vault path
 * treats persisted aliases as authority, and activating one during migration could unexpectedly
 * enable a previously ignored credential. Their canonical siblings, when present, are untouched.
 */
function withoutPersistedNonAuthorityCompatibilityFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["config_schema_version", "setup_state"] as const) {
        if (hasOwn(migrated, key) && !RemainingAcceptedConfigSchemas[key].safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    delete migrated.cloudflare_ddns_api_token;
    delete migrated.message_backup_smb_password;
    return migrated;
}

/** Remove stale derived identity from established rows before the strict direct-write guard runs. */
function withoutRetiredRuntimeIdentityConfigFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS) delete migrated[key];
    return migrated;
}

function isZrokLabel(value: unknown): boolean {
    return typeof value === "string" && value.toLowerCase() === "zrok";
}

/**
 * Retire the four historical reserved-share fields from an established row.
 *
 * Only an exact false value, selected with canonical-presence precedence, together with no stored
 * non-empty reserved name proves that the stored reservation intent was public. The historical
 * runtime selected a reserved share from the name itself, even when the separate flag was false.
 * True, malformed, or non-empty name state therefore fails closed: Zrok admission and its dashboard
 * selection are disabled before the retired values are erased. This is local config cleanup only;
 * it never inspects, changes, or releases a remote Zrok reservation.
 */
function withoutRetiredZrokConfigFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    const hasCanonicalReserveIntent = hasOwn(migrated, "zrokReserveTunnel");
    const hasAliasReserveIntent = hasOwn(migrated, "zrok_reserve_tunnel");
    const reserveIntent = hasCanonicalReserveIntent
        ? migrated.zrokReserveTunnel
        : hasAliasReserveIntent
          ? migrated.zrok_reserve_tunnel
          : undefined;
    const hasUnsafeReservedName =
        (hasOwn(migrated, "zrokReservedName") && migrated.zrokReservedName !== "") ||
        (hasOwn(migrated, "zrok_reserved_name") && migrated.zrok_reserved_name !== "");
    const mustDisableZrok =
        hasUnsafeReservedName ||
        ((hasCanonicalReserveIntent || hasAliasReserveIntent) && reserveIntent !== false);

    if (mustDisableZrok) {
        const hasCanonicalTunnelProvider = hasOwn(migrated, "tunnelProvider");
        const effectiveTunnelProvider = hasCanonicalTunnelProvider
            ? migrated.tunnelProvider
            : migrated.tunnel_provider;
        if (effectiveTunnelProvider === "zrok") {
            migrated.tunnelProvider = "none";
            migrated.tunnel_provider = "none";
        } else if (migrated.tunnel_provider === "zrok") {
            // Preserve explicit canonical LAN/none authority while removing a stale alias that an
            // older build could still treat as Zrok admission.
            migrated.tunnel_provider = "none";
        }

        // Both spellings have shipped as admission inputs. Writing both false makes downgrade
        // behavior safe without treating a missing canonical value as permission to start Zrok.
        migrated.enableZrok = false;
        migrated.enable_zrok = false;

        const effectiveProxyService = migrated.proxyService === undefined
            ? migrated.proxy_service
            : migrated.proxyService;
        if (isZrokLabel(effectiveProxyService)) {
            migrated.proxyService = null;
            migrated.proxy_service = null;
        } else if (isZrokLabel(migrated.proxy_service)) {
            // As above, retain a non-Zrok canonical display choice and clear only its stale alias.
            migrated.proxy_service = null;
        }
    }

    for (const key of RETIRED_ZROK_CONFIG_KEYS) delete migrated[key];
    return migrated;
}

/** Remove inert historical Zrok enrollment credentials from an established row. */
function withoutRetiredZrokTokenConfigFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of RETIRED_ZROK_TOKEN_CONFIG_KEYS) delete migrated[key];
    return migrated;
}

/**
 * Remove the retired Auto Lock switch, whatever its stored value, from an established row. Without
 * this, a row that still holds it would fail the retired-field check below and the daemon would not
 * start. It is deleted rather than moved to the recovery row because it no longer controls anything.
 */
function withoutRetiredAutoLockMacConfigFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS) delete migrated[key];
    return migrated;
}

/**
 * Remove only malformed historical proxy leaves before a persisted row reaches the strict schema.
 *
 * Healthy single-spelling values remain untouched. After both spellings validate, ConfigSchema
 * gives a defined canonical value precedence and retires its healthy shadow alias. A malformed
 * canonical value retires both spellings so removing it cannot expose a stale
 * `proxy_service: "lan-url"` fallback and broaden the listener to 0.0.0.0. Raw malformed values are
 * discarded rather than copied to a second persistence/logging surface.
 */
function withoutMalformedPersistedProxyFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "proxyService") && !ProxyServiceSchema.safeParse(migrated.proxyService).success) {
        delete migrated.proxyService;
        delete migrated.proxy_service;
        return migrated;
    }
    if (hasOwn(migrated, "proxy_service") && !ProxyServiceSchema.safeParse(migrated.proxy_service).success) {
        delete migrated.proxy_service;
    }
    return migrated;
}

/**
 * Cap only a canonical cadence that an older build accepted but the sidecar could not apply.
 * This runs for persisted loads only: fresh/direct writes outside 1..239 still reject atomically.
 * Projection aliases remain independent and are repaired leaf-locally by withoutMalformedPersistedLeafFields.
 */
function withBoundedPersistedRcsPingMinutes(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    if (!hasOwn(migrated, "rcsPingMinutes")) return migrated;

    const previous = PreviouslyAcceptedRcsPingMinutesSchema.safeParse(migrated.rcsPingMinutes);
    if (previous.success && previous.data > RCS_PING_MINUTES_MAX) {
        migrated.rcsPingMinutes = RCS_PING_MINUTES_MAX;
    }
    return migrated;
}

/**
 * Optional fields that a persisted load repairs one field at a time, each paired with the same schema
 * its ConfigSchemaCore field uses. Most are legacy snake_case dashboard aliases; five settings whose
 * camelCase field is optional too (startViaTerminal, useCustomCertificate, hideDockIcon, startMinimized
 * and facetimeCalling) list both spellings.
 *
 * Optional fields left out on purpose: config_schema_version, setup_state and the two secret aliases
 * (withoutPersistedNonAuthorityCompatibilityFields), the tutorial booleans (withoutLegacyTutorialFields),
 * the proxy pair (withoutMalformedPersistedProxyFields), and enableZrok and enable_zrok, which are never
 * dropped for a malformed value.
 */
const PersistedLeafRepairSchemas: Readonly<Record<string, z.ZodTypeAny>> = {
    tunnel_provider: LegacyTunnelProviderAliasSchema,
    tls_domain: ProductIndependentAliasSchemas.tls_domain,
    rcs_enabled: ProductIndependentAliasSchemas.rcs_enabled,
    rcs_ping_minutes: ProductIndependentAliasSchemas.rcs_ping_minutes,
    tls_cert_path: TlsCertificateFilePathSchema,
    tls_key_path: TlsCertificateFilePathSchema,
    tls_mode: TlsModeSchema,
    tls_port: TlsPortSchema,
    tls_enabled: TlsEnabledSchema,
    auto_start: AutoStartSchema,
    enable_ft_private_api: EnableFtPrivateApiSchema,
    enable_private_api: EnablePrivateApiSchema,
    auto_start_method: LegacyAutoStartMethodAliasSchema,
    encrypt_coms: EncryptComsSchema,
    server_address: ServerAddressSchema,
    rcs_discovery_minutes: RcsDiscoveryMinutesSchema,
    rcs_reconcile_enabled: RcsReconcileEnabledSchema,
    imessage_restored_features_enabled: IMessageRestoredFeaturesEnabledSchema,
    message_backup_destination_type: MessageBackupDestinationTypeSchema,
    message_backup_folder_path: MessageBackupFolderPathSchema,
    message_backup_enabled: MessageBackupEnabledSchema,
    startViaTerminal: StartViaTerminalSchema,
    start_via_terminal: StartViaTerminalSchema,
    useCustomCertificate: UseCustomCertificateSchema,
    use_custom_certificate: UseCustomCertificateSchema,
    hideDockIcon: HideDockIconSchema,
    hide_dock_icon: HideDockIconSchema,
    startMinimized: StartMinimizedSchema,
    start_minimized: StartMinimizedSchema,
    facetimeCalling: FaceTimeCallingSchema,
    facetime_calling: FaceTimeCallingSchema,
    persist_logs: PersistLogsAliasSchema,
    error_log_ingestion_enabled: ErrorLogIngestionEnabledAliasSchema,
    expose_apple_screening: ExposeAppleScreeningAliasSchema,
    auto_caffeinate: AutoCaffeinateAliasSchema,
    message_backup_interval: MessageBackupIntervalSchema,
    message_backup_retain_snapshots: MessageBackupRetainSnapshotsSchema,
    message_backup_smb_url: MessageBackupSmbUrlSchema,
    message_backup_smb_username: MessageBackupSmbUsernameSchema,
    acme_email: AcmeEmailSchema,
    acme_staging: AcmeStagingSchema,
    cloudflare_ddns_interval_seconds: CloudflareDdnsIntervalSecondsSchema,
    cloudflare_ddns_proxied: CloudflareDdnsProxiedSchema,
    cloudflare_ddns_enabled: CloudflareDdnsEnabledSchema,
    cloudflare_ddns_record: CloudflareDdnsRecordSchema,
    cloudflare_ddns_zone: CloudflareDdnsZoneSchema,
    open_findmy_on_startup: OpenFindmyOnStartupSchema,
    socket_port: SocketPortSchema
};

/**
 * Remove each listed field whose stored value fails its schema. This only deletes, so a healthy value,
 * a healthy sibling spelling and every unlisted field stay exactly as stored, and no alias value is
 * ever copied into its canonical field. Each field is checked on its own, so the row order does not
 * change the result.
 */
function withoutMalformedPersistedLeafFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    for (const [key, schema] of Object.entries(PersistedLeafRepairSchemas)) {
        if (hasOwn(migrated, key) && !schema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

function migrateConfigPayloadInternal(
    input: unknown,
    provenance: ConfigPayloadProvenance,
    repairPersistedCompatibilityFields: boolean
): Config {
    const payload = copyConfigPayload(input);
    const version = configPayloadVersion(payload);
    // The persisted-load repairs, in order. Fresh payloads and direct writes through parseConfig skip
    // them. Each step returns a new object and leaves its input unchanged.
    let repaired = payload;
    if (repairPersistedCompatibilityFields && provenance === "persisted") {
        repaired = withoutPersistedNonAuthorityCompatibilityFields(repaired);
        repaired = withoutRetiredZrokTokenConfigFields(repaired);
        repaired = withoutRetiredZrokConfigFields(repaired);
        repaired = withoutRetiredRuntimeIdentityConfigFields(repaired);
        repaired = withoutRetiredAutoLockMacConfigFields(repaired);
        repaired = withBoundedPersistedRcsPingMinutes(repaired);
        repaired = withoutMalformedPersistedProxyFields(repaired);
        repaired = withoutMalformedPersistedLeafFields(repaired);
    }
    const migrated = withoutLegacyTutorialFields(repaired);

    assertNoRetiredConfigFields(migrated);

    if (version === CURRENT_CONFIG_SCHEMA_VERSION) {
        // Current setupState is authoritative. Transitional tutorial aliases are cleanup-only here:
        // a stale alias must never reverse an explicit current-version decision.
        const currentSetupState = CurrentSetupStateSchema.parse(payload).setupState;
        return ConfigSchema.parse(
            coerceLegacy({
                ...migrated,
                setupState: currentSetupState
            })
        );
    }

    const legacySetupState = legacyTutorialSetupState(payload);
    return ConfigSchema.parse(
        coerceLegacy({
            ...migrated,
            configSchemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
            setupState:
                provenance === "fresh"
                    ? "required"
                    : legacySetupState ?? "complete"
        })
    );
}

/**
 * Purely project a decoded configuration payload onto the current active schema.
 *
 * Version 0 is the previously unversioned JSON object. Its missing tutorial flag is ambiguous once
 * defaults have been applied, so callers MUST supply provenance captured at the storage boundary:
 * no row means a fresh setup is required; an existing row with no flag is treated as established.
 * The input object is never mutated. Unknown future versions and malformed current metadata fail
 * before a caller can persist a replacement. Storage owners MUST use
 * migrateConfigPayloadWithUnknownFields so historical unknown fields are not silently discarded.
 */
export function migrateConfigPayload(input: unknown, provenance: ConfigPayloadProvenance): Config {
    return migrateConfigPayloadWithUnknownFields(input, provenance).config;
}

/**
 * Migrate a payload while returning arbitrary persisted top-level fields to the storage boundary.
 * This is intentionally not a public-config recovery API: callers must keep the returned fields
 * out of Config, Vault, events, logs, and runtime effects.
 */
export function migrateConfigPayloadWithUnknownFields(
    input: unknown,
    provenance: ConfigPayloadProvenance
): ConfigPayloadMigrationResult {
    const prepared = prepareConfigPayload(input, provenance === "persisted");
    return {
        config: migrateConfigPayloadInternal(prepared.migrationInput, provenance, true),
        quarantinedUnknownFields: prepared.quarantinedUnknownFields
    };
}

/**
 * Compatibility parser for callers that construct fresh fragments or merge patches over a current
 * Config. Storage loaders must use migrateConfigPayloadWithUnknownFields with explicit row
 * provenance instead. Temporary tutorial compatibility keeps the existing UI/event contract
 * working until its dedicated compatibility slice moves every consumer to setupState.
 */
export function parseConfig(input: unknown): Config {
    // Even when a legacy tutorial flag makes the compatibility migration use persisted semantics,
    // this remains a direct mutation boundary. Unknown keys must reject here, never be discarded as
    // if they came from the separately controlled SQLite load path.
    const payload = prepareConfigPayload(input, false).migrationInput;
    // Until the admin/UI compatibility slices stop circulating tutorial aliases, an explicitly
    // supplied v0 boolean still represents a persisted setup decision. Do not extend that inference
    // to an absent/malformed flag, and do not let it affect authoritative current-version state.
    const compatibilityProvenance: ConfigPayloadProvenance =
        configPayloadVersion(payload) === 0 && legacyTutorialSetupState(payload) !== undefined
            ? "persisted"
            : "fresh";
    // Compatibility parsing is also the mutation parser. Historical cleanup belongs only to an
    // explicit persisted-load call; silently dropping a malformed new/direct write would weaken
    // the typed storage boundary this schema is meant to provide.
    const migrated = migrateConfigPayloadInternal(payload, compatibilityProvenance, false);
    const legacyTutorialFields: Record<string, unknown> = {};
    for (const key of LEGACY_TUTORIAL_KEYS) {
        if (hasOwn(payload, key)) legacyTutorialFields[key] = payload[key];
    }
    return ConfigSchema.parse({ ...migrated, ...legacyTutorialFields });
}

export function parseConfigSafe(input: unknown): z.ZodSafeParseResult<Config> {
    try {
        return { success: true, data: parseConfig(input) };
    } catch (error) {
        if (error instanceof z.ZodError) return { success: false, error: error as z.ZodError<Config> };
        throw error;
    }
}

/** The fully-defaulted, explicitly fresh configuration. */
export const DEFAULT_CONFIG: Config = migrateConfigPayload({}, "fresh");
