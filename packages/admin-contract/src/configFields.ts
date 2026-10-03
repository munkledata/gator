/** Browser-safe field names and current value rules shared by config readers and writers.
 * Read/write admission and legacy normalization remain explicit at each boundary. */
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
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535;
const isPositiveConfigInteger: UnknownGuard = value =>
    typeof value === "number" && Number.isInteger(value) && value >= 1;
const isRcsPingMinutes: UnknownGuard = value =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 239;
const isCloudflareDdnsIntervalSeconds: UnknownGuard = value =>
    typeof value === "number" && Number.isInteger(value) && value >= 60 && value <= 2_147_483;
const oneOfConfigStrings =
    (values: ReadonlySet<string>): UnknownGuard =>
    value =>
        typeof value === "string" && values.has(value);
const isAutoStartMethod = oneOfConfigStrings(new Set(["unset", "login-item"]));
const isTunnelProvider = oneOfConfigStrings(new Set(["zrok", "lan", "none"]));
const isTlsMode = oneOfConfigStrings(new Set(["self-signed", "letsencrypt", "custom"]));
const isMessageBackupDestinationType = oneOfConfigStrings(new Set(["folder", "smb"]));
const isMessageBackupInterval = oneOfConfigStrings(new Set(["hourly", "daily", "weekly"]));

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
    setupState: readWrite("setup_state", oneOfConfigStrings(new Set(["required", "complete"]))),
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
    proxyService: readWrite("proxy_service", isConfigString),
    autoLockMac: readWrite("auto_lock_mac", isConfigBoolean),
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
