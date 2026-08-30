/**
 * Finite top-level configuration update surface shared by the Zod contract and the dependency-free
 * browser guard. Values remain the daemon's responsibility; this boundary only decides which
 * reviewed fields may enter the generic config mutation path.
 */
export const ACCEPTED_CONFIG_PATCH_KEYS = [
    "configSchemaVersion",
    "setupState",
    "socketPort",
    "serverAddress",
    "autoCaffeinate",
    "autoStart",
    "autoStartMethod",
    "enablePrivateApi",
    "enableFtPrivateApi",
    "encryptComs",
    "tunnelProvider",
    "cloudflareDdnsEnabled",
    "cloudflareDdnsRecord",
    "cloudflareDdnsZone",
    "cloudflareDdnsProxied",
    "cloudflareDdnsIntervalSeconds",
    "tlsEnabled",
    "tlsPort",
    "tlsMode",
    "tlsCertPath",
    "tlsKeyPath",
    "tlsDomain",
    "acmeEmail",
    "acmeStaging",
    "rcsEnabled",
    "rcsPingMinutes",
    "rcsReconcileEnabled",
    "rcsDiscoveryMinutes",
    "openFindmyOnStartup",
    "messageBackupEnabled",
    "messageBackupDestinationType",
    "messageBackupFolderPath",
    "messageBackupSmbUrl",
    "messageBackupSmbUsername",
    "messageBackupInterval",
    "messageBackupRetainSnapshots",
    "persistLogs",
    "errorLogIngestionEnabled",
    "proxyService",
    "autoLockMac",
    "startMinimized",
    "startViaTerminal",
    "useCustomCertificate",
    "facetimeCalling",
    "hideDockIcon",
    "tutorialIsDone",
    "socket_port",
    "server_address",
    "auto_caffeinate",
    "auto_start",
    "auto_start_method",
    "enable_private_api",
    "enable_ft_private_api",
    "encrypt_coms",
    "tunnel_provider",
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
    "proxy_service",
    "auto_lock_mac",
    "start_minimized",
    "start_via_terminal",
    "use_custom_certificate",
    "facetime_calling",
    "hide_dock_icon",
    "tutorial_is_done",
    "notifications",
    "config_schema_version",
    "setup_state",
    "password",
    "cloudflareDdnsApiToken",
    "cloudflare_ddns_api_token",
    "messageBackupSmbPassword",
    "message_backup_smb_password",
    "enableZrok",
    "enable_zrok",
    "zrokToken",
    "zrok_token"
] as const;

export type AcceptedConfigPatchKey = (typeof ACCEPTED_CONFIG_PATCH_KEYS)[number];

/**
 * Explicit canonical/legacy families for every accepted top-level config key.
 *
 * Keep the two spelling-independent leaves in this table with a null alias so consumers can prove
 * that the family inventory covers the complete accepted surface without inventing a casing rule.
 */
export const CONFIG_PATCH_KEY_FAMILIES = [
    { canonical: "configSchemaVersion", alias: "config_schema_version" },
    { canonical: "setupState", alias: "setup_state" },
    { canonical: "socketPort", alias: "socket_port" },
    { canonical: "serverAddress", alias: "server_address" },
    { canonical: "autoCaffeinate", alias: "auto_caffeinate" },
    { canonical: "autoStart", alias: "auto_start" },
    { canonical: "autoStartMethod", alias: "auto_start_method" },
    { canonical: "enablePrivateApi", alias: "enable_private_api" },
    { canonical: "enableFtPrivateApi", alias: "enable_ft_private_api" },
    { canonical: "encryptComs", alias: "encrypt_coms" },
    { canonical: "tunnelProvider", alias: "tunnel_provider" },
    { canonical: "cloudflareDdnsEnabled", alias: "cloudflare_ddns_enabled" },
    { canonical: "cloudflareDdnsRecord", alias: "cloudflare_ddns_record" },
    { canonical: "cloudflareDdnsZone", alias: "cloudflare_ddns_zone" },
    { canonical: "cloudflareDdnsProxied", alias: "cloudflare_ddns_proxied" },
    { canonical: "cloudflareDdnsIntervalSeconds", alias: "cloudflare_ddns_interval_seconds" },
    { canonical: "tlsEnabled", alias: "tls_enabled" },
    { canonical: "tlsPort", alias: "tls_port" },
    { canonical: "tlsMode", alias: "tls_mode" },
    { canonical: "tlsCertPath", alias: "tls_cert_path" },
    { canonical: "tlsKeyPath", alias: "tls_key_path" },
    { canonical: "tlsDomain", alias: "tls_domain" },
    { canonical: "acmeEmail", alias: "acme_email" },
    { canonical: "acmeStaging", alias: "acme_staging" },
    { canonical: "rcsEnabled", alias: "rcs_enabled" },
    { canonical: "rcsPingMinutes", alias: "rcs_ping_minutes" },
    { canonical: "rcsReconcileEnabled", alias: "rcs_reconcile_enabled" },
    { canonical: "rcsDiscoveryMinutes", alias: "rcs_discovery_minutes" },
    { canonical: "openFindmyOnStartup", alias: "open_findmy_on_startup" },
    { canonical: "messageBackupEnabled", alias: "message_backup_enabled" },
    { canonical: "messageBackupDestinationType", alias: "message_backup_destination_type" },
    { canonical: "messageBackupFolderPath", alias: "message_backup_folder_path" },
    { canonical: "messageBackupSmbUrl", alias: "message_backup_smb_url" },
    { canonical: "messageBackupSmbUsername", alias: "message_backup_smb_username" },
    { canonical: "messageBackupInterval", alias: "message_backup_interval" },
    { canonical: "messageBackupRetainSnapshots", alias: "message_backup_retain_snapshots" },
    { canonical: "persistLogs", alias: "persist_logs" },
    { canonical: "errorLogIngestionEnabled", alias: "error_log_ingestion_enabled" },
    { canonical: "proxyService", alias: "proxy_service" },
    { canonical: "autoLockMac", alias: "auto_lock_mac" },
    { canonical: "startMinimized", alias: "start_minimized" },
    { canonical: "startViaTerminal", alias: "start_via_terminal" },
    { canonical: "useCustomCertificate", alias: "use_custom_certificate" },
    { canonical: "facetimeCalling", alias: "facetime_calling" },
    { canonical: "hideDockIcon", alias: "hide_dock_icon" },
    { canonical: "tutorialIsDone", alias: "tutorial_is_done" },
    { canonical: "cloudflareDdnsApiToken", alias: "cloudflare_ddns_api_token" },
    { canonical: "messageBackupSmbPassword", alias: "message_backup_smb_password" },
    { canonical: "enableZrok", alias: "enable_zrok" },
    { canonical: "zrokToken", alias: "zrok_token" },
    { canonical: "notifications", alias: null },
    { canonical: "password", alias: null }
] as const satisfies readonly Readonly<{
    canonical: AcceptedConfigPatchKey;
    alias: AcceptedConfigPatchKey | null;
}>[];

const ACCEPTED_CONFIG_PATCH_KEY_SET: ReadonlySet<string> = new Set(ACCEPTED_CONFIG_PATCH_KEYS);

export function isAcceptedConfigPatchKey(key: PropertyKey): key is AcceptedConfigPatchKey {
    return typeof key === "string" && ACCEPTED_CONFIG_PATCH_KEY_SET.has(key);
}

/** Reject every unknown own key, including symbols, non-enumerable leaves, and `undefined` values. */
export function hasOnlyAcceptedConfigPatchKeys(
    value: unknown
): value is Partial<Record<AcceptedConfigPatchKey, unknown>> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    try {
        return Reflect.ownKeys(value).every(isAcceptedConfigPatchKey);
    } catch {
        return false;
    }
}
