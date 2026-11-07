/**
 * Test data for the persisted-load alias collapse (round 7 step B): every setting that has a snake_case
 * spelling ("alias"), and the camelCase-only row that production stores today. Everything here is built
 * from key names and value types only; no value comes from a real installation.
 */

/** What a persisted load does with an alias when the row has no own camelCase key. */
export type ConfigAliasRule = "copy" | "drop";

export interface ConfigAliasFixture {
    readonly alias: string;
    readonly canonical: string;
    /** "copy" moves a valid alias value into the missing camelCase key; "drop" only deletes the alias. */
    readonly rule: ConfigAliasRule;
    /** A valid alias value. It differs from the camelCase default wherever the schema allows a second value. */
    readonly aliasValue: unknown;
    /** A valid camelCase value for rows that hold both spellings. */
    readonly canonicalValue: unknown;
}

const drop = (alias: string, canonical: string, aliasValue: unknown, canonicalValue: unknown): ConfigAliasFixture =>
    Object.freeze({ alias, canonical, rule: "drop" as const, aliasValue, canonicalValue });

/** All 50 aliases, grouped like SNAKE_CASE_ALIAS_CONFIG_KEYS in configSchema.ts. */
export const CONFIG_ALIAS_FIXTURES: readonly ConfigAliasFixture[] = Object.freeze([
    // Setup and version metadata. Version 1 is the only valid version, so both values are 1.
    drop("config_schema_version", "configSchemaVersion", 1, 1),
    drop("setup_state", "setupState", "required", "complete"),
    drop("tutorial_is_done", "tutorialIsDone", false, true),
    // The two aliases the runtime obeyed when their camelCase key was missing.
    Object.freeze({
        alias: "proxy_service",
        canonical: "proxyService",
        rule: "copy" as const,
        aliasValue: "lan-url",
        canonicalValue: "Synthetic Proxy Label"
    }),
    Object.freeze({
        alias: "enable_zrok",
        canonical: "enableZrok",
        rule: "copy" as const,
        aliasValue: true,
        canonicalValue: false
    }),
    // Write-only secrets.
    drop("cloudflare_ddns_api_token", "cloudflareDdnsApiToken", "SYNTHETIC_ALIAS_API_TOKEN", "SYNTHETIC_API_TOKEN"),
    drop("message_backup_smb_password", "messageBackupSmbPassword", "SYNTHETIC_ALIAS_SMB_SECRET", "SYNTHETIC_SMB_SECRET"),
    // Display-only spellings.
    drop("socket_port", "socketPort", 4321, 5678),
    drop("server_address", "serverAddress", "https://alias.example.test", "https://canonical.example.test"),
    drop("auto_caffeinate", "autoCaffeinate", true, false),
    drop("auto_start", "autoStart", true, false),
    drop("auto_start_method", "autoStartMethod", "login-item", "unset"),
    drop("enable_private_api", "enablePrivateApi", true, false),
    drop("enable_ft_private_api", "enableFtPrivateApi", true, false),
    drop("encrypt_coms", "encryptComs", true, false),
    drop("tunnel_provider", "tunnelProvider", "zrok", "lan"),
    drop("start_via_terminal", "startViaTerminal", true, false),
    drop("use_custom_certificate", "useCustomCertificate", true, false),
    drop("hide_dock_icon", "hideDockIcon", true, false),
    drop("start_minimized", "startMinimized", true, false),
    drop("facetime_calling", "facetimeCalling", true, false),
    drop("cloudflare_ddns_enabled", "cloudflareDdnsEnabled", true, false),
    drop("cloudflare_ddns_record", "cloudflareDdnsRecord", "alias.example.test", "canonical.example.test"),
    drop("cloudflare_ddns_zone", "cloudflareDdnsZone", "alias-zone.example.test", "canonical-zone.example.test"),
    drop("cloudflare_ddns_proxied", "cloudflareDdnsProxied", true, false),
    drop("cloudflare_ddns_interval_seconds", "cloudflareDdnsIntervalSeconds", 60, 600),
    drop("tls_enabled", "tlsEnabled", true, false),
    drop("tls_port", "tlsPort", 9999, 8443),
    drop("tls_mode", "tlsMode", "custom", "letsencrypt"),
    drop("tls_cert_path", "tlsCertPath", "/alias/cert.pem", "/canonical/cert.pem"),
    drop("tls_key_path", "tlsKeyPath", "/alias/key.pem", "/canonical/key.pem"),
    drop("tls_domain", "tlsDomain", "alias.example.test", "canonical.example.test"),
    drop("acme_email", "acmeEmail", "alias@example.test", "canonical@example.test"),
    drop("acme_staging", "acmeStaging", true, false),
    drop("rcs_enabled", "rcsEnabled", true, false),
    drop("rcs_ping_minutes", "rcsPingMinutes", 239, 37),
    drop("rcs_reconcile_enabled", "rcsReconcileEnabled", false, true),
    drop("imessage_restored_features_enabled", "imessageRestoredFeaturesEnabled", true, false),
    drop("rcs_discovery_minutes", "rcsDiscoveryMinutes", 1, 15),
    drop("open_findmy_on_startup", "openFindmyOnStartup", true, false),
    drop("message_backup_enabled", "messageBackupEnabled", true, false),
    drop("message_backup_destination_type", "messageBackupDestinationType", "smb", "folder"),
    drop("message_backup_folder_path", "messageBackupFolderPath", "/alias/backups", "/canonical/backups"),
    drop("message_backup_smb_url", "messageBackupSmbUrl", "smb://alias-nas/share", "smb://canonical-nas/share"),
    drop("message_backup_smb_username", "messageBackupSmbUsername", "alias-user", "canonical-user"),
    drop("message_backup_interval", "messageBackupInterval", "hourly", "weekly"),
    drop("message_backup_retain_snapshots", "messageBackupRetainSnapshots", 2, 30),
    drop("persist_logs", "persistLogs", true, false),
    drop("error_log_ingestion_enabled", "errorLogIngestionEnabled", true, false),
    drop("expose_apple_screening", "exposeAppleScreening", true, false)
]);

/** The names of the 45 top-level keys in production's stored config row: all camelCase, no alias. */
export const PRODUCTION_CONFIG_ROW_KEYS: readonly string[] = Object.freeze([
    "acmeEmail",
    "acmeStaging",
    "autoCaffeinate",
    "autoStart",
    "autoStartMethod",
    "cloudflareDdnsApiToken",
    "cloudflareDdnsEnabled",
    "cloudflareDdnsIntervalSeconds",
    "cloudflareDdnsProxied",
    "cloudflareDdnsRecord",
    "cloudflareDdnsZone",
    "configSchemaVersion",
    "enableFtPrivateApi",
    "enablePrivateApi",
    "encryptComs",
    "errorLogIngestionEnabled",
    "exposeAppleScreening",
    "imessageRestoredFeaturesEnabled",
    "messageBackupDestinationType",
    "messageBackupEnabled",
    "messageBackupFolderPath",
    "messageBackupInterval",
    "messageBackupRetainSnapshots",
    "messageBackupSmbPassword",
    "messageBackupSmbUrl",
    "messageBackupSmbUsername",
    "notifications",
    "openFindmyOnStartup",
    "password",
    "persistLogs",
    "proxyService",
    "rcsDiscoveryMinutes",
    "rcsEnabled",
    "rcsPingMinutes",
    "rcsReconcileEnabled",
    "serverAddress",
    "setupState",
    "socketPort",
    "tlsCertPath",
    "tlsDomain",
    "tlsEnabled",
    "tlsKeyPath",
    "tlsMode",
    "tlsPort",
    "tunnelProvider"
]);

/**
 * A row with production's 45 key names, synthetic values of the right types, and keys in the order the
 * daemon writes them (the schema's order), so a load that changes nothing returns the same bytes.
 */
export function productionShapedConfigRow(): Record<string, unknown> {
    return {
        configSchemaVersion: 1,
        setupState: "complete",
        socketPort: 2345,
        serverAddress: "https://synthetic.example.test",
        password: "",
        autoCaffeinate: false,
        autoStart: true,
        autoStartMethod: "unset",
        enablePrivateApi: false,
        enableFtPrivateApi: false,
        encryptComs: true,
        tunnelProvider: "lan",
        proxyService: "Synthetic Proxy Label",
        cloudflareDdnsEnabled: false,
        cloudflareDdnsApiToken: "",
        cloudflareDdnsRecord: "record.synthetic.example.test",
        cloudflareDdnsZone: "synthetic.example.test",
        cloudflareDdnsProxied: true,
        cloudflareDdnsIntervalSeconds: 900,
        tlsEnabled: false,
        tlsPort: 2346,
        tlsMode: "custom",
        tlsCertPath: "/synthetic/cert.pem",
        tlsKeyPath: "/synthetic/key.pem",
        tlsDomain: "record.synthetic.example.test",
        acmeEmail: "",
        acmeStaging: true,
        rcsEnabled: false,
        rcsPingMinutes: 45,
        rcsReconcileEnabled: false,
        imessageRestoredFeaturesEnabled: false,
        rcsDiscoveryMinutes: 9,
        openFindmyOnStartup: true,
        messageBackupEnabled: false,
        messageBackupDestinationType: "smb",
        messageBackupFolderPath: "",
        messageBackupSmbUrl: "smb://synthetic-nas/share",
        messageBackupSmbUsername: "synthetic-user",
        messageBackupSmbPassword: "",
        messageBackupInterval: "weekly",
        messageBackupRetainSnapshots: 3,
        persistLogs: true,
        errorLogIngestionEnabled: false,
        exposeAppleScreening: false,
        notifications: { defaultProvider: "fcm", fcm: { enabled: true }, webpush: { enabled: false } }
    };
}
