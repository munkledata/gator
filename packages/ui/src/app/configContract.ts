/**
 * The dashboard stores config under its legacy snake_case keys, while the first-class config
 * route returns canonical camelCase fields and may include old persisted snake_case aliases.
 * Keep that normalization surface explicit and finite here so malformed or unknown daemon
 * fields cannot silently become arbitrary Redux state.
 */

import {
    CONFIG_CANONICAL_KEY_MAP as CANONICAL_CONFIG_KEY_MAP,
    CONFIG_DASHBOARD_VALUE_GUARDS,
    CONFIG_SECRET_KEY_MAP,
    type SanitizedConfigResult
} from '@bluebubbles/admin-contract';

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

const isString: ValueGuard = value => typeof value === 'string';

/**
 * Positive reviewed allowlist. Write-only secrets are intentionally present so controls may stage
 * them, but the config reader below rejects them if a daemon ever tries to return one.
 */
export const CONFIG_VALUE_GUARDS: Readonly<Record<ConfigKey, ValueGuard>> = {
    ...CONFIG_DASHBOARD_VALUE_GUARDS,
    password: isString,
    cloudflare_ddns_api_token: isString,
    message_backup_smb_password: isString
};

const CONFIG_KEYS = new Set<string>(Object.keys(CONFIG_VALUE_GUARDS));
const WRITE_ONLY_CONFIG_KEYS = new Set<ConfigKey>([
    'password',
    'cloudflare_ddns_api_token',
    'message_backup_smb_password'
]);

/** Canonical spellings are forbidden too, even though the route contract excludes them. */
const CANONICAL_WRITE_ONLY_CONFIG_KEY_MAP = CONFIG_SECRET_KEY_MAP;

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
