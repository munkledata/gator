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
/**
 * The lowest local port (socketPort) a new save may choose: macOS lets only root listen on a
 * loopback port below 1024. Only new saves are checked (the dashboard's Local Port field and the
 * daemon's ConfigService), so a lower port stored by an older build still loads, and stored values,
 * read guards and output schemas keep CONFIG_PORT_MIN. The HTTPS port keeps CONFIG_PORT_MIN too: its
 * listener binds all interfaces, where macOS lets a normal user listen on 443.
 */
export const SOCKET_PORT_MIN = 1024;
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
export const TUNNEL_PROVIDER_VALUES = Object.freeze(["zrok", "lan", "none"] as const);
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

/** Retired FaceTime switches; Gator has no FaceTime helper or routes. */
export const RETIRED_FACETIME_CONFIG_KEYS = Object.freeze([
    "enableFtPrivateApi",
    "enable_ft_private_api",
    "facetimeCalling",
    "facetime_calling"
] as const);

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

/** Each reviewed setting has one camelCase name, a current value guard, and a writable flag. */
const readWrite = (guard: ConfigValueGuard) => Object.freeze({ guard, writable: true as const });
const readOnly = (guard: ConfigValueGuard) => Object.freeze({ guard, writable: false as const });
export const CONFIG_READ_FIELDS = Object.freeze({
    configSchemaVersion: readWrite(value => value === 1),
    setupState: readWrite(oneOfConfigStrings(SETUP_STATE_VALUES)),
    passwordConfigured: readOnly(isConfigBoolean),
    socketPort: readWrite(isConfigPort),
    serverAddress: readWrite(isConfigString),
    autoCaffeinate: readWrite(isConfigBoolean),
    autoStart: readWrite(isConfigBoolean),
    autoStartMethod: readWrite(isAutoStartMethod),
    enablePrivateApi: readWrite(isConfigBoolean),
    encryptComs: readWrite(isConfigBoolean),
    tunnelProvider: readWrite(isTunnelProvider),
    cloudflareDdnsEnabled: readWrite(isConfigBoolean),
    cloudflareDdnsRecord: readWrite(isConfigString),
    cloudflareDdnsZone: readWrite(isConfigString),
    cloudflareDdnsProxied: readWrite(isConfigBoolean),
    cloudflareDdnsIntervalSeconds: readWrite(isCloudflareDdnsIntervalSeconds),
    tlsEnabled: readWrite(isConfigBoolean),
    tlsPort: readWrite(isConfigPort),
    tlsMode: readWrite(isTlsMode),
    tlsCertPath: readWrite(isConfigString),
    tlsKeyPath: readWrite(isConfigString),
    tlsDomain: readWrite(isConfigString),
    acmeEmail: readWrite(isConfigString),
    acmeStaging: readWrite(isConfigBoolean),
    rcsEnabled: readWrite(isConfigBoolean),
    rcsPingMinutes: readWrite(isRcsPingMinutes),
    rcsReconcileEnabled: readWrite(isConfigBoolean),
    imessageRestoredFeaturesEnabled: readWrite(isConfigBoolean),
    rcsDiscoveryMinutes: readWrite(isPositiveConfigInteger),
    openFindmyOnStartup: readWrite(isConfigBoolean),
    messageBackupEnabled: readWrite(isConfigBoolean),
    messageBackupDestinationType: readWrite(isMessageBackupDestinationType),
    messageBackupFolderPath: readWrite(isConfigString),
    messageBackupSmbUrl: readWrite(isConfigString),
    messageBackupSmbUsername: readWrite(isConfigString),
    messageBackupInterval: readWrite(isMessageBackupInterval),
    messageBackupRetainSnapshots: readWrite(isPositiveConfigInteger),
    persistLogs: readWrite(isConfigBoolean),
    errorLogIngestionEnabled: readWrite(isConfigBoolean),
    exposeAppleScreening: readWrite(isConfigBoolean),
    proxyService: readWrite(isConfigString),
    startMinimized: readWrite(isConfigBoolean),
    startViaTerminal: readWrite(isConfigBoolean),
    useCustomCertificate: readWrite(isConfigBoolean),
    hideDockIcon: readWrite(isConfigBoolean),
    tutorialIsDone: readWrite(isConfigBoolean),
    notifications: readWrite(isPublicNotificationConfig)
});
export type CanonicalConfigField = keyof typeof CONFIG_READ_FIELDS;
/** The three write-only secrets: a config write may set them, and no config read ever returns them. */
export const CONFIG_SECRET_KEYS = Object.freeze([
    "password",
    "cloudflareDdnsApiToken",
    "messageBackupSmbPassword"
] as const);
