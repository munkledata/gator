/**
 * The dashboard stores config under the canonical camelCase names that the first-class config
 * routes return. Keep that read surface explicit and finite here so malformed or unknown daemon
 * fields cannot silently become arbitrary Redux state.
 */

import {
    CONFIG_CANONICAL_KEY_MAP,
    CONFIG_READ_FIELDS,
    CONFIG_SECRET_KEY_MAP,
    type SanitizedConfigResult
} from '@bluebubbles/admin-contract';

type ReadableConfigKey = keyof typeof CONFIG_READ_FIELDS;
type ReadableConfigValueMap = {
    [K in ReadableConfigKey]-?: NonNullable<SanitizedConfigResult[K]>;
};

interface WriteOnlyConfigValueMap {
    password: string;
    cloudflareDdnsApiToken: string;
    messageBackupSmbPassword: string;
}

/**
 * Every persisted value the current dashboard is allowed to read or write. Readable values derive
 * from the shared credential-free response; the three extra strings are intentionally write-only.
 */
export type ConfigValueMap = ReadableConfigValueMap & WriteOnlyConfigValueMap;

export type AutoStartMethod = ConfigValueMap['autoStartMethod'];
export type TunnelProvider = ConfigValueMap['tunnelProvider'];
export type TlsMode = ConfigValueMap['tlsMode'];
export type BackupDestinationType = ConfigValueMap['messageBackupDestinationType'];
export type BackupInterval = ConfigValueMap['messageBackupInterval'];
export type ConfigSchemaVersion = ConfigValueMap['configSchemaVersion'];
export type SetupState = ConfigValueMap['setupState'];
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

const READABLE_CONFIG_VALUE_GUARDS = Object.fromEntries(
    Object.entries(CONFIG_READ_FIELDS).map(([key, field]) => [key, field.guard])
) as Readonly<Record<ReadableConfigKey, ValueGuard>>;

/**
 * Positive reviewed allowlist. Write-only secrets are intentionally present so controls may stage
 * them, but the config reader below rejects them if a daemon ever tries to return one.
 */
export const CONFIG_VALUE_GUARDS: Readonly<Record<ConfigKey, ValueGuard>> = {
    ...READABLE_CONFIG_VALUE_GUARDS,
    password: isString,
    cloudflareDdnsApiToken: isString,
    messageBackupSmbPassword: isString
};

const CONFIG_KEYS = new Set<string>(Object.keys(CONFIG_VALUE_GUARDS));
const WRITE_ONLY_CONFIG_KEYS = new Set<ConfigKey>([
    'password',
    'cloudflareDdnsApiToken',
    'messageBackupSmbPassword'
]);

// ROUND7-STEP-C: the contract still lists a snake_case spelling for two of the secrets. A daemon
// must never return a secret under either spelling, so both are refused on read. Step C turns
// CONFIG_SECRET_KEY_MAP into a list of the canonical names; then delete this map.
const SNAKE_CASE_WRITE_ONLY_CONFIG_KEYS = new Map<string, ConfigKey>([
    [CONFIG_SECRET_KEY_MAP.cloudflareDdnsApiToken, 'cloudflareDdnsApiToken'],
    [CONFIG_SECRET_KEY_MAP.messageBackupSmbPassword, 'messageBackupSmbPassword']
]);

// ROUND7-STEP-C: until step C the daemon still returns snake_case aliases next to the canonical
// fields: the computed tutorial_is_done on every read, and any alias an old stored row keeps.
// The dashboard reads only the canonical field, so these spellings are dropped without a
// diagnostic, valid or not. Step C removes them from the contract; then delete this set.
// (notifications is spelled the same both ways, so it stays a canonical field.)
const SNAKE_CASE_CONFIG_ALIASES = new Set<string>(
    Object.values(CONFIG_CANONICAL_KEY_MAP).filter(alias => !CONFIG_KEYS.has(alias))
);

// A real get-config result always contains this fully-defaulted canonical core. Requiring a small
// independent subset prevents `{}` or a partial/malformed response from being mistaken for a new
// installation and opening onboarding for an established user.
const REQUIRED_SNAPSHOT_KEYS: readonly ConfigKey[] = [
    'configSchemaVersion',
    'setupState',
    'socketPort',
    'serverAddress',
    'autoCaffeinate',
    'enablePrivateApi',
    'tunnelProvider',
    'tlsEnabled',
    'rcsEnabled',
    'messageBackupEnabled',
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

/** The daemon may return a stored null proxy selection; the dashboard shows it as no selection. */
const normalizeConfigReadValue = (key: ConfigKey, value: unknown): unknown =>
    key === 'proxyService' && value === null ? '' : value;

function parseConfigRecord(input: unknown, requireSnapshot: boolean): ParsedConfig {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('The server returned an invalid configuration object');
    }

    const values: ConfigState = {};
    const quarantinedKeys: string[] = [];
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
        const forbiddenKey = isConfigKey(key) && isWriteOnlyConfigKey(key)
            ? key
            : SNAKE_CASE_WRITE_ONLY_CONFIG_KEYS.get(key);
        if (forbiddenKey) {
            throw new Error(`The server returned forbidden configuration field ${forbiddenKey}`);
        }
        // ROUND7-STEP-C: see SNAKE_CASE_CONFIG_ALIASES.
        if (SNAKE_CASE_CONFIG_ALIASES.has(key)) continue;
        if (!isConfigKey(key)) {
            quarantinedKeys.push(key);
            continue;
        }
        const normalizedValue = normalizeConfigReadValue(key, value);
        if (!CONFIG_VALUE_GUARDS[key](normalizedValue)) {
            throw new Error(`The server returned an invalid value for ${key}`);
        }
        Object.assign(values, { [key]: normalizedValue });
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
