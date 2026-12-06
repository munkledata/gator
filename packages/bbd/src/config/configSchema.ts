import { z } from "zod";
import {
    AUTO_START_METHOD_VALUES,
    CONFIG_PORT_MAX,
    CONFIG_PORT_MIN,
    isAcceptedConfigPatchKey,
    MESSAGE_BACKUP_DESTINATION_TYPE_VALUES,
    MESSAGE_BACKUP_INTERVAL_VALUES,
    RCS_PING_MINUTES_MAX,
    RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS,
    RETIRED_FACETIME_CONFIG_KEYS,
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

/** Primary listener port. */
const SocketPortSchema = z.number().int().min(CONFIG_PORT_MIN).max(CONFIG_PORT_MAX);

/**
 * Public-address storage shape. Secure-URL policy stays at ConfigService so historical strings
 * remain boot-recoverable.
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

/** Find My startup preference. */
const OpenFindmyOnStartupSchema = z.boolean();

/** Legacy auto-start toggle; coerceLegacy carries a stored true forward into autoStartMethod. */
const AutoStartSchema = z.boolean();

/** Current host-login modes accepted by the canonical runtime setting. */
const AutoStartMethodSchema = z.enum(AUTO_START_METHOD_VALUES);

/** Messages Private API opt-in. */
const EnablePrivateApiSchema = z.boolean();

/** FaceTime Private API opt-in. */

/** Current tunnel modes accepted by the daemon's runtime authority. */
const TunnelProviderSchema = z.enum(TUNNEL_PROVIDER_VALUES);

/** Public Zrok admission (enableZrok). */
const ZrokEnabledSchema = z.boolean();

/** Built-in HTTPS admission. */
const TlsEnabledSchema = z.boolean();

/** Built-in HTTPS listener port. */
const TlsPortSchema = z.number().int().min(CONFIG_PORT_MIN).max(CONFIG_PORT_MAX);

/** Built-in HTTPS certificate source. */
const TlsModeSchema = z.enum(TLS_MODE_VALUES);

/** Built-in HTTPS certificate/key paths. */
const TlsCertificateFilePathSchema = z.string();

/** Message Backup scheduler admission. */
const MessageBackupEnabledSchema = z.boolean();

/** Message Backup destination mode. */
const MessageBackupDestinationTypeSchema = z.enum(MESSAGE_BACKUP_DESTINATION_TYPE_VALUES);

/** Message Backup folder path. */
const MessageBackupFolderPathSchema = z.string();

/**
 * Message Backup SMB address storage shape. Credential-free URL policy remains at ConfigService,
 * sanitizeConfig, and the mount boundary so historical strings stay boot-compatible and
 * recoverable without becoming public or mountable.
 */
const MessageBackupSmbUrlSchema = z.string();

/** Message Backup SMB username. */
const MessageBackupSmbUsernameSchema = z.string();

/** Message Backup SMB credential; the vault stores it. */
const MessageBackupSmbPasswordSchema = z.string();

/** Message Backup cadence. */
const MessageBackupIntervalSchema = z.enum(MESSAGE_BACKUP_INTERVAL_VALUES);

/** Message Backup snapshot retention. */
const MessageBackupRetainSnapshotsSchema = WholeNumberSchema.min(1);

/** ACME account email. */
const AcmeEmailSchema = z.string();

/** ACME directory selection. */
const AcmeStagingSchema = z.boolean();

/** Cloudflare DDNS enablement. */
const CloudflareDdnsEnabledSchema = z.boolean();

/** Cloudflare API credential; the vault stores it. */
const CloudflareDdnsApiTokenSchema = z.string();

/** Cloudflare DDNS record name. */
const CloudflareDdnsRecordSchema = z.string();

/** Cloudflare DDNS zone name. */
const CloudflareDdnsZoneSchema = z.string();

/** Cloudflare DDNS proxy mode. */
const CloudflareDdnsProxiedSchema = z.boolean();

/** Cloudflare DDNS cadence. */
const CloudflareDdnsIntervalSecondsSchema = z
    .number()
    .finite()
    .int()
    .min(CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS)
    .max(CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS);

/** RCS recovered-history admission. */
const RcsReconcileEnabledSchema = z.boolean();
/** FP-006 owner switch for the restored iMessage helper features; see IMessageRestoredFeatures.ts. */
const IMessageRestoredFeaturesEnabledSchema = z.boolean();

/** FCM payload-encryption gate. */
const EncryptComsSchema = z.boolean();

/** RCS discovery cadence. */
const RcsDiscoveryMinutesSchema = WholeNumberSchema.min(1);

/**
 * libgm accepts whole-minute liveness pings in [1 minute, 4 hours). Keep the user-visible
 * configuration inside that effective range instead of persisting a value the sidecar ignores.
 */
const RcsPingMinutesSchema = z.number().int().min(1).max(RCS_PING_MINUTES_MAX);

/** The exact pre-range policy, used only to recognize values an older build validly persisted. */
const PreviouslyAcceptedRcsPingMinutesSchema = WholeNumberSchema.min(1);

/** Version of the JSON configuration payload stored in the `config` row. */
export const CURRENT_CONFIG_SCHEMA_VERSION = 1 as const;

/** Authoritative first-run state. Legacy tutorial booleans are migrated into this field. */
export const SetupStateSchema = z.enum(SETUP_STATE_VALUES);
export type SetupState = z.infer<typeof SetupStateSchema>;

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
        setupState: SetupStateSchema,
        // Temporary setup compatibility leaf. Persisted rows migrate a valid v0 boolean into
        // setupState and remove it; direct current callers retain a valid typed value.
        tutorialIsDone: z.boolean().optional(),
        socketPort: SocketPortSchema.default(1234),
        serverAddress: ServerAddressSchema.default(""),
        password: z.string().default(""),
        autoCaffeinate: z.boolean().default(false),
        // Legacy on/off auto-start toggle. Superseded by `autoStartMethod` below (coerceLegacy
        // migrates a stored canonical `autoStart: true` forward only when the method is absent).
        autoStart: AutoStartSchema.default(false),
        // "Auto Start Method" — the dropdown. 'unset' = off, 'login-item' = start at login. (A
        // former 'launch-agent'/crash-persistent option was removed — coerceLegacy folds it into
        // 'login-item'.) Consumed by AutoStartService (host-platform/autoStart.ts) via the
        // config-changed bus in backend.ts.
        autoStartMethod: AutoStartMethodSchema.default("unset"),
        // Retain the historical value so an older saved `true` remains visible and can be turned off.
        // It has no runtime authority, and the public write path rejects a new `true` value.
        enablePrivateApi: EnablePrivateApiSchema.default(false),
        // Retained as a typed persistence/client-compatibility field. Sensitive FCM payloads no
        // longer derive a key from the shared password: enrolled devices use their random V2 key,
        // while devices without one receive metadata-only wakes regardless of this legacy toggle.
        encryptComs: EncryptComsSchema.default(false),
        // Cloudflare tunnel was removed as an option; a legacy stored "cloudflare" is
        // coerced to "none" by parseConfig's preprocess so it can't fail the enum on boot.
        tunnelProvider: TunnelProviderSchema.default("none"),
        // The Zrok enablement command still has live runtime authority. No default: absence stays
        // distinct from an explicit false.
        enableZrok: ZrokEnabledSchema.optional(),
        // Do not narrow this to an enum: older builds persisted several provider display labels.
        proxyService: ProxyServiceSchema.optional(),
        // A typed legacy UI preference with no daemon or shell effect.
        startViaTerminal: StartViaTerminalSchema.optional(),
        // The retired server used this flag to switch its main Dynamic-DNS listener to HTTPS. The
        // current daemon's separate TLS listener is controlled only by tlsEnabled/tlsMode below.
        // Keep this historical leaf typed without mapping it onto that security-sensitive runtime.
        useCustomCertificate: UseCustomCertificateSchema.optional(),
        // The Electron shell reads this at boot and live; absence means off.
        hideDockIcon: HideDockIconSchema.optional(),
        // The Electron shell reads this at boot; absence means off.
        startMinimized: StartMinimizedSchema.optional(),
        // Cloudflare dynamic DNS — keep a custom-domain A record pointed at the
        // server's current public IP (for a home/dynamic-IP server).
        cloudflareDdnsEnabled: CloudflareDdnsEnabledSchema.default(false),
        cloudflareDdnsApiToken: CloudflareDdnsApiTokenSchema.default(""),
        cloudflareDdnsRecord: CloudflareDdnsRecordSchema.default(""),
        cloudflareDdnsZone: CloudflareDdnsZoneSchema.default(""),
        cloudflareDdnsProxied: CloudflareDdnsProxiedSchema.default(false),
        cloudflareDdnsIntervalSeconds: CloudflareDdnsIntervalSecondsSchema.default(
            CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS
        ),
        // Built-in TLS: when enabled, bbd serves HTTPS on tlsPort (0.0.0.0) for remote
        // clients, in addition to the primary plain-HTTP listener (loopback by default, or
        // all interfaces after an explicit LAN choice).
        tlsEnabled: TlsEnabledSchema.default(false),
        tlsPort: TlsPortSchema.default(1235),
        // How the cert is sourced: a self-signed cert (default; triggers client trust
        // warnings), a real Let's Encrypt cert via the Cloudflare dns-01 challenge, or a
        // user-supplied cert/key on disk.
        tlsMode: TlsModeSchema.default("self-signed"),
        tlsCertPath: TlsCertificateFilePathSchema.default(""),
        tlsKeyPath: TlsCertificateFilePathSchema.default(""),
        // The certificate domain (CN/SAN). Empty -> derived from serverAddress's host.
        tlsDomain: z.string().default(""),
        // Let's Encrypt (dns-01): the account email and a staging toggle for testing.
        // Issuance reuses the Cloudflare DDNS token + zone for the _acme-challenge record.
        acmeEmail: AcmeEmailSchema.default(""),
        acmeStaging: AcmeStagingSchema.default(false),
        // RCS bridge (Google Messages web-pairing sidecar). Off by default — enabling it
        // spawns the supervised `gator-rcs` child (see rcs/RcsSidecarService.ts). rcsPingMinutes
        // is the libgm liveness-ping cadence handed to the sidecar (NotifyDittoActivity default 20).
        rcsEnabled: z.boolean().default(false),
        rcsPingMinutes: RcsPingMinutesSchema.default(20),
        // The forward reconciler (rcs/RcsReconciler.ts) — the periodic "what does the phone have
        // that I don't?" sweep. DEFAULT FALSE ON PURPOSE: it is the first RCS component that
        // WRITES recovered history rather than only recording facts. It shipped dark at first; since
        // the Nov 2026 review it is on by default, because the live stream alone loses any text that
        // arrives while the sidecar restarts. Turning it off needs no redeploy and no restart.
        rcsReconcileEnabled: RcsReconcileEnabledSchema.default(true),
        // FP-006: the owner's switch for the restored iMessage features (group tapbacks, replies,
        // edits, effects, read state, cards, multi-file attachments, subjects). DEFAULT FALSE. Each
        // feature is advertised only when this is on AND the running helper is a listed FP-006
        // build (private-api/IMessageRestoredFeatures.ts). Read on every server-info and request.
        imessageRestoredFeaturesEnabled: IMessageRestoredFeaturesEnabledSchema.default(false),
        // Minutes between conversation-list discoveries. The sweep itself runs every 60s off
        // stored state; this only bounds how often we re-ask the phone for the conversation list.
        rcsDiscoveryMinutes: RcsDiscoveryMinutesSchema.default(5),
        // Briefly launch Find My.app at startup so Apple refreshes the device/item coordinate
        // caches (the only lever on macOS 14.4+).
        openFindmyOnStartup: OpenFindmyOnStartupSchema.default(false),
        // Message backup — periodic archive of chat.db snapshots, per-conversation JSON
        // exports, and incremental attachment copies to a local folder or an SMB share the
        // daemon mounts itself (message-backup/MessageBackupService.ts).
        messageBackupEnabled: MessageBackupEnabledSchema.default(false),
        messageBackupDestinationType: MessageBackupDestinationTypeSchema.default("folder"),
        messageBackupFolderPath: MessageBackupFolderPathSchema.default(""),
        // e.g. "smb://server/share" (a Windows-style "//server/share" is normalized on use).
        messageBackupSmbUrl: MessageBackupSmbUrlSchema.default(""),
        messageBackupSmbUsername: MessageBackupSmbUsernameSchema.default(""),
        // Vaulted in the macOS Keychain (VaultedConfigStore) and stripped from every
        // config read path (sanitize.ts).
        messageBackupSmbPassword: MessageBackupSmbPasswordSchema.default(""),
        messageBackupInterval: MessageBackupIntervalSchema.default("daily"),
        messageBackupRetainSnapshots: MessageBackupRetainSnapshotsSchema.default(7),
        // Warn/error/fatal lines always go to the rolling file in the app's logs dir. When on,
        // include lower-level entries that reach the log buffer too. Applied at boot; toggling it
        // takes effect on the next restart.
        persistLogs: z.boolean().default(false),
        // Accept client error-report uploads (POST /api/v1/error-reports) and write categorized
        // (fingerprinted) logs to <userData>/error-reports. Off by default — opt-in on the receiving
        // side (like persistLogs); the server advertises `supports_error_log_upload` = this flag, so
        // the app only uploads once the operator turns it on. Applied live (no restart).
        errorLogIngestionEnabled: z.boolean().default(false),
        // Send Apple's Messages screening flags to clients: `isFiltered` on chats (chat.is_filtered)
        // and `isSpam` on messages (message.is_spam). Off by default; while off the fields are
        // omitted entirely and server info advertises `supports_apple_screening: false`. Applied
        // live (no restart).
        exposeAppleScreening: z.boolean().default(false),
        notifications: NotificationsConfigSchema
    })
    // Persisted-load migration removes arbitrary historical leaves into storage-private quarantine
    // before this parser runs. Every fresh/direct caller must fail visibly on an unknown key.
    .strict()
    // Shallow config patches use explicit undefined as an in-memory deletion marker, and zod keeps
    // an optional field that the input set to explicit undefined as an own undefined key. Drop
    // every such key here. Only optional fields can be undefined at this point: zod has already
    // filled every defaulted field and rejected an undefined required one.
    .transform(config => {
        const normalized = { ...config };
        for (const key of Object.keys(normalized) as Array<keyof typeof normalized>) {
            if (normalized[key] === undefined) delete normalized[key];
        }
        return normalized;
    })
    .prefault({ configSchemaVersion: CURRENT_CONFIG_SCHEMA_VERSION, setupState: "required" });

const UNKNOWN_CONFIG_FIELDS_MESSAGE = "Unknown configuration fields are not allowed";
const RETIRED_CONFIG_KEY_SET: ReadonlySet<string> = new Set([
    ...RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS,
    ...RETIRED_ZROK_CONFIG_KEYS,
    ...RETIRED_ZROK_TOKEN_CONFIG_KEYS,
    ...RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS,
    ...RETIRED_FACETIME_CONFIG_KEYS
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

/** Reject the retired FaceTime switches without reflecting their submitted values. */
function retiredFaceTimeConfigIssues(record: Readonly<Record<string, unknown>>): RetiredConfigIssue[] {
    const issues: RetiredConfigIssue[] = [];
    for (const key of RETIRED_FACETIME_CONFIG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            issues.push({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: "FaceTime is retired and cannot be stored"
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
        ...retiredAutoLockMacConfigIssues(record),
        ...retiredFaceTimeConfigIssues(record)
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
 * safety cleanup still runs instead of quietly archiving them. A persisted row's snake_case aliases
 * also go to the migration half, where withoutPersistedSnakeCaseAliases removes them; a direct or
 * fresh payload that names one is rejected like any other unknown field.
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
                if (
                    isAcceptedConfigPatchKey(key) ||
                    isRetiredConfigKey(key) ||
                    (quarantineUnknownFields && isSnakeCaseAliasConfigKey(key))
                ) {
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
 * Read the historical setup flag with the precedence earlier builds used: an actual boolean
 * snake_case value (possible only in a persisted version-0 row) wins over camelCase. Non-boolean
 * passthrough data is not trustworthy setup evidence and is treated as absent.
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
 * The 50 snake_case spellings ("aliases") that older dashboards stored next to the camelCase
 * settings. They are not config keys: only a persisted load accepts them, as input for
 * withoutPersistedSnakeCaseAliases, which removes every one of them. A direct write that names one
 * is rejected like any other unknown field.
 */
const SNAKE_CASE_ALIAS_CONFIG_KEYS = [
    // Setup and version metadata: only the camelCase keys decide setup and the payload version.
    "config_schema_version",
    "setup_state",
    "tutorial_is_done",
    // The two aliases the runtime still obeys when their camelCase key is missing.
    "proxy_service",
    "enable_zrok",
    // Write-only secrets: the vault owns the camelCase values, and a stored alias is never promoted.
    "cloudflare_ddns_api_token",
    "message_backup_smb_password",
    // Display-only spellings: the runtime reads only the camelCase key or its default.
    "socket_port",
    "server_address",
    "auto_caffeinate",
    "auto_start",
    "auto_start_method",
    "enable_private_api",
    "encrypt_coms",
    "tunnel_provider",
    "start_via_terminal",
    "use_custom_certificate",
    "hide_dock_icon",
    "start_minimized",
    "cloudflare_ddns_enabled",
    "cloudflare_ddns_record",
    "cloudflare_ddns_zone",
    "cloudflare_ddns_proxied",
    "cloudflare_ddns_interval_seconds",
    "tls_enabled",
    "tls_port",
    "tls_mode",
    "tls_cert_path",
    "tls_key_path",
    "tls_domain",
    "acme_email",
    "acme_staging",
    "rcs_enabled",
    "rcs_ping_minutes",
    "rcs_reconcile_enabled",
    "imessage_restored_features_enabled",
    "rcs_discovery_minutes",
    "open_findmy_on_startup",
    "message_backup_enabled",
    "message_backup_destination_type",
    "message_backup_folder_path",
    "message_backup_smb_url",
    "message_backup_smb_username",
    "message_backup_interval",
    "message_backup_retain_snapshots",
    "persist_logs",
    "error_log_ingestion_enabled",
    "expose_apple_screening"
] as const;
const SNAKE_CASE_ALIAS_CONFIG_KEY_SET: ReadonlySet<string> = new Set(SNAKE_CASE_ALIAS_CONFIG_KEYS);

function isSnakeCaseAliasConfigKey(key: string): boolean {
    return SNAKE_CASE_ALIAS_CONFIG_KEY_SET.has(key);
}

/**
 * Leave one spelling for every setting in a persisted row. This runs before every other repair.
 *
 * The rules keep the runtime behavior of earlier builds:
 * - proxy_service and enable_zrok: when the row has no own camelCase key, copy a valid alias value
 *   into it, because the runtime used the alias in that case (the LAN listener choice and the Zrok
 *   share). Never copy next to an existing camelCase key, even a malformed one: removing a malformed
 *   proxyService later must not let a stale `proxy_service: "lan-url"` open the primary listener on
 *   every network interface. A malformed alias is dropped, so a malformed enable_zrok no longer
 *   stops boot; Zrok then stays off unless tunnelProvider is "zrok".
 * - Every other alias: delete it and never copy it. The camelCase value or its default wins, as it
 *   already did at runtime. This includes the two secret aliases, which earlier builds also
 *   deleted, and tutorial_is_done: in a version-0 row (no own configSchemaVersion) the setup
 *   decision reads it from the original payload, not from this result (legacyTutorialSetupState,
 *   where its value still wins over tutorialIsDone), so deleting it here changes nothing.
 *
 * camelCase, retired and unknown keys are left alone. A row without aliases keeps exactly the same
 * entries, so the store does not rewrite it, and a second run changes nothing.
 */
function withoutPersistedSnakeCaseAliases(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    if (!hasOwn(migrated, "proxyService") && ProxyServiceSchema.safeParse(migrated.proxy_service).success) {
        migrated.proxyService = migrated.proxy_service;
    }
    if (!hasOwn(migrated, "enableZrok") && ZrokEnabledSchema.safeParse(migrated.enable_zrok).success) {
        migrated.enableZrok = migrated.enable_zrok;
    }
    for (const key of SNAKE_CASE_ALIAS_CONFIG_KEYS) delete migrated[key];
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
        // withoutPersistedSnakeCaseAliases has already run, so only the camelCase settings are left
        // to change. An explicit LAN or "none" tunnel choice stays as stored.
        if (migrated.tunnelProvider === "zrok") migrated.tunnelProvider = "none";
        // Turn Zrok admission off with an explicit false, as earlier builds did, instead of leaving it unset.
        migrated.enableZrok = false;
        // Keep a non-Zrok display choice; clear only a Zrok label.
        if (isZrokLabel(migrated.proxyService)) migrated.proxyService = null;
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
 * Remove the retired FaceTime switches, whatever their stored values, from an established row, for
 * the same reason as the Auto Lock switch above.
 */
function withoutRetiredFaceTimeConfigFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    for (const key of RETIRED_FACETIME_CONFIG_KEYS) delete migrated[key];
    return migrated;
}

/**
 * Remove a malformed stored proxyService before a persisted row reaches the strict schema.
 *
 * A healthy value stays untouched. The alias step never copies proxy_service next to an existing
 * proxyService and always deletes the alias, so removing a malformed value here cannot expose a stale
 * `proxy_service: "lan-url"` fallback and broaden the listener to 0.0.0.0. Raw malformed values are
 * discarded rather than copied to a second persistence/logging surface.
 */
function withoutMalformedPersistedProxyFields(payload: Record<string, unknown>): Record<string, unknown> {
    const migrated = { ...payload };
    if (hasOwn(migrated, "proxyService") && !ProxyServiceSchema.safeParse(migrated.proxyService).success) {
        delete migrated.proxyService;
    }
    return migrated;
}

/**
 * Cap only a canonical cadence that an older build accepted but the sidecar could not apply.
 * This runs for persisted loads only: fresh/direct writes outside 1..239 still reject atomically.
 * A stored rcs_ping_minutes alias never reaches this step: withoutPersistedSnakeCaseAliases deletes it.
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
 * The five optional camelCase settings that a persisted load repairs one field at a time, each paired
 * with the same schema its ConfigSchemaCore field uses.
 *
 * Optional fields left out on purpose: tutorialIsDone (withoutLegacyTutorialFields), proxyService
 * (withoutMalformedPersistedProxyFields), and enableZrok, which is never dropped for a malformed value.
 * No snake_case alias reaches this table: withoutPersistedSnakeCaseAliases deletes them first.
 */
const PersistedLeafRepairSchemas: Readonly<Record<string, z.ZodTypeAny>> = {
    startViaTerminal: StartViaTerminalSchema,
    useCustomCertificate: UseCustomCertificateSchema,
    hideDockIcon: HideDockIconSchema,
    startMinimized: StartMinimizedSchema
};

/**
 * Remove each listed field whose stored value fails its schema. This only deletes, so a healthy value
 * and every unlisted field stay exactly as stored. Each field is checked on its own, so the row order
 * does not change the result.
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
        repaired = withoutPersistedSnakeCaseAliases(repaired);
        repaired = withoutRetiredZrokTokenConfigFields(repaired);
        repaired = withoutRetiredZrokConfigFields(repaired);
        repaired = withoutRetiredRuntimeIdentityConfigFields(repaired);
        repaired = withoutRetiredAutoLockMacConfigFields(repaired);
        repaired = withoutRetiredFaceTimeConfigFields(repaired);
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
