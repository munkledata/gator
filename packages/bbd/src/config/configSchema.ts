import { z } from "zod";
import { isAcceptedConfigPatchKey } from "@bluebubbles/admin-contract";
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
const SocketPortSchema = z.number().int().min(1).max(65535);

/**
 * Public-address storage shape shared by canonical config and its legacy dashboard alias.
 * Secure-URL policy stays at ConfigService so historical strings remain boot-recoverable.
 */
const ServerAddressSchema = z.string();

/** Historical proxy labels are open-ended; null is the reviewed explicit-clear value. */
export const ProxyServiceSchema = z.string().nullable();

/** Legacy UI preference; absence remains distinct and the dashboard defaults it to false. */
const StartViaTerminalSchema = z.boolean();

/** Boot-only shell preference; absence remains distinct and every consumer defaults it to false. */
const AutoLockMacSchema = z.boolean();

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
const AutoStartMethodSchema = z.enum(["unset", "login-item"]);

/** Exact auto-start method values shipped by the retired dashboard/database contract. */
const LegacyAutoStartMethodAliasSchema = z.enum(["unset", "login-item", "none", "launch-agent"]);

/** Messages Private API opt-in shared by canonical runtime config and its dashboard alias. */
const EnablePrivateApiSchema = z.boolean();

/** FaceTime Private API opt-in shared by canonical runtime config and its dashboard alias. */
const EnableFtPrivateApiSchema = z.boolean();

/** Current tunnel modes accepted by the daemon's runtime authority. */
const TunnelProviderSchema = z.enum(["zrok", "lan", "none"]);

/** Exact compatibility labels recognized by the dashboard, including removed Cloudflare mode. */
const LegacyTunnelProviderAliasSchema = z.enum(["cloudflare", "zrok", "lan", "none"]);

/** Public Zrok admission shared by the two historical runtime spellings. */
const ZrokEnabledSchema = z.boolean();

/** Built-in HTTPS admission shared by canonical runtime config and its dashboard alias. */
const TlsEnabledSchema = z.boolean();

/** Built-in HTTPS listener port shared by canonical runtime config and its dashboard alias. */
const TlsPortSchema = z.number().int().min(1).max(65535);

/** Built-in HTTPS certificate source shared by canonical runtime config and its dashboard alias. */
const TlsModeSchema = z.enum(["self-signed", "letsencrypt", "custom"]);

/** Built-in HTTPS certificate/key paths shared by canonical runtime config and dashboard aliases. */
const TlsCertificateFilePathSchema = z.string();

/** Message Backup scheduler admission shared by canonical runtime config and its dashboard alias. */
const MessageBackupEnabledSchema = z.boolean();

/** Message Backup destination mode shared by canonical runtime config and its dashboard alias. */
const MessageBackupDestinationTypeSchema = z.enum(["folder", "smb"]);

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
const MessageBackupIntervalSchema = z.enum(["hourly", "daily", "weekly"]);

/** Message Backup snapshot retention shared by canonical runtime config and its dashboard alias. */
const MessageBackupRetainSnapshotsSchema = z.number().int().min(1);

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

/** FCM payload-encryption gate shared by canonical runtime config and its legacy dashboard alias. */
const EncryptComsSchema = z.boolean();

/** RCS discovery cadence shared by canonical runtime config and its legacy dashboard alias. */
const RcsDiscoveryMinutesSchema = z.number().int().min(1);

const RCS_PING_MINUTES_MAX = 239;

/**
 * libgm accepts whole-minute liveness pings in [1 minute, 4 hours). Keep the user-visible
 * configuration inside that effective range instead of persisting a value the sidecar ignores.
 */
const RcsPingMinutesSchema = z.number().int().min(1).max(RCS_PING_MINUTES_MAX);

/** The exact pre-range policy, used only to recognize values an older build validly persisted. */
const PreviouslyAcceptedRcsPingMinutesSchema = z.number().int().min(1);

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

/** Version of the JSON configuration payload stored in the `config` row. */
export const CURRENT_CONFIG_SCHEMA_VERSION = 1 as const;

/** Derived runtime identity belongs to the live status route, never durable configuration. */
export const RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS = [
    "computerId",
    "computer_id",
    "detectedImessage",
    "detected_imessage"
] as const;

/** Retired reserved-share preferences; the daemon supports public Zrok shares only. */
export const RETIRED_ZROK_CONFIG_KEYS = [
    "zrokReserveTunnel",
    "zrok_reserve_tunnel",
    "zrokReservedName",
    "zrok_reserved_name"
] as const;

/** Retired enrollment credentials; externally enrolled public shares need no daemon token. */
export const RETIRED_ZROK_TOKEN_CONFIG_KEYS = ["zrokToken", "zrok_token"] as const;

/** Authoritative first-run state. Legacy tutorial booleans are migrated into this field. */
export const SetupStateSchema = z.enum(["required", "complete"]);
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
            .default({}),
        webpush: z
            .object({
                enabled: z.boolean().default(false),
                vapidPublicKey: z.string().optional(),
                vapidPrivateKey: z.string().optional(),
                vapidSubject: z.string().optional()
            })
            .default({})
    })
    .default({});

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
        // Preserve the shell's canonical-only boot read and the dashboard's legacy alias projection;
        // this slice types storage without changing when or how the Electron shell attempts a lock.
        autoLockMac: AutoLockMacSchema.optional(),
        auto_lock_mac: AutoLockMacSchema.optional(),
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
        // WRITES recovered history rather than only recording facts, so it ships dark and is
        // enabled by flipping this key. Turning it off again needs no redeploy and no restart of
        // anything else, which is the entire rollback plan for that phase.
        rcsReconcileEnabled: RcsReconcileEnabledSchema.default(false),
        rcs_reconcile_enabled: RcsReconcileEnabledSchema.optional(),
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
        notifications: NotificationsConfigSchema
    })
    // Persisted-load migration removes arbitrary historical leaves into storage-private quarantine
    // before this parser runs. Every fresh/direct caller must fail visibly on an unknown key.
    .strict()
    // Shallow config patches use explicit undefined as an in-memory deletion marker. Declaring
    // these formerly-passthrough fields as optional would otherwise preserve an own undefined key.
    // Zod has already validated the declared spellings before this transform runs. Proxy alone has
    // reviewed canonical precedence; the typed compatibility fields keep their established
    // collision behavior.
    .transform(config => {
        const normalized = { ...config };
        const hasDefinedCanonicalProxyService = normalized.proxyService !== undefined;
        if (normalized.socket_port === undefined) delete normalized.socket_port;
        if (normalized.server_address === undefined) delete normalized.server_address;
        if (normalized.encrypt_coms === undefined) delete normalized.encrypt_coms;
        if (normalized.message_backup_enabled === undefined) delete normalized.message_backup_enabled;
        if (normalized.message_backup_destination_type === undefined) {
            delete normalized.message_backup_destination_type;
        }
        if (normalized.message_backup_folder_path === undefined) delete normalized.message_backup_folder_path;
        if (normalized.message_backup_smb_url === undefined) delete normalized.message_backup_smb_url;
        if (normalized.proxyService === undefined) delete normalized.proxyService;
        if (normalized.proxy_service === undefined) delete normalized.proxy_service;
        if (hasDefinedCanonicalProxyService) delete normalized.proxy_service;
        if (normalized.auto_caffeinate === undefined) delete normalized.auto_caffeinate;
        if (normalized.auto_start === undefined) delete normalized.auto_start;
        if (normalized.auto_start_method === undefined) delete normalized.auto_start_method;
        if (normalized.enable_private_api === undefined) delete normalized.enable_private_api;
        if (normalized.enable_ft_private_api === undefined) delete normalized.enable_ft_private_api;
        if (normalized.tunnel_provider === undefined) delete normalized.tunnel_provider;
        if (normalized.tls_enabled === undefined) delete normalized.tls_enabled;
        if (normalized.tls_port === undefined) delete normalized.tls_port;
        if (normalized.tls_mode === undefined) delete normalized.tls_mode;
        if (normalized.tls_cert_path === undefined) delete normalized.tls_cert_path;
        if (normalized.tls_key_path === undefined) delete normalized.tls_key_path;
        for (const key of Object.keys(ProductIndependentAliasSchemas) as Array<
            keyof typeof ProductIndependentAliasSchemas
        >) {
            if (normalized[key] === undefined) delete normalized[key];
        }
        for (const key of Object.keys(RemainingAcceptedConfigSchemas) as Array<
            keyof typeof RemainingAcceptedConfigSchemas
        >) {
            if (normalized[key] === undefined) delete normalized[key];
        }
        if (normalized.message_backup_smb_username === undefined) delete normalized.message_backup_smb_username;
        if (normalized.message_backup_interval === undefined) delete normalized.message_backup_interval;
        if (normalized.message_backup_retain_snapshots === undefined) {
            delete normalized.message_backup_retain_snapshots;
        }
        if (normalized.acme_email === undefined) delete normalized.acme_email;
        if (normalized.acme_staging === undefined) delete normalized.acme_staging;
        if (normalized.cloudflare_ddns_enabled === undefined) delete normalized.cloudflare_ddns_enabled;
        if (normalized.cloudflare_ddns_record === undefined) delete normalized.cloudflare_ddns_record;
        if (normalized.cloudflare_ddns_zone === undefined) delete normalized.cloudflare_ddns_zone;
        if (normalized.cloudflare_ddns_proxied === undefined) delete normalized.cloudflare_ddns_proxied;
        if (normalized.cloudflare_ddns_interval_seconds === undefined) {
            delete normalized.cloudflare_ddns_interval_seconds;
        }
        if (normalized.rcs_reconcile_enabled === undefined) delete normalized.rcs_reconcile_enabled;
        if (normalized.rcs_discovery_minutes === undefined) delete normalized.rcs_discovery_minutes;
        if (normalized.autoLockMac === undefined) delete normalized.autoLockMac;
        if (normalized.auto_lock_mac === undefined) delete normalized.auto_lock_mac;
        if (normalized.startViaTerminal === undefined) delete normalized.startViaTerminal;
        if (normalized.start_via_terminal === undefined) delete normalized.start_via_terminal;
        if (normalized.useCustomCertificate === undefined) delete normalized.useCustomCertificate;
        if (normalized.use_custom_certificate === undefined) delete normalized.use_custom_certificate;
        if (normalized.hideDockIcon === undefined) delete normalized.hideDockIcon;
        if (normalized.hide_dock_icon === undefined) delete normalized.hide_dock_icon;
        if (normalized.startMinimized === undefined) delete normalized.startMinimized;
        if (normalized.start_minimized === undefined) delete normalized.start_minimized;
        if (normalized.facetimeCalling === undefined) delete normalized.facetimeCalling;
        if (normalized.facetime_calling === undefined) delete normalized.facetime_calling;
        if (normalized.open_findmy_on_startup === undefined) delete normalized.open_findmy_on_startup;
        if (normalized.persist_logs === undefined) delete normalized.persist_logs;
        if (normalized.error_log_ingestion_enabled === undefined) delete normalized.error_log_ingestion_enabled;
        return normalized;
    })
    .default({ configSchemaVersion: CURRENT_CONFIG_SCHEMA_VERSION, setupState: "required" });

const UNKNOWN_CONFIG_FIELDS_MESSAGE = "Unknown configuration fields are not allowed";
const RETIRED_CONFIG_KEY_SET: ReadonlySet<string> = new Set([
    ...RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS,
    ...RETIRED_ZROK_CONFIG_KEYS,
    ...RETIRED_ZROK_TOKEN_CONFIG_KEYS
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
        if (v.autoStartMethod !== undefined && !["unset", "login-item"].includes(v.autoStartMethod as string)) {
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

const ConfigPayloadRecordSchema = z.record(z.unknown());
const ConfigSchemaVersionSchema = z.number().finite().int().min(0);
const CurrentSetupStateSchema = z.object({ setupState: SetupStateSchema });
const LEGACY_TUTORIAL_KEYS = ["tutorialIsDone", "tutorial_is_done"] as const;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key);
}

/** Reject retired identity leaves without reflecting their submitted values. */
function retiredRuntimeIdentityConfigIssues(record: Readonly<Record<string, unknown>>): z.ZodIssue[] {
    const issues: z.ZodIssue[] = [];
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
function retiredZrokConfigIssues(record: Readonly<Record<string, unknown>>): z.ZodIssue[] {
    const issues: z.ZodIssue[] = [];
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
function retiredZrokTokenConfigIssues(record: Readonly<Record<string, unknown>>): z.ZodIssue[] {
    const issues: z.ZodIssue[] = [];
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

function retiredConfigIssues(record: Readonly<Record<string, unknown>>): z.ZodIssue[] {
    return [
        ...retiredRuntimeIdentityConfigIssues(record),
        ...retiredZrokConfigIssues(record),
        ...retiredZrokTokenConfigIssues(record)
    ];
}

/** Reject retired identity leaves without reflecting their submitted values. */
export function assertNoRetiredRuntimeIdentityConfigFields(record: Readonly<Record<string, unknown>>): void {
    const issues = retiredRuntimeIdentityConfigIssues(record);
    if (issues.length > 0) throw new z.ZodError(issues);
}

/** Reject every retired config leaf at direct mutation boundaries. */
export function assertNoRetiredConfigFields(record: Readonly<Record<string, unknown>>): void {
    const issues = retiredConfigIssues(record);
    if (issues.length > 0) throw new z.ZodError(issues);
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
    return new z.ZodError([
        {
            code: z.ZodIssueCode.custom,
            path: [],
            message: UNKNOWN_CONFIG_FIELDS_MESSAGE
        }
    ]);
}

/**
 * Split a raw payload before any compatibility repair. Persisted JSON may contain historical
 * top-level fields that this build does not understand; direct/fresh callers may not. The ten
 * retired identity/Zrok inputs remain in the migration half so their established safety cleanup
 * still runs instead of quietly archiving them.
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
        throw new z.ZodError([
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
 * Repair each historical start-via-terminal spelling independently. Unlike proxy selection, this
 * UI preference has no security-sensitive runtime consumer, so removing one malformed leaf must not
 * discard a healthy sibling or change the established legacy-wins collision behavior.
 */
function withoutMalformedPersistedStartViaTerminalFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["startViaTerminal", "start_via_terminal"] as const) {
        if (hasOwn(migrated, key) && !StartViaTerminalSchema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Repair the two historical Auto Lock spellings independently. The Electron shell reads canonical
 * only at boot, while the dashboard projects the alias, so healthy collisions must remain split.
 */
function withoutMalformedPersistedAutoLockMacFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
        if (hasOwn(migrated, key) && !AutoLockMacSchema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Repair the retired HTTPS-toggle spellings independently. The current TLS listener does not read
 * either leaf, so a malformed sibling cannot justify discarding a healthy compatibility value.
 */
function withoutMalformedPersistedUseCustomCertificateFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["useCustomCertificate", "use_custom_certificate"] as const) {
        if (hasOwn(migrated, key) && !UseCustomCertificateSchema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Repair the two historical Hide Dock spellings independently. The live and boot shell paths read
 * canonical only, while the dashboard projects the alias, so healthy collisions must remain split.
 */
function withoutMalformedPersistedHideDockIconFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["hideDockIcon", "hide_dock_icon"] as const) {
        if (hasOwn(migrated, key) && !HideDockIconSchema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Repair the two historical start-minimized spellings independently. Healthy collisions keep their
 * existing split projection: the shell reads canonical while legacy config responses read the alias.
 */
function withoutMalformedPersistedStartMinimizedFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["startMinimized", "start_minimized"] as const) {
        if (hasOwn(migrated, key) && !StartMinimizedSchema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Repair the two historical FaceTime event-mode spellings independently. Healthy collisions keep
 * their established legacy-wins projection; runtime restoration or retirement is FEATURE-10 work.
 */
function withoutMalformedPersistedFaceTimeCallingFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["facetimeCalling", "facetime_calling"] as const) {
        if (hasOwn(migrated, key) && !FaceTimeCallingSchema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Repair only the historical Keep Awake alias. The canonical field remains the daemon's boot/live
 * runtime authority, while the dashboard keeps its established alias-first compatibility projection.
 */
function withoutMalformedPersistedAutoCaffeinateAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "auto_caffeinate") &&
        !AutoCaffeinateAliasSchema.safeParse(migrated.auto_caffeinate).success
    ) {
        delete migrated.auto_caffeinate;
    }
    return migrated;
}

/**
 * Repair only the historical Message Backup SMB username alias. Canonical runtime input stays
 * authoritative; every string remains valid so storage typing does not add trimming or policy.
 */
function withoutMalformedPersistedMessageBackupSmbUsernameAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "message_backup_smb_username") &&
        !MessageBackupSmbUsernameSchema.safeParse(migrated.message_backup_smb_username).success
    ) {
        delete migrated.message_backup_smb_username;
    }
    return migrated;
}

/**
 * Repair only the historical Message Backup destination-mode alias. Canonical mounter selection
 * stays authoritative; persisted cleanup must not coerce or promote an alias into runtime state.
 */
function withoutMalformedPersistedMessageBackupDestinationTypeAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "message_backup_destination_type") &&
        !MessageBackupDestinationTypeSchema.safeParse(migrated.message_backup_destination_type).success
    ) {
        delete migrated.message_backup_destination_type;
    }
    return migrated;
}

/**
 * Repair only the historical Message Backup enablement alias. Canonical scheduler admission stays
 * authoritative; persisted cleanup must not coerce or promote an alias into live backup state.
 */
function withoutMalformedPersistedMessageBackupEnabledAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "message_backup_enabled") &&
        !MessageBackupEnabledSchema.safeParse(migrated.message_backup_enabled).success
    ) {
        delete migrated.message_backup_enabled;
    }
    return migrated;
}

/**
 * Repair only the historical Message Backup folder-path alias. Every string spelling remains exact;
 * persisted cleanup must not trim, normalize, resolve, or promote a path into runtime state.
 */
function withoutMalformedPersistedMessageBackupFolderPathAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "message_backup_folder_path") &&
        !MessageBackupFolderPathSchema.safeParse(migrated.message_backup_folder_path).success
    ) {
        delete migrated.message_backup_folder_path;
    }
    return migrated;
}

/**
 * Repair only non-string historical Message Backup SMB-address aliases. Unsafe-but-string rows
 * retain their established storage/recovery behavior; ConfigService blocks new writes, public
 * sanitization hides them, and SmbMounter rejects them before effects.
 */
function withoutMalformedPersistedMessageBackupSmbUrlAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "message_backup_smb_url") &&
        !MessageBackupSmbUrlSchema.safeParse(migrated.message_backup_smb_url).success
    ) {
        delete migrated.message_backup_smb_url;
    }
    return migrated;
}

/**
 * Repair only the historical Message Backup interval alias. Canonical cadence stays authoritative;
 * healthy aliases retain the dashboard's established independent compatibility projection.
 */
function withoutMalformedPersistedMessageBackupIntervalAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "message_backup_interval") &&
        !MessageBackupIntervalSchema.safeParse(migrated.message_backup_interval).success
    ) {
        delete migrated.message_backup_interval;
    }
    return migrated;
}

/**
 * Repair only the historical Message Backup retention alias. Canonical pruning policy stays
 * authoritative; persisted cleanup must not clamp, coerce, or promote an alias into runtime state.
 */
function withoutMalformedPersistedMessageBackupRetainSnapshotsAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "message_backup_retain_snapshots") &&
        !MessageBackupRetainSnapshotsSchema.safeParse(migrated.message_backup_retain_snapshots).success
    ) {
        delete migrated.message_backup_retain_snapshots;
    }
    return migrated;
}

/**
 * Repair only the historical ACME account-email alias. Canonical issuance settings remain
 * authoritative; every string stays valid so storage typing adds no trimming or email policy.
 */
function withoutMalformedPersistedAcmeEmailAliasField(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "acme_email") && !AcmeEmailSchema.safeParse(migrated.acme_email).success) {
        delete migrated.acme_email;
    }
    return migrated;
}

/**
 * Repair only the historical ACME directory-selection alias. Canonical staging selection remains
 * authoritative; persisted compatibility cleanup must not promote the alias or trigger issuance.
 */
function withoutMalformedPersistedAcmeStagingAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "acme_staging") && !AcmeStagingSchema.safeParse(migrated.acme_staging).success) {
        delete migrated.acme_staging;
    }
    return migrated;
}

/**
 * Repair only the historical Cloudflare DDNS enablement alias. Canonical enablement remains
 * authoritative; persisted compatibility cleanup must not promote the alias or wake a DNS sync.
 */
function withoutMalformedPersistedCloudflareDdnsEnabledAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "cloudflare_ddns_enabled") &&
        !CloudflareDdnsEnabledSchema.safeParse(migrated.cloudflare_ddns_enabled).success
    ) {
        delete migrated.cloudflare_ddns_enabled;
    }
    return migrated;
}

/**
 * Repair only the historical Cloudflare DDNS record-name alias. Canonical record selection remains
 * authoritative; persisted compatibility cleanup must not normalize, promote, or wake a DNS sync.
 */
function withoutMalformedPersistedCloudflareDdnsRecordAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "cloudflare_ddns_record") &&
        !CloudflareDdnsRecordSchema.safeParse(migrated.cloudflare_ddns_record).success
    ) {
        delete migrated.cloudflare_ddns_record;
    }
    return migrated;
}

/**
 * Repair only the historical Cloudflare DDNS zone-name alias. Canonical DDNS and ACME settings
 * remain authoritative; persisted cleanup must not normalize, promote, or wake either service.
 */
function withoutMalformedPersistedCloudflareDdnsZoneAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "cloudflare_ddns_zone") &&
        !CloudflareDdnsZoneSchema.safeParse(migrated.cloudflare_ddns_zone).success
    ) {
        delete migrated.cloudflare_ddns_zone;
    }
    return migrated;
}

/**
 * Repair only the historical Cloudflare DDNS proxy-mode alias. Canonical mutation settings remain
 * authoritative; persisted compatibility cleanup must not promote the alias or run a DNS sync.
 */
function withoutMalformedPersistedCloudflareDdnsProxiedAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "cloudflare_ddns_proxied") &&
        !CloudflareDdnsProxiedSchema.safeParse(migrated.cloudflare_ddns_proxied).success
    ) {
        delete migrated.cloudflare_ddns_proxied;
    }
    return migrated;
}

/**
 * Repair only the historical Cloudflare DDNS interval alias. Canonical cadence remains authoritative;
 * persisted compatibility cleanup must not clamp, coerce, or promote an alias into runtime state.
 */
function withoutMalformedPersistedCloudflareDdnsIntervalSecondsAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "cloudflare_ddns_interval_seconds") &&
        !CloudflareDdnsIntervalSecondsSchema.safeParse(migrated.cloudflare_ddns_interval_seconds).success
    ) {
        delete migrated.cloudflare_ddns_interval_seconds;
    }
    return migrated;
}

/**
 * Repair only the historical RCS discovery-cadence alias. Canonical cadence remains authoritative;
 * persisted compatibility cleanup must not clamp, coerce, promote, or wake the reconciler.
 */
function withoutMalformedPersistedRcsDiscoveryMinutesAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "rcs_discovery_minutes") &&
        !RcsDiscoveryMinutesSchema.safeParse(migrated.rcs_discovery_minutes).success
    ) {
        delete migrated.rcs_discovery_minutes;
    }
    return migrated;
}

/**
 * Repair only the historical RCS reconciliation gate alias. Canonical admission remains
 * authoritative; persisted cleanup must not promote the alias or start recovered-history writes.
 */
function withoutMalformedPersistedRcsReconcileEnabledAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "rcs_reconcile_enabled") &&
        !RcsReconcileEnabledSchema.safeParse(migrated.rcs_reconcile_enabled).success
    ) {
        delete migrated.rcs_reconcile_enabled;
    }
    return migrated;
}

/**
 * Repair only the historical FCM encryption alias. Canonical runtime admission remains authoritative;
 * persisted cleanup must not promote the alias or change whether a payload is encrypted.
 */
function withoutMalformedPersistedEncryptComsAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "encrypt_coms") && !EncryptComsSchema.safeParse(migrated.encrypt_coms).success) {
        delete migrated.encrypt_coms;
    }
    return migrated;
}

/**
 * Repair only the historical auto-start toggle alias. The current method remains the sole host
 * authority; cleanup must not promote the alias or create/remove a login item.
 */
function withoutMalformedPersistedAutoStartAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "auto_start") && !AutoStartSchema.safeParse(migrated.auto_start).success) {
        delete migrated.auto_start;
    }
    return migrated;
}

/**
 * Repair only values outside the four auto-start modes shipped by the retired config database.
 * Healthy aliases stay byte-exact and remain projection-only; cleanup never changes host authority.
 */
function withoutMalformedPersistedAutoStartMethodAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "auto_start_method") &&
        !LegacyAutoStartMethodAliasSchema.safeParse(migrated.auto_start_method).success
    ) {
        delete migrated.auto_start_method;
    }
    return migrated;
}

/**
 * Repair only a malformed historical Messages Private API alias. Neither spelling has runtime
 * authority; healthy alias-only rows and collisions retain their projection behavior.
 */
function withoutMalformedPersistedEnablePrivateApiAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "enable_private_api") &&
        !EnablePrivateApiSchema.safeParse(migrated.enable_private_api).success
    ) {
        delete migrated.enable_private_api;
    }
    return migrated;
}

/**
 * Repair only a malformed historical FaceTime Private API alias. Neither spelling has runtime
 * authority; healthy alias-only rows and collisions retain their projection behavior.
 */
function withoutMalformedPersistedEnableFtPrivateApiAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "enable_ft_private_api") &&
        !EnableFtPrivateApiSchema.safeParse(migrated.enable_ft_private_api).success
    ) {
        delete migrated.enable_ft_private_api;
    }
    return migrated;
}

/**
 * Repair only values outside the four labels recognized by the dashboard compatibility boundary. The
 * canonical provider remains the sole runtime authority; cleanup never promotes or normalizes the
 * projection-only alias, including its retired "cloudflare" value.
 */
function withoutMalformedPersistedTunnelProviderAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "tunnel_provider") &&
        !LegacyTunnelProviderAliasSchema.safeParse(migrated.tunnel_provider).success
    ) {
        delete migrated.tunnel_provider;
    }
    return migrated;
}

/**
 * Repair only a malformed historical HTTPS-enable alias. The canonical field remains the sole
 * all-interfaces listener authority; persisted cleanup must not promote the alias or start TLS.
 */
function withoutMalformedPersistedTlsEnabledAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "tls_enabled") && !TlsEnabledSchema.safeParse(migrated.tls_enabled).success) {
        delete migrated.tls_enabled;
    }
    return migrated;
}

/**
 * Repair only a malformed historical HTTPS-port alias. The canonical field remains the sole
 * listener binding authority; persisted cleanup must not coerce, promote, or rebind the port.
 */
function withoutMalformedPersistedTlsPortAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "tls_port") && !TlsPortSchema.safeParse(migrated.tls_port).success) {
        delete migrated.tls_port;
    }
    return migrated;
}

/**
 * Repair only a malformed historical HTTPS-mode alias. The canonical field remains the sole
 * certificate-source authority; persisted cleanup must not normalize, promote, or select a mode.
 */
function withoutMalformedPersistedTlsModeAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "tls_mode") && !TlsModeSchema.safeParse(migrated.tls_mode).success) {
        delete migrated.tls_mode;
    }
    return migrated;
}

/**
 * Repair only malformed historical HTTPS certificate/key path aliases. Each projection leaf is
 * independent; persisted cleanup must not normalize, pair, promote, or inspect either path.
 */
function withoutMalformedPersistedTlsCertificatePathAliasFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of ["tls_cert_path", "tls_key_path"] as const) {
        if (hasOwn(migrated, key) && !TlsCertificateFilePathSchema.safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Repair only malformed persisted product-independent projection leaves. Each alias is evaluated
 * independently and remains display-only; cleanup never normalizes or promotes it into runtime
 * TLS identity or RCS sidecar authority.
 */
function withoutMalformedPersistedProductIndependentAliasFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of Object.keys(ProductIndependentAliasSchemas) as Array<
        keyof typeof ProductIndependentAliasSchemas
    >) {
        if (hasOwn(migrated, key) && !ProductIndependentAliasSchemas[key].safeParse(migrated[key]).success) {
            delete migrated[key];
        }
    }
    return migrated;
}

/**
 * Cap only a canonical cadence that an older build accepted but the sidecar could not apply.
 * This runs for persisted loads only: fresh/direct writes outside 1..239 still reject atomically.
 * Projection aliases remain independent and are repaired leaf-locally by the function above.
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
 * Repair only a non-string historical public-address alias. Canonical runtime/TLS authority and
 * healthy historical strings stay untouched; secure-URL policy applies only to new writes.
 */
function withoutMalformedPersistedServerAddressAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "server_address") && !ServerAddressSchema.safeParse(migrated.server_address).success) {
        delete migrated.server_address;
    }
    return migrated;
}

/**
 * Repair only the historical primary-listener port alias. Canonical boot selection remains
 * authoritative; persisted compatibility cleanup must not coerce, promote, or rebind a listener.
 */
function withoutMalformedPersistedSocketPortAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "socket_port") && !SocketPortSchema.safeParse(migrated.socket_port).success) {
        delete migrated.socket_port;
    }
    return migrated;
}

/**
 * Repair only the historical Find My startup alias. Canonical startup admission remains
 * authoritative; persisted compatibility cleanup must not promote the alias or launch the app.
 */
function withoutMalformedPersistedOpenFindmyOnStartupAliasField(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "open_findmy_on_startup") &&
        !OpenFindmyOnStartupSchema.safeParse(migrated.open_findmy_on_startup).success
    ) {
        delete migrated.open_findmy_on_startup;
    }
    return migrated;
}

/**
 * Repair only the historical logging aliases. Their canonical settings already have strict,
 * defaulted schemas and remain the daemon's runtime authority; changing those rules is out of scope.
 */
function withoutMalformedPersistedLoggingAliasFields(
    payload: Record<string, unknown>
): Record<string, unknown> {
    const migrated = { ...payload };
    if (
        hasOwn(migrated, "persist_logs") &&
        !PersistLogsAliasSchema.safeParse(migrated.persist_logs).success
    ) {
        delete migrated.persist_logs;
    }
    if (
        hasOwn(migrated, "error_log_ingestion_enabled") &&
        !ErrorLogIngestionEnabledAliasSchema.safeParse(migrated.error_log_ingestion_enabled).success
    ) {
        delete migrated.error_log_ingestion_enabled;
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
    const migrated = withoutLegacyTutorialFields(
        repairPersistedCompatibilityFields && provenance === "persisted"
            ? withoutMalformedPersistedSocketPortAliasField(
                  withoutMalformedPersistedOpenFindmyOnStartupAliasField(
                      withoutMalformedPersistedCloudflareDdnsZoneAliasField(
                          withoutMalformedPersistedCloudflareDdnsRecordAliasField(
                              withoutMalformedPersistedCloudflareDdnsEnabledAliasField(
                                  withoutMalformedPersistedCloudflareDdnsProxiedAliasField(
                                      withoutMalformedPersistedCloudflareDdnsIntervalSecondsAliasField(
                                          withoutMalformedPersistedAcmeStagingAliasField(
                                              withoutMalformedPersistedAcmeEmailAliasField(
                                                  withoutMalformedPersistedMessageBackupSmbUsernameAliasField(
                                                      withoutMalformedPersistedMessageBackupSmbUrlAliasField(
                                                          withoutMalformedPersistedMessageBackupRetainSnapshotsAliasField(
                                                              withoutMalformedPersistedMessageBackupIntervalAliasField(
                                                                  withoutMalformedPersistedAutoCaffeinateAliasField(
                                                                      withoutMalformedPersistedLoggingAliasFields(
                                                                          withoutMalformedPersistedFaceTimeCallingFields(
                                                                              withoutMalformedPersistedStartMinimizedFields(
                                                                                  withoutMalformedPersistedHideDockIconFields(
                                                                                      withoutMalformedPersistedUseCustomCertificateFields(
                                                                                          withoutMalformedPersistedAutoLockMacFields(
                                                                                              withoutMalformedPersistedStartViaTerminalFields(
                                                                                                  withoutMalformedPersistedMessageBackupEnabledAliasField(
                                                                                                      withoutMalformedPersistedMessageBackupFolderPathAliasField(
                                                                                                          withoutMalformedPersistedMessageBackupDestinationTypeAliasField(
                                                                                                              withoutMalformedPersistedRcsReconcileEnabledAliasField(
                                                                                                                  withoutMalformedPersistedRcsDiscoveryMinutesAliasField(
                                                                                                                      withoutMalformedPersistedServerAddressAliasField(
                                                                                                                          withoutMalformedPersistedEncryptComsAliasField(
                                                                                                                              withoutMalformedPersistedAutoStartMethodAliasField(
                                                                                                                                  withoutMalformedPersistedEnablePrivateApiAliasField(
                                                                                                                                      withoutMalformedPersistedEnableFtPrivateApiAliasField(
                                                                                                                                          withoutMalformedPersistedAutoStartAliasField(
                                                                                                                                              withoutMalformedPersistedTlsEnabledAliasField(
                                                                                                                                                  withoutMalformedPersistedTlsPortAliasField(
                                                                                                                                                      withoutMalformedPersistedTlsModeAliasField(
                                                                                                                                                          withoutMalformedPersistedTlsCertificatePathAliasFields(
                                                                                                                                                              withoutMalformedPersistedProductIndependentAliasFields(
                                                                                                                                                                  withoutMalformedPersistedTunnelProviderAliasField(
                                                                                                                                                                      withoutMalformedPersistedProxyFields(
                                                                                                                                                                          withBoundedPersistedRcsPingMinutes(
                                                                                                                                                                              withoutRetiredRuntimeIdentityConfigFields(
                                                                                                                                                                                  withoutRetiredZrokConfigFields(
                                                                                                                                                                                      withoutRetiredZrokTokenConfigFields(
                                                                                                                                                                                          withoutPersistedNonAuthorityCompatibilityFields(
                                                                                                                                                                                              payload
                                                                                                                                                                                          )
                                                                                                                                                                                      )
                                                                                                                                                                                  )
                                                                                                                                                                              )
                                                                                                                                                                          )
                                                                                                                                                                      )
                                                                                                                                                                  )
                                                                                                                                                              )
                                                                                                                                                          )
                                                                                                                                                      )
                                                                                                                                                  )
                                                                                                                                              )
                                                                                                                                          )
                                                                                                                                      )
                                                                                                                                  )
                                                                                                                              )
                                                                                                                          )
                                                                                                                      )
                                                                                                                  )
                                                                                                              )
                                                                                                          )
                                                                                                      )
                                                                                                  )
                                                                                              )
                                                                                          )
                                                                                      )
                                                                                  )
                                                                              )
                                                                          )
                                                                      )
                                                                  )
                                                              )
                                                          )
                                                      )
                                                  )
                                              )
                                          )
                                      )
                                  )
                              )
                          )
                      )
                  )
              )
            : payload
    );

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

export function parseConfigSafe(input: unknown): z.SafeParseReturnType<unknown, Config> {
    try {
        return { success: true, data: parseConfig(input) };
    } catch (error) {
        if (error instanceof z.ZodError) return { success: false, error };
        throw error;
    }
}

/** The fully-defaulted, explicitly fresh configuration. */
export const DEFAULT_CONFIG: Config = migrateConfigPayload({}, "fresh");
