/** Browser-safe field names and current value rules shared by config readers and writers.
 * Read/write admission and legacy normalization remain explicit at each boundary. */

// Config value rules and retired field names as plain numbers and arrays. They are shared by the
// browser guards (in this file and client.ts), the zod contract in contracts.ts and the daemon's
// config code in packages/bbd/src/config. Some places still keep their own copies, for example the
// TLS status contract in contracts.ts and client.ts, the dashboard's DDNS interval and TLS port
// fields and the config stores' retired Zrok token cleanup. Keep this file free of zod: the
// dashboard bundles it.
export const CONFIG_PORT_MIN = 1;
export const CONFIG_PORT_MAX = 65_535;
/** libgm accepts whole-minute liveness pings below 4 hours, so the setting stops at 239 minutes. */
export const RCS_PING_MINUTES_MAX = 239;
export const CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS = 60;
/**
 * Node clamps timer delays above a signed 32-bit millisecond value to a near-immediate timer. Keep
 * the configured seconds inside that boundary so a corrupted/legacy value cannot turn DDNS into a
 * request loop.
 */
export const CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS = Math.floor(2_147_483_647 / 1000);
export const SETUP_STATE_VALUES = Object.freeze(["required", "complete"] as const);
export const AUTO_START_METHOD_VALUES = Object.freeze(["unset", "login-item"] as const);
/** The legacy auto_start_method spelling also keeps the values older builds stored. */
export const LEGACY_AUTO_START_METHOD_VALUES = Object.freeze(["unset", "login-item", "none", "launch-agent"] as const);
export const TUNNEL_PROVIDER_VALUES = Object.freeze(["zrok", "lan", "none"] as const);
/** The legacy tunnel_provider spelling also keeps the removed Cloudflare tunnel mode. */
export const LEGACY_TUNNEL_PROVIDER_VALUES = Object.freeze(["cloudflare", "zrok", "lan", "none"] as const);
export const TLS_MODE_VALUES = Object.freeze(["self-signed", "letsencrypt", "custom"] as const);
export const MESSAGE_BACKUP_DESTINATION_TYPE_VALUES = Object.freeze(["folder", "smb"] as const);
export const MESSAGE_BACKUP_INTERVAL_VALUES = Object.freeze(["hourly", "daily", "weekly"] as const);

/** Derived runtime identity belongs to the live status route, never durable configuration. */
export const RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS = Object.freeze([
    "computerId",
    "computer_id",
    "detectedImessage",
    "detected_imessage"
] as const);
/** Retired reserved-share preferences; the daemon supports public Zrok shares only. */
export const RETIRED_ZROK_CONFIG_KEYS = Object.freeze([
    "zrokReserveTunnel",
    "zrok_reserve_tunnel",
    "zrokReservedName",
    "zrok_reserved_name"
] as const);
/** Retired enrollment credentials; externally enrolled public shares need no daemon token. */
export const RETIRED_ZROK_TOKEN_CONFIG_KEYS = Object.freeze(["zrokToken", "zrok_token"] as const);
/** Retired "Lock Mac When Gator Starts" switch; macOS no longer ships the lock tool it used. */
export const RETIRED_AUTO_LOCK_MAC_CONFIG_KEYS = Object.freeze(["autoLockMac", "auto_lock_mac"] as const);

export type ConfigValueGuard = (value: unknown) => boolean;
type UnknownGuard = ConfigValueGuard;
const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
const hasExactOwnKeys = (
    value: Record<string, unknown>,
    required: readonly string[],
    optional: readonly string[] = []
): boolean =>
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const isConfigString: UnknownGuard = value => typeof value === "string";
const isConfigBoolean: UnknownGuard = value => typeof value === "boolean";
const isConfigPort: UnknownGuard = value =>
    typeof value === "number" && Number.isInteger(value) && value >= CONFIG_PORT_MIN && value <= CONFIG_PORT_MAX;
const isPositiveConfigInteger: UnknownGuard = value =>
    typeof value === "number" && Number.isInteger(value) && value >= 1;
const isRcsPingMinutes: UnknownGuard = value =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= RCS_PING_MINUTES_MAX;
const isCloudflareDdnsIntervalSeconds: UnknownGuard = value =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS &&
    value <= CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS;
/** A guard that accepts exactly the listed strings. */
export const oneOfConfigStrings =
    (values: readonly string[]): ConfigValueGuard =>
    value =>
        typeof value === "string" && values.includes(value);
const isAutoStartMethod = oneOfConfigStrings(AUTO_START_METHOD_VALUES);
const isTunnelProvider = oneOfConfigStrings(TUNNEL_PROVIDER_VALUES);
const isTlsMode = oneOfConfigStrings(TLS_MODE_VALUES);
const isMessageBackupDestinationType = oneOfConfigStrings(MESSAGE_BACKUP_DESTINATION_TYPE_VALUES);
const isMessageBackupInterval = oneOfConfigStrings(MESSAGE_BACKUP_INTERVAL_VALUES);

const isPublicNotificationConfig: UnknownGuard = value => {
    if (!isRecord(value) || !hasExactOwnKeys(value, ["defaultProvider", "fcm", "webpush"])) {
        return false;
    }
    if (
        (value.defaultProvider !== "fcm" && value.defaultProvider !== "webpush") ||
        !isRecord(value.fcm) ||
        !hasExactOwnKeys(value.fcm, ["enabled"], ["oauthClientId"]) ||
        typeof value.fcm.enabled !== "boolean" ||
        (value.fcm.oauthClientId !== undefined && typeof value.fcm.oauthClientId !== "string") ||
        !isRecord(value.webpush) ||
        !hasExactOwnKeys(value.webpush, ["enabled"], ["vapidPublicKey", "vapidSubject"]) ||
        typeof value.webpush.enabled !== "boolean" ||
        (value.webpush.vapidPublicKey !== undefined && typeof value.webpush.vapidPublicKey !== "string") ||
        (value.webpush.vapidSubject !== undefined && typeof value.webpush.vapidSubject !== "string")
    ) {
        return false;
    }
    return true;
};

/** Each reviewed canonical name has an explicit dashboard spelling and current value guard. */
const readWrite = <Alias extends string>(alias: Alias, guard: ConfigValueGuard) =>
    Object.freeze({ alias, guard, writable: true as const });
const readOnly = <Alias extends string>(alias: Alias, guard: ConfigValueGuard) =>
    Object.freeze({ alias, guard, writable: false as const });
export const CONFIG_READ_FIELDS = Object.freeze({
    configSchemaVersion: readWrite("config_schema_version", value => value === 1),
    setupState: readWrite("setup_state", oneOfConfigStrings(SETUP_STATE_VALUES)),
    passwordConfigured: readOnly("password_configured", isConfigBoolean),
    socketPort: readWrite("socket_port", isConfigPort),
    serverAddress: readWrite("server_address", isConfigString),
    autoCaffeinate: readWrite("auto_caffeinate", isConfigBoolean),
    autoStart: readWrite("auto_start", isConfigBoolean),
    autoStartMethod: readWrite("auto_start_method", isAutoStartMethod),
    enablePrivateApi: readWrite("enable_private_api", isConfigBoolean),
    enableFtPrivateApi: readWrite("enable_ft_private_api", isConfigBoolean),
    encryptComs: readWrite("encrypt_coms", isConfigBoolean),
    tunnelProvider: readWrite("tunnel_provider", isTunnelProvider),
    cloudflareDdnsEnabled: readWrite("cloudflare_ddns_enabled", isConfigBoolean),
    cloudflareDdnsRecord: readWrite("cloudflare_ddns_record", isConfigString),
    cloudflareDdnsZone: readWrite("cloudflare_ddns_zone", isConfigString),
    cloudflareDdnsProxied: readWrite("cloudflare_ddns_proxied", isConfigBoolean),
    cloudflareDdnsIntervalSeconds: readWrite("cloudflare_ddns_interval_seconds", isCloudflareDdnsIntervalSeconds),
    tlsEnabled: readWrite("tls_enabled", isConfigBoolean),
    tlsPort: readWrite("tls_port", isConfigPort),
    tlsMode: readWrite("tls_mode", isTlsMode),
    tlsCertPath: readWrite("tls_cert_path", isConfigString),
    tlsKeyPath: readWrite("tls_key_path", isConfigString),
    tlsDomain: readWrite("tls_domain", isConfigString),
    acmeEmail: readWrite("acme_email", isConfigString),
    acmeStaging: readWrite("acme_staging", isConfigBoolean),
    rcsEnabled: readWrite("rcs_enabled", isConfigBoolean),
    rcsPingMinutes: readWrite("rcs_ping_minutes", isRcsPingMinutes),
    rcsReconcileEnabled: readWrite("rcs_reconcile_enabled", isConfigBoolean),
    imessageRestoredFeaturesEnabled: readWrite("imessage_restored_features_enabled", isConfigBoolean),
    rcsDiscoveryMinutes: readWrite("rcs_discovery_minutes", isPositiveConfigInteger),
    openFindmyOnStartup: readWrite("open_findmy_on_startup", isConfigBoolean),
    messageBackupEnabled: readWrite("message_backup_enabled", isConfigBoolean),
    messageBackupDestinationType: readWrite("message_backup_destination_type", isMessageBackupDestinationType),
    messageBackupFolderPath: readWrite("message_backup_folder_path", isConfigString),
    messageBackupSmbUrl: readWrite("message_backup_smb_url", isConfigString),
    messageBackupSmbUsername: readWrite("message_backup_smb_username", isConfigString),
    messageBackupInterval: readWrite("message_backup_interval", isMessageBackupInterval),
    messageBackupRetainSnapshots: readWrite("message_backup_retain_snapshots", isPositiveConfigInteger),
    persistLogs: readWrite("persist_logs", isConfigBoolean),
    errorLogIngestionEnabled: readWrite("error_log_ingestion_enabled", isConfigBoolean),
    exposeAppleScreening: readWrite("expose_apple_screening", isConfigBoolean),
    proxyService: readWrite("proxy_service", isConfigString),
    startMinimized: readWrite("start_minimized", isConfigBoolean),
    startViaTerminal: readWrite("start_via_terminal", isConfigBoolean),
    useCustomCertificate: readWrite("use_custom_certificate", isConfigBoolean),
    facetimeCalling: readWrite("facetime_calling", isConfigBoolean),
    hideDockIcon: readWrite("hide_dock_icon", isConfigBoolean),
    tutorialIsDone: readWrite("tutorial_is_done", isConfigBoolean),
    notifications: readWrite("notifications", isPublicNotificationConfig)
});
export type CanonicalConfigField = keyof typeof CONFIG_READ_FIELDS;
export type DashboardConfigField = (typeof CONFIG_READ_FIELDS)[CanonicalConfigField]["alias"];
export const CONFIG_CANONICAL_KEY_MAP = Object.fromEntries(
    Object.entries(CONFIG_READ_FIELDS).map(([key, { alias }]) => [key, alias])
) as { readonly [K in CanonicalConfigField]: (typeof CONFIG_READ_FIELDS)[K]["alias"] };
export const CONFIG_DASHBOARD_VALUE_GUARDS = Object.fromEntries(
    Object.values(CONFIG_READ_FIELDS).map(({ alias, guard }) => [alias, guard])
) as Readonly<Record<DashboardConfigField, ConfigValueGuard>>;
export const CONFIG_SECRET_KEY_MAP = {
    password: "password",
    cloudflareDdnsApiToken: "cloudflare_ddns_api_token",
    messageBackupSmbPassword: "message_backup_smb_password"
} as const;
