/**
 * The dashboard stores config under its legacy snake_case keys, while the first-class config
 * route returns canonical camelCase fields and may include old persisted snake_case aliases.
 * Keep that normalization surface explicit and finite here so malformed or unknown daemon
 * fields cannot silently become arbitrary Redux state.
 */

import type { SanitizedConfigResult } from '@bluebubbles/admin-contract';

/** Exact first-class response names mapped into the dashboard's existing state shape. */
const CANONICAL_CONFIG_KEY_MAP = {
    configSchemaVersion: 'config_schema_version',
    setupState: 'setup_state',
    passwordConfigured: 'password_configured',
    socketPort: 'socket_port',
    serverAddress: 'server_address',
    autoCaffeinate: 'auto_caffeinate',
    autoStart: 'auto_start',
    autoStartMethod: 'auto_start_method',
    enablePrivateApi: 'enable_private_api',
    enableFtPrivateApi: 'enable_ft_private_api',
    encryptComs: 'encrypt_coms',
    tunnelProvider: 'tunnel_provider',
    cloudflareDdnsEnabled: 'cloudflare_ddns_enabled',
    cloudflareDdnsRecord: 'cloudflare_ddns_record',
    cloudflareDdnsZone: 'cloudflare_ddns_zone',
    cloudflareDdnsProxied: 'cloudflare_ddns_proxied',
    cloudflareDdnsIntervalSeconds: 'cloudflare_ddns_interval_seconds',
    tlsEnabled: 'tls_enabled',
    tlsPort: 'tls_port',
    tlsMode: 'tls_mode',
    tlsCertPath: 'tls_cert_path',
    tlsKeyPath: 'tls_key_path',
    tlsDomain: 'tls_domain',
    acmeEmail: 'acme_email',
    acmeStaging: 'acme_staging',
    rcsEnabled: 'rcs_enabled',
    rcsPingMinutes: 'rcs_ping_minutes',
    rcsReconcileEnabled: 'rcs_reconcile_enabled',
    rcsDiscoveryMinutes: 'rcs_discovery_minutes',
    openFindmyOnStartup: 'open_findmy_on_startup',
    messageBackupEnabled: 'message_backup_enabled',
    messageBackupDestinationType: 'message_backup_destination_type',
    messageBackupFolderPath: 'message_backup_folder_path',
    messageBackupSmbUrl: 'message_backup_smb_url',
    messageBackupSmbUsername: 'message_backup_smb_username',
    messageBackupInterval: 'message_backup_interval',
    messageBackupRetainSnapshots: 'message_backup_retain_snapshots',
    persistLogs: 'persist_logs',
    errorLogIngestionEnabled: 'error_log_ingestion_enabled',
    tutorialIsDone: 'tutorial_is_done',
    proxyService: 'proxy_service',
    autoLockMac: 'auto_lock_mac',
    startMinimized: 'start_minimized',
    startViaTerminal: 'start_via_terminal',
    useCustomCertificate: 'use_custom_certificate',
    facetimeCalling: 'facetime_calling',
    hideDockIcon: 'hide_dock_icon'
} as const satisfies Readonly<Partial<Record<keyof SanitizedConfigResult, string>>>;

type CanonicalConfigResponseKey = keyof typeof CANONICAL_CONFIG_KEY_MAP;
type ReadableConfigValueMap = {
    [K in CanonicalConfigResponseKey as (typeof CANONICAL_CONFIG_KEY_MAP)[K]]-?: NonNullable<SanitizedConfigResult[K]>;
};

interface WriteOnlyConfigValueMap {
    password: string;
    cloudflare_ddns_api_token: string;
    message_backup_smb_password: string;
}

type DirectConfigValueMap = Pick<SanitizedConfigResult, 'notifications'>;

/**
 * Every persisted value the current dashboard is allowed to read or write. Readable values derive
 * from the shared credential-free response; the three extra strings are intentionally write-only.
 */
export type ConfigValueMap = ReadableConfigValueMap & DirectConfigValueMap & WriteOnlyConfigValueMap;

export type AutoStartMethod = ConfigValueMap['auto_start_method'];
export type TunnelProvider = ConfigValueMap['tunnel_provider'];
export type TlsMode = ConfigValueMap['tls_mode'];
export type BackupDestinationType = ConfigValueMap['message_backup_destination_type'];
export type BackupInterval = ConfigValueMap['message_backup_interval'];
export type ConfigSchemaVersion = ConfigValueMap['config_schema_version'];
export type SetupState = ConfigValueMap['setup_state'];
export type PublicNotificationConfig = ConfigValueMap['notifications'];

export type ConfigKey = keyof ConfigValueMap;
export type ConfigValue = ConfigValueMap[ConfigKey];
export type ConfigState = Partial<ConfigValueMap>;
export type ConfigItem = {
    [K in ConfigKey]: {
        name: K;
        value: ConfigValueMap[K];
        saveToDb?: boolean;
    };
}[ConfigKey];

type ValueGuard = (value: unknown) => boolean;

const isBoolean: ValueGuard = value => typeof value === 'boolean';
const isString: ValueGuard = value => typeof value === 'string';
const isPositiveInteger: ValueGuard = value => typeof value === 'number' && Number.isInteger(value) && value > 0;
const integerInRange =
    (minimum: number, maximum: number): ValueGuard =>
    value =>
        typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;
const isRcsPingMinutes = integerInRange(1, 239);
const oneOf =
    <T extends string>(values: readonly T[]): ValueGuard =>
    (value: unknown): boolean =>
        typeof value === 'string' && values.includes(value as T);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean =>
    Object.keys(value).every(key => allowed.includes(key));

const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === 'string';

const isPublicNotificationConfig: ValueGuard = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const notifications = value as Record<string, unknown>;
    if (
        !hasOnlyKeys(notifications, ['defaultProvider', 'fcm', 'webpush']) ||
        !oneOf(['fcm', 'webpush'] as const)(notifications.defaultProvider) ||
        !notifications.fcm ||
        typeof notifications.fcm !== 'object' ||
        Array.isArray(notifications.fcm) ||
        !notifications.webpush ||
        typeof notifications.webpush !== 'object' ||
        Array.isArray(notifications.webpush)
    )
        return false;

    const fcm = notifications.fcm as Record<string, unknown>;
    const webpush = notifications.webpush as Record<string, unknown>;
    return (
        hasOnlyKeys(fcm, ['enabled', 'oauthClientId']) &&
        typeof fcm.enabled === 'boolean' &&
        isOptionalString(fcm.oauthClientId) &&
        hasOnlyKeys(webpush, ['enabled', 'vapidPublicKey', 'vapidSubject']) &&
        typeof webpush.enabled === 'boolean' &&
        isOptionalString(webpush.vapidPublicKey) &&
        isOptionalString(webpush.vapidSubject)
    );
};

/**
 * Positive reviewed allowlist. Write-only secrets are intentionally present so controls may stage
 * them, but the config reader below rejects them if a daemon ever tries to return one.
 */
export const CONFIG_VALUE_GUARDS: Readonly<Record<ConfigKey, ValueGuard>> = {
    config_schema_version: value => value === 1,
    setup_state: oneOf(['required', 'complete'] as const),
    password_configured: isBoolean,
    socket_port: integerInRange(1, 65_535),
    server_address: isString,
    password: isString,
    auto_caffeinate: isBoolean,
    auto_start: isBoolean,
    auto_start_method: oneOf(['unset', 'login-item'] as const),
    enable_private_api: isBoolean,
    enable_ft_private_api: isBoolean,
    encrypt_coms: isBoolean,
    tunnel_provider: oneOf(['zrok', 'lan', 'none'] as const),
    cloudflare_ddns_enabled: isBoolean,
    cloudflare_ddns_api_token: isString,
    cloudflare_ddns_record: isString,
    cloudflare_ddns_zone: isString,
    cloudflare_ddns_proxied: isBoolean,
    cloudflare_ddns_interval_seconds: integerInRange(60, 2_147_483),
    tls_enabled: isBoolean,
    tls_port: integerInRange(1, 65_535),
    tls_mode: oneOf(['self-signed', 'letsencrypt', 'custom'] as const),
    tls_cert_path: isString,
    tls_key_path: isString,
    tls_domain: isString,
    acme_email: isString,
    acme_staging: isBoolean,
    rcs_enabled: isBoolean,
    rcs_ping_minutes: isRcsPingMinutes,
    rcs_reconcile_enabled: isBoolean,
    rcs_discovery_minutes: isPositiveInteger,
    open_findmy_on_startup: isBoolean,
    message_backup_enabled: isBoolean,
    message_backup_destination_type: oneOf(['folder', 'smb'] as const),
    message_backup_folder_path: isString,
    message_backup_smb_url: isString,
    message_backup_smb_username: isString,
    message_backup_smb_password: isString,
    message_backup_interval: oneOf(['hourly', 'daily', 'weekly'] as const),
    message_backup_retain_snapshots: isPositiveInteger,
    persist_logs: isBoolean,
    error_log_ingestion_enabled: isBoolean,
    tutorial_is_done: isBoolean,
    proxy_service: isString,
    auto_lock_mac: isBoolean,
    start_minimized: isBoolean,
    start_via_terminal: isBoolean,
    use_custom_certificate: isBoolean,
    facetime_calling: isBoolean,
    hide_dock_icon: isBoolean,
    notifications: isPublicNotificationConfig
};

const CONFIG_KEYS = new Set<string>(Object.keys(CONFIG_VALUE_GUARDS));
const WRITE_ONLY_CONFIG_KEYS = new Set<ConfigKey>([
    'password',
    'cloudflare_ddns_api_token',
    'message_backup_smb_password'
]);

// One-release read-only adapter for responses from daemons that still project runtime identity
// through configuration. Valid historical values are deliberately discarded rather than entering
// Redux or quarantine diagnostics; malformed known fields still invalidate the whole response.
const RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS = new Set([
    'computerId',
    'computer_id',
    'detectedImessage',
    'detected_imessage'
]);

const INVALID_RETIRED_RUNTIME_IDENTITY_RESPONSE =
    'The server returned an invalid retired runtime identity configuration value';

// One-release read-only adapter for old daemons that still return retired reserved-share settings.
// Valid historical values are discarded; malformed values fail the whole response without reflecting
// their key or contents into logs or UI diagnostics.
const RETIRED_ZROK_CONFIG_GUARDS: Readonly<Record<string, ValueGuard>> = {
    zrokReserveTunnel: isBoolean,
    zrok_reserve_tunnel: isBoolean,
    zrokReservedName: isString,
    zrok_reserved_name: isString
};

const INVALID_RETIRED_ZROK_RESPONSE = 'The server returned an invalid retired Zrok configuration value';

/** Canonical spellings are forbidden too, even though the route contract excludes them. */
const CANONICAL_WRITE_ONLY_CONFIG_KEY_MAP = {
    cloudflareDdnsApiToken: 'cloudflare_ddns_api_token',
    messageBackupSmbPassword: 'message_backup_smb_password'
} as const satisfies Readonly<Record<string, ConfigKey>>;

const ownMappedConfigKey = (mapping: Readonly<Record<string, ConfigKey>>, key: string): ConfigKey | undefined =>
    Object.prototype.hasOwnProperty.call(mapping, key) ? mapping[key] : undefined;

// A real get-config result always contains this fully-defaulted canonical core. Requiring a small
// independent subset prevents `{}` or a partial/malformed response from being mistaken for a new
// installation and opening onboarding for an established user.
const REQUIRED_SNAPSHOT_KEYS: readonly ConfigKey[] = [
    'config_schema_version',
    'setup_state',
    'socket_port',
    'server_address',
    'auto_caffeinate',
    'enable_private_api',
    'tunnel_provider',
    'tls_enabled',
    'rcs_enabled',
    'message_backup_enabled',
    'notifications'
];

export const isConfigKey = (value: string): value is ConfigKey => CONFIG_KEYS.has(value);

/** Secrets may be staged for a write, but must never be accepted from or retained after a read. */
export const isWriteOnlyConfigKey = (key: ConfigKey): boolean => WRITE_ONLY_CONFIG_KEYS.has(key);

export const isConfigValue = <K extends ConfigKey>(key: K, value: unknown): value is ConfigValueMap[K] =>
    isConfigKey(String(key)) && CONFIG_VALUE_GUARDS[key](value);

/** Validate an action boundary while retaining the key/value relationship in its result type. */
export const parseConfigItem = (input: unknown): ConfigItem | null => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const item = input as Record<string, unknown>;
    if (typeof item.name !== 'string' || !isConfigKey(item.name)) return null;
    if (item.saveToDb !== undefined && typeof item.saveToDb !== 'boolean') return null;
    if (!isConfigValue(item.name, item.value)) return null;
    return input as ConfigItem;
};

/** Build a checked item when a caller has a generic or runtime-selected key. */
export const configItem = <K extends ConfigKey>(name: K, value: ConfigValueMap[K], saveToDb?: boolean): ConfigItem =>
    ({ name, value, ...(saveToDb === undefined ? {} : { saveToDb }) }) as ConfigItem;

export interface ParsedConfig {
    values: ConfigState;
    quarantinedKeys: string[];
}

export const summarizeQuarantinedConfigKeys = (keys: readonly string[], context = 'saved configuration'): string =>
    `Ignored ${keys.length} unsupported ${context} field${keys.length === 1 ? '' : 's'}`;

/**
 * Fold only reviewed historical wire values into the dashboard's current state vocabulary.
 * Removed enum values are accepted only under their legacy snake_case spellings; a daemon that
 * returns them under a first-class canonical key still violates the current shared contract.
 */
const normalizeConfigReadValue = (sourceKey: string, normalizedKey: ConfigKey, value: unknown): unknown => {
    if (sourceKey === 'auto_start_method') {
        if (value === 'launch-agent') return 'login-item';
        if (value === 'none') return 'unset';
    }
    if (sourceKey === 'tunnel_provider' && value === 'cloudflare') return 'none';
    if (normalizedKey === 'proxy_service' && value === null) return '';
    return value;
};

function parseConfigRecord(input: unknown, requireSnapshot: boolean): ParsedConfig {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('The server returned an invalid configuration object');
    }

    const source = input as Record<string, unknown>;
    const canonicalValues: ConfigState = {};
    const legacyValues: ConfigState = {};
    const quarantinedKeys: string[] = [];
    for (const [key, value] of Object.entries(source)) {
        const retiredZrokGuard = Object.prototype.hasOwnProperty.call(RETIRED_ZROK_CONFIG_GUARDS, key)
            ? RETIRED_ZROK_CONFIG_GUARDS[key]
            : undefined;
        if (retiredZrokGuard) {
            if (!retiredZrokGuard(value)) {
                throw new Error(INVALID_RETIRED_ZROK_RESPONSE);
            }
            continue;
        }
        if (RETIRED_RUNTIME_IDENTITY_CONFIG_KEYS.has(key)) {
            if (typeof value !== 'string') {
                throw new Error(INVALID_RETIRED_RUNTIME_IDENTITY_RESPONSE);
            }
            continue;
        }
        const directKey = isConfigKey(key) ? key : undefined;
        const canonicalKey = ownMappedConfigKey(CANONICAL_CONFIG_KEY_MAP, key);
        const forbiddenCanonicalKey = ownMappedConfigKey(CANONICAL_WRITE_ONLY_CONFIG_KEY_MAP, key);
        const normalizedKey = directKey ?? canonicalKey;
        if (forbiddenCanonicalKey) {
            throw new Error(`The server returned forbidden configuration field ${forbiddenCanonicalKey}`);
        }
        if (!normalizedKey) {
            quarantinedKeys.push(key);
            continue;
        }
        if (isWriteOnlyConfigKey(normalizedKey)) {
            throw new Error(`The server returned forbidden configuration field ${normalizedKey}`);
        }
        const normalizedValue = normalizeConfigReadValue(key, normalizedKey, value);
        if (!CONFIG_VALUE_GUARDS[normalizedKey](normalizedValue)) {
            throw new Error(`The server returned an invalid value for ${normalizedKey}`);
        }
        Object.assign(directKey ? legacyValues : canonicalValues, { [normalizedKey]: normalizedValue });
    }

    // sanitizeConfig intentionally returns old persisted aliases after canonical fields. Preserve
    // that rule independent of JSON property order, except for proxyService: its canonical value
    // is authoritative whenever present (including a null normalized to the dashboard's empty
    // string), and proxy_service is only a compatibility fallback when canonical is absent.
    const values: ConfigState = { ...canonicalValues, ...legacyValues };
    if (Object.prototype.hasOwnProperty.call(canonicalValues, 'proxy_service')) {
        values.proxy_service = canonicalValues.proxy_service;
    }

    if (requireSnapshot) {
        const missing = REQUIRED_SNAPSHOT_KEYS.filter(key => !Object.prototype.hasOwnProperty.call(values, key));
        if (missing.length > 0) {
            throw new Error(`The server configuration is missing ${missing.join(', ')}`);
        }
    }

    quarantinedKeys.sort();
    return { values, quarantinedKeys };
}

export const parseLegacyConfigSnapshot = (input: unknown): ParsedConfig => parseConfigRecord(input, true);

/** Validate a server-authoritative update/confirmation without requiring a complete snapshot. */
export const parseLegacyConfigUpdate = (input: unknown): ParsedConfig => parseConfigRecord(input, false);

export const configItems = (values: ConfigState, saveToDb = false): ConfigItem[] =>
    Object.entries(values).flatMap(([name, value]) => {
        if (!isConfigKey(name) || !isConfigValue(name, value)) return [];
        return [configItem(name, value, saveToDb)];
    });
