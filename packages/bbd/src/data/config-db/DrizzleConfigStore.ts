import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { configTable, devicesTable } from "./tables";
import { type Config, migrateConfigPayloadWithUnknownFields, parseConfig } from "../../config/configSchema";
import {
    SHARED_PASSWORD_VERIFIER_CONFIG_KEY,
    deviceDeliveryTargetsMatch,
    type ConfigPersistencePatch,
    type ConfigStore,
    type PersistedDeviceRecord,
    type RetiredZrokTokenStorageStripResult
} from "./ConfigStore";
import {
    RETIRED_ZROK_TOKEN_CLEANUP_COMPLETE_VALUE,
    RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY,
    stripRetiredZrokTokenStorage as stripRetiredZrokTokenStorageRows
} from "./applicationDatabaseMigrations";
import type { Device } from "../../notifications/types";
import type { ApplicationDatabaseConnection } from "./ApplicationDatabase";
import { isPublicHttpsUrl } from "../../networking/webhook";
import { isValidWebPushAuth, isValidWebPushP256dh } from "../../notifications/webpush/encrypt";
import {
    BOUNDED_WEBHOOK_SECRET_PROJECTION_SQL,
    WEBHOOK_SECRET_ENVELOPE_MAX_STORAGE_BYTES,
    WEBHOOK_SECRET_MAX_STORAGE_BYTES
} from "../../webhooks/webhookSecretPersistence";
import { WebhookSecretSchema } from "@bluebubbles/admin-contract";
import { isEnvelope, maximumSecretEnvelopeStorageBytes } from "./secretEnvelope";
import { FCM_PUSH_ENCRYPTION_KEY_STORAGE_PLAINTEXT_BYTES } from "../../notifications/fcm/fcmPayloadCrypto";
import { isCanonicalFcmPushUuidV4 } from "@bluebubbles/protocol";

const CONFIG_KEY = "config";
/** Presence is the durable one-way boundary: legacy Keychain compatibility must never rerun. */
const KEYCHAIN_NAMESPACE_EVALUATED_KEY = "__gator_keychain_namespace_evaluated_v1__";
const KEYCHAIN_NAMESPACE_EVALUATED_VALUE = "1";
/** Storage-private recovery row for top-level fields unknown to the active config contract. */
export const CONFIG_UNKNOWN_QUARANTINE_KEY = "config_unknown_quarantine_v1";
const CONFIG_UNKNOWN_QUARANTINE_FORMAT_VERSION = 1 as const;
/** Row holding the AES-GCM-encrypted secrets map, deliberately separate from the config blob. */
const SECRETS_KEY = "secrets";
const MAX_FCM_TOKEN_LENGTH = 4_096;
const MAX_WEB_PUSH_ENDPOINT_LENGTH = 4_096;
const MAX_WEB_PUSH_KEY_LENGTH = 1_024;
const MAX_DEVICE_ID_LENGTH = 256;
const MAX_DEVICE_REGISTRATION_JSON_BYTES = 32 * 1_024;
const MAX_DEVICE_PUSH_KEY_ENVELOPE_BYTES = maximumSecretEnvelopeStorageBytes(
    FCM_PUSH_ENCRYPTION_KEY_STORAGE_PLAINTEXT_BYTES
);
const PERSISTED_CONFIG_JSON_MAX_BYTES = 1 * 1024 * 1024;
const SHARED_PASSWORD_VERIFIER_MAX_BYTES = 512;

interface ExternalSecretEnvelopeRow {
    secret: unknown;
    secretEnvelope: unknown;
}

interface ExternalDevicePushKeyEnvelopeRow {
    pushEncryptionKeyEnvelope: unknown;
}

// SQLite CASE evaluation is lazy. Unsupported providers do not inspect registration at all, and a
// supported non-TEXT cell never reaches the byte-length expression. Only admitted text crosses the
// SQLite-to-JavaScript boundary; the existing parser remains the final shape/provider authority.
const DEVICE_READ_PROJECTION = {
    id: devicesTable.id,
    name: devicesTable.name,
    provider: devicesTable.provider,
    registration: sql<string>`
        CASE
            WHEN ${devicesTable.provider} = 'fcm' OR ${devicesTable.provider} = 'webpush' THEN
                CASE
                    WHEN typeof(${devicesTable.registration}) = 'text' THEN
                        CASE
                            WHEN length(CAST(${devicesTable.registration} AS BLOB))
                                <= ${MAX_DEVICE_REGISTRATION_JSON_BYTES}
                                THEN ${devicesTable.registration}
                            ELSE ''
                        END
                    ELSE ''
                END
            ELSE ''
        END
    `.as("registration_admitted"),
    createdAt: devicesTable.createdAt,
    lastActiveAt: devicesTable.lastActiveAt,
    pushEncryptionKeyEnvelope: sql<unknown>`
        CASE
            WHEN ${devicesTable.pushEncryptionKeyEnvelope} IS NULL THEN NULL
            WHEN typeof(${devicesTable.pushEncryptionKeyEnvelope}) = 'text'
                AND length(CAST(${devicesTable.pushEncryptionKeyEnvelope} AS BLOB))
                    <= ${MAX_DEVICE_PUSH_KEY_ENVELOPE_BYTES}
                THEN ${devicesTable.pushEncryptionKeyEnvelope}
            ELSE 0
        END
    `.as("push_encryption_key_envelope_admitted")
};

const CONFIG_VALUE_READ_PROJECTION = {
    value: sql<unknown>`
        CASE
            WHEN typeof(${configTable.value}) = 'text' THEN
                CASE
                    WHEN length(CAST(${configTable.value} AS BLOB))
                        <= ${PERSISTED_CONFIG_JSON_MAX_BYTES}
                        THEN ${configTable.value}
                    ELSE NULL
                END
            ELSE NULL
        END
    `.as("value_admitted")
};

function exceedsPersistedConfigJsonLimit(value: string): boolean {
    return Buffer.byteLength(value, "utf8") > PERSISTED_CONFIG_JSON_MAX_BYTES;
}

/** Fixed, path/value-free failure for malformed JSON in the public config row. */
class ConfigPayloadMetadataError extends Error {
    readonly code = "EINVAL";

    constructor() {
        super("Saved configuration metadata is invalid.");
        this.name = "ConfigPayloadMetadataError";
    }
}

/** Fixed, value-free failure for a malformed private password-verifier row. */
class SharedPasswordVerifierMetadataError extends Error {
    readonly code = "EINVAL";

    constructor() {
        super("Saved shared-password verifier metadata is invalid.");
        this.name = "SharedPasswordVerifierMetadataError";
    }
}

/** Fixed, path/value-free failure for malformed persisted-unknown recovery metadata. */
class ConfigUnknownQuarantineMetadataError extends Error {
    readonly code = "EINVAL";

    constructor() {
        super("Saved configuration recovery metadata is invalid.");
        this.name = "ConfigUnknownQuarantineMetadataError";
    }
}

interface ConfigUnknownQuarantine {
    readonly formatVersion: typeof CONFIG_UNKNOWN_QUARANTINE_FORMAT_VERSION;
    readonly fields: Readonly<Record<string, unknown>>;
}

function isArrayIndexKey(key: string): boolean {
    const index = Number(key);
    return Number.isInteger(index) && index >= 0 && index < 0xffff_ffff && String(index) === key;
}

/** Ensure JSON serialization cannot drop or rewrite any recovery value. */
function isLosslessJsonValue(value: unknown, ancestors: Set<object> = new Set()): boolean {
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
    if (typeof value !== "object" || ancestors.has(value)) return false;

    ancestors.add(value);
    try {
        const prototype = Reflect.getPrototypeOf(value);
        if (Array.isArray(value)) {
            if (prototype !== Array.prototype) return false;
            let elementCount = 0;
            for (const key of Reflect.ownKeys(value)) {
                if (key === "length") continue;
                if (typeof key !== "string" || !isArrayIndexKey(key)) return false;
                const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
                if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return false;
                if (!isLosslessJsonValue(descriptor.value, ancestors)) return false;
                elementCount += 1;
            }
            return elementCount === value.length;
        }
        if (prototype !== Object.prototype && prototype !== null) return false;
        for (const key of Reflect.ownKeys(value)) {
            if (typeof key !== "string") return false;
            const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
            if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return false;
            if (!isLosslessJsonValue(descriptor.value, ancestors)) return false;
        }
        return true;
    } catch {
        return false;
    } finally {
        ancestors.delete(value);
    }
}

function serializeConfigUnknownQuarantine(fields: Readonly<Record<string, unknown>>): string {
    if (!isLosslessJsonValue(fields)) throw new ConfigUnknownQuarantineMetadataError();
    try {
        const serialized = JSON.stringify({
            formatVersion: CONFIG_UNKNOWN_QUARANTINE_FORMAT_VERSION,
            fields
        } satisfies ConfigUnknownQuarantine);
        if (serialized === undefined) throw new ConfigUnknownQuarantineMetadataError();
        if (exceedsPersistedConfigJsonLimit(serialized)) throw new ConfigUnknownQuarantineMetadataError();
        return serialized;
    } catch (error) {
        if (error instanceof ConfigUnknownQuarantineMetadataError) throw error;
        throw new ConfigUnknownQuarantineMetadataError();
    }
}

function parseConfigUnknownQuarantine(value: unknown): ConfigUnknownQuarantine {
    if (typeof value !== "string" || exceedsPersistedConfigJsonLimit(value)) {
        throw new ConfigUnknownQuarantineMetadataError();
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
        if (!isPlainObject(parsed)) {
            throw new ConfigUnknownQuarantineMetadataError();
        }
        const record = parsed;
        const keys = Reflect.ownKeys(record);
        if (
            keys.length !== 2 ||
            !Object.prototype.hasOwnProperty.call(record, "formatVersion") ||
            !Object.prototype.hasOwnProperty.call(record, "fields") ||
            record.formatVersion !== CONFIG_UNKNOWN_QUARANTINE_FORMAT_VERSION ||
            !isPlainObject(record.fields)
        ) {
            throw new ConfigUnknownQuarantineMetadataError();
        }
        if (!isLosslessJsonValue(record.fields)) throw new ConfigUnknownQuarantineMetadataError();
        return {
            formatVersion: CONFIG_UNKNOWN_QUARANTINE_FORMAT_VERSION,
            // Object.fromEntries defines hostile-looking strings such as `__proto__` as inert own
            // data properties instead of allowing them to affect the destination prototype.
            fields: Object.fromEntries(Object.entries(record.fields))
        };
    } catch (error) {
        if (error instanceof ConfigUnknownQuarantineMetadataError) throw error;
        throw new ConfigUnknownQuarantineMetadataError();
    }
}

function mergeConfigUnknownFields(
    existing: Readonly<Record<string, unknown>>,
    current: Readonly<Record<string, unknown>>
): Record<string, unknown> {
    const merged = new Map<string, unknown>(Object.entries(existing));
    // A field found in the current config row is newer than the recovery copy left by an earlier
    // run or downgrade. It wins this storage-only collision but still receives no runtime authority.
    for (const [key, value] of Object.entries(current)) merged.set(key, value);
    return Object.fromEntries(merged);
}

/** Fixed, path-free failure for a present encrypted-secret row that is not the promised string map. */
class EncryptedSecretsMetadataError extends Error {
    readonly code = "EINVAL";

    constructor() {
        super("Encrypted credential metadata is invalid.");
        this.name = "EncryptedSecretsMetadataError";
    }
}

/**
 * The production config store, backed by better-sqlite3 via Drizzle.
 *
 * Running it needs the native better-sqlite3 addon. The whole config blob lives in one row;
 * devices are individual rows with a provider discriminator.
 */
export class DrizzleConfigStore implements ConfigStore {
    readonly #db: BetterSQLite3Database;
    readonly #database: ApplicationDatabaseConnection;
    readonly #reportQuarantinedUnknownFields: (fieldCount: number) => void;
    readonly #persistedConfigAtOpen: boolean;
    #config: Config;

    constructor(
        database: ApplicationDatabaseConnection,
        reportQuarantinedUnknownFields: (fieldCount: number) => void = () => {}
    ) {
        this.#database = database;
        this.#db = database.drizzle;
        this.#reportQuarantinedUnknownFields = reportQuarantinedUnknownFields;
        // Capture provenance before #load writes defaults for a genuinely fresh database. Without
        // this bit, a locked-Keychain first boot could look like an eligible legacy upgrade later.
        this.#persistedConfigAtOpen =
            database.sqlite.prepare("SELECT 1 FROM config WHERE key = ?").get(CONFIG_KEY) !== undefined;
        // Inspect raw rows before schema migration can canonicalize the public config. This also
        // catches a restored or downgraded database whose v14 ledger and old completion marker
        // survived while a retired token representation reappeared later.
        stripRetiredZrokTokenStorageRows(database.sqlite, { deferUnreadableSecrets: true });
        this.#config = this.#load();
    }

    getKeychainNamespaceMigrationState(): {
        persistedConfigAtOpen: boolean;
        evaluated: boolean;
    } {
        const marker = this.#database.sqlite
            .prepare("SELECT 1 FROM config WHERE key = ?")
            .get(KEYCHAIN_NAMESPACE_EVALUATED_KEY);
        return {
            persistedConfigAtOpen: this.#persistedConfigAtOpen,
            // Presence is intentionally fail-closed. A damaged value must not reopen compatibility
            // reads against a service that may be owned by a coexisting BlueBubbles installation.
            evaluated: marker !== undefined
        };
    }

    isRetiredZrokTokenCleanupComplete(): boolean {
        const row = this.#database.sqlite
            .prepare("SELECT value FROM config WHERE key = ?")
            .get(RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY) as { value: unknown } | undefined;
        // Missing, malformed, and explicitly pending state all fail closed and rerun cleanup.
        return row?.value === RETIRED_ZROK_TOKEN_CLEANUP_COMPLETE_VALUE;
    }

    async stripRetiredZrokTokenStorage(): Promise<RetiredZrokTokenStorageStripResult> {
        const result = stripRetiredZrokTokenStorageRows(this.#database.sqlite, {
            deferUnreadableSecrets: true
        });
        if (result.removedConfigFields > 0) {
            const cleaned = { ...this.#config } as Record<string, unknown>;
            delete cleaned.zrokToken;
            delete cleaned.zrok_token;
            this.#config = parseConfig(cleaned);
        }
        return result;
    }

    async markRetiredZrokTokenCleanupComplete(): Promise<void> {
        // Recheck the rows at the last persistence boundary. If a representation appeared since
        // startup, strip it and leave the state pending so physical purge must run first.
        const markComplete = this.#database.sqlite.transaction(() => {
            const storage = stripRetiredZrokTokenStorageRows(this.#database.sqlite);
            if (!storage.plaintextPurgePending) {
                this.#database.sqlite
                    .prepare(
                        "INSERT INTO config (key, value) VALUES (?, ?) " +
                            "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                    )
                    .run(RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY, RETIRED_ZROK_TOKEN_CLEANUP_COMPLETE_VALUE);
            }
            return storage;
        });
        const storage = markComplete.immediate();
        if (storage.removedConfigFields > 0) {
            const cleaned = { ...this.#config } as Record<string, unknown>;
            delete cleaned.zrokToken;
            delete cleaned.zrok_token;
            this.#config = parseConfig(cleaned);
        }
        if (storage.plaintextPurgePending) {
            throw new Error("retired Zrok token cleanup cannot complete while plaintext purge is pending");
        }
    }

    getExternalSecretEnvelopes(): unknown[] {
        const webhookRows = this.#database.sqlite
            .prepare(
                "SELECT " +
                    BOUNDED_WEBHOOK_SECRET_PROJECTION_SQL +
                    " " +
                    "FROM webhooks " +
                    "WHERE secret_envelope IS NOT NULL ORDER BY rowid"
            )
            .all(
                WEBHOOK_SECRET_MAX_STORAGE_BYTES,
                WEBHOOK_SECRET_ENVELOPE_MAX_STORAGE_BYTES
            ) as ExternalSecretEnvelopeRow[];
        const webhookEnvelopes = webhookRows
            // A schema-admitted legacy plaintext is independently recoverable and will
            // authoritatively replace a stale envelope during webhook-store migration. Every
            // envelope without that exact safe replacement must authenticate before config
            // plaintext can be migrated under the candidate shared key.
            .filter(row => !WebhookSecretSchema.safeParse(row.secret).success)
            .map(row => row.secretEnvelope);
        const deviceRows = this.#database.sqlite
            .prepare(
                "SELECT CASE " +
                    "WHEN typeof(push_encryption_key_envelope) = 'text' " +
                    "AND length(CAST(push_encryption_key_envelope AS BLOB)) <= ? " +
                    "THEN push_encryption_key_envelope ELSE 0 END AS pushEncryptionKeyEnvelope " +
                    "FROM devices WHERE push_encryption_key_envelope IS NOT NULL ORDER BY rowid"
            )
            .all(MAX_DEVICE_PUSH_KEY_ENVELOPE_BYTES) as ExternalDevicePushKeyEnvelopeRow[];
        return [...webhookEnvelopes, ...deviceRows.map(row => row.pushEncryptionKeyEnvelope)];
    }

    hasExternalSecretEnvelopeStorage(): boolean {
        return (
            this.#database.sqlite.prepare("SELECT 1 FROM webhooks WHERE secret_envelope IS NOT NULL LIMIT 1").get() !==
                undefined ||
            this.#database.sqlite
                .prepare("SELECT 1 FROM devices WHERE push_encryption_key_envelope IS NOT NULL LIMIT 1")
                .get() !== undefined
        );
    }

    #load(): Config {
        const row = this.#db
            .select(CONFIG_VALUE_READ_PROJECTION)
            .from(configTable)
            .where(eq(configTable.key, CONFIG_KEY))
            .get();
        const quarantineRow = this.#db
            .select(CONFIG_VALUE_READ_PROJECTION)
            .from(configTable)
            .where(eq(configTable.key, CONFIG_UNKNOWN_QUARANTINE_KEY))
            .get();
        let decoded: unknown = {};
        let storedConfigValue: string | undefined;
        if (row) {
            const value: unknown = row.value;
            if (typeof value !== "string" || exceedsPersistedConfigJsonLimit(value)) {
                throw new ConfigPayloadMetadataError();
            }
            storedConfigValue = value;
            try {
                decoded = JSON.parse(value);
            } catch {
                // JSON.parse diagnostics may include private config excerpts. Keep the boot failure
                // fixed and, critically, do not replace the recoverable raw row.
                throw new ConfigPayloadMetadataError();
            }
        }

        // Row provenance must reach the migration before schema defaults can erase the distinction
        // between a fresh install and an established legacy config with no tutorial flag.
        const migrated = migrateConfigPayloadWithUnknownFields(decoded, row ? "persisted" : "fresh");
        if (!isLosslessJsonValue(migrated.quarantinedUnknownFields)) {
            throw new ConfigUnknownQuarantineMetadataError();
        }
        let storedQuarantineValue: string | undefined;
        let existingQuarantine: ConfigUnknownQuarantine | undefined;
        if (quarantineRow) {
            const value: unknown = quarantineRow.value;
            if (typeof value !== "string" || exceedsPersistedConfigJsonLimit(value)) {
                throw new ConfigUnknownQuarantineMetadataError();
            }
            storedQuarantineValue = value;
            existingQuarantine = parseConfigUnknownQuarantine(value);
        }
        const canonicalValue = JSON.stringify(migrated.config);
        if (typeof canonicalValue !== "string" || exceedsPersistedConfigJsonLimit(canonicalValue)) {
            throw new ConfigPayloadMetadataError();
        }
        const newUnknownFieldCount = Object.keys(migrated.quarantinedUnknownFields).length;
        const mergedQuarantineFields = mergeConfigUnknownFields(
            existingQuarantine?.fields ?? {},
            migrated.quarantinedUnknownFields
        );
        const quarantineValue =
            newUnknownFieldCount > 0 ? serializeConfigUnknownQuarantine(mergedQuarantineFields) : storedQuarantineValue;
        const configNeedsWrite = !row || canonicalValue !== storedConfigValue;
        const quarantineNeedsWrite =
            newUnknownFieldCount > 0 && (!quarantineRow || quarantineValue !== storedQuarantineValue);

        if (configNeedsWrite || quarantineNeedsWrite) {
            // Both rows have been fully parsed and migrated before this first write. Moving unknown
            // fields and publishing the strict config in one transaction prevents partial cleanup.
            const commit = this.#database.sqlite.transaction(() => {
                if (configNeedsWrite) {
                    this.#db
                        .insert(configTable)
                        .values({ key: CONFIG_KEY, value: canonicalValue })
                        .onConflictDoUpdate({ target: configTable.key, set: { value: canonicalValue } })
                        .run();
                }
                if (!this.#persistedConfigAtOpen) {
                    // A genuinely fresh DB becomes permanently ineligible for shared-service
                    // per-secret imports in the SAME transaction that first publishes defaults.
                    // This survives a later vault read/Keychain failure and reset/relaunch.
                    this.#db
                        .insert(configTable)
                        .values({ key: KEYCHAIN_NAMESPACE_EVALUATED_KEY, value: KEYCHAIN_NAMESPACE_EVALUATED_VALUE })
                        .onConflictDoNothing()
                        .run();
                }
                if (quarantineNeedsWrite && quarantineValue !== undefined) {
                    this.#db
                        .insert(configTable)
                        .values({ key: CONFIG_UNKNOWN_QUARANTINE_KEY, value: quarantineValue })
                        .onConflictDoUpdate({ target: configTable.key, set: { value: quarantineValue } })
                        .run();
                }
            });
            commit();
        }
        if (newUnknownFieldCount > 0) {
            // Reporting is best-effort and strictly post-commit: a throwing log sink must not make a
            // successful, durable migration look like a boot failure. The callback receives only a
            // count, so unknown names and values cannot cross this storage boundary.
            try {
                this.#reportQuarantinedUnknownFields(newUnknownFieldCount);
            } catch {
                // Deliberately contained after the durable commit.
            }
        }
        return migrated.config;
    }

    getConfig(): Config {
        return this.#config;
    }

    async setConfig(patch: ConfigPersistencePatch): Promise<Config> {
        const merged = parseConfig({ ...this.#config, ...patch });
        const value = JSON.stringify(merged);
        if (typeof value !== "string" || exceedsPersistedConfigJsonLimit(value)) {
            throw new ConfigPayloadMetadataError();
        }
        this.#db
            .insert(configTable)
            .values({ key: CONFIG_KEY, value })
            .onConflictDoUpdate({ target: configTable.key, set: { value } })
            .run();
        this.#config = merged;
        return merged;
    }

    /**
     * Encrypted secrets live in their own row of the same `config(key, value)` table — see the
     * interface doc for why they are kept out of the config object. Read straight from the DB
     * rather than cached: this is touched only on boot and on a secret write.
     */
    getSecretsBlob(): Record<string, string> {
        const row = this.#db
            .select(CONFIG_VALUE_READ_PROJECTION)
            .from(configTable)
            .where(eq(configTable.key, SECRETS_KEY))
            .get();
        if (!row) return {};
        const value: unknown = row.value;
        if (typeof value !== "string" || exceedsPersistedConfigJsonLimit(value)) {
            throw new EncryptedSecretsMetadataError();
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(value);
        } catch {
            // JSON.parse errors can include input excerpts on some runtimes. Replace them with one
            // fixed error so ciphertext, internal keys, and private paths never escape this seam.
            throw new EncryptedSecretsMetadataError();
        }
        if (!isPlainObject(parsed)) {
            throw new EncryptedSecretsMetadataError();
        }
        const entries: Array<[string, string]> = [];
        for (const [key, value] of Object.entries(parsed)) {
            if (typeof value !== "string") {
                // Reject the WHOLE row. Filtering one bad entry would make the next credential
                // write permanently replace potentially recoverable ciphertext with an incomplete map.
                throw new EncryptedSecretsMetadataError();
            }
            entries.push([key, value]);
        }
        return Object.fromEntries(entries);
    }

    getSharedPasswordVerifier(): string | null {
        const row = this.#db
            .select(CONFIG_VALUE_READ_PROJECTION)
            .from(configTable)
            .where(eq(configTable.key, SHARED_PASSWORD_VERIFIER_CONFIG_KEY))
            .get();
        if (!row) return null;
        const value: unknown = row.value;
        if (
            typeof value !== "string" ||
            value.length === 0 ||
            Buffer.byteLength(value, "utf8") > SHARED_PASSWORD_VERIFIER_MAX_BYTES
        ) {
            throw new SharedPasswordVerifierMetadataError();
        }
        return value;
    }

    async setConfigAndSecrets(patch: ConfigPersistencePatch, blob: Record<string, string>): Promise<Config> {
        return this.#commitConfigAndSecrets(patch, blob, false, undefined);
    }

    async setConfigAndSecretsAndMarkKeychainNamespaceEvaluated(
        patch: ConfigPersistencePatch,
        blob: Record<string, string>
    ): Promise<Config> {
        return this.#commitConfigAndSecrets(patch, blob, true, undefined);
    }

    async setConfigAndSecretsAndSharedPasswordVerifier(
        patch: ConfigPersistencePatch,
        blob: Record<string, string>,
        verifier: string | null,
        markKeychainNamespaceEvaluated = false
    ): Promise<Config> {
        return this.#commitConfigAndSecrets(patch, blob, markKeychainNamespaceEvaluated, verifier);
    }

    #commitConfigAndSecrets(
        patch: ConfigPersistencePatch,
        blob: Record<string, string>,
        markKeychainNamespaceEvaluated: boolean,
        sharedPasswordVerifier: string | null | undefined
    ): Config {
        const merged = parseConfig({ ...this.#config, ...patch });
        const configValue = JSON.stringify(merged);
        const secretsValue = JSON.stringify(blob);
        if (typeof configValue !== "string" || exceedsPersistedConfigJsonLimit(configValue)) {
            throw new ConfigPayloadMetadataError();
        }
        if (typeof secretsValue !== "string" || exceedsPersistedConfigJsonLimit(secretsValue)) {
            throw new EncryptedSecretsMetadataError();
        }
        if (
            sharedPasswordVerifier !== undefined &&
            sharedPasswordVerifier !== null &&
            (sharedPasswordVerifier.length === 0 ||
                Buffer.byteLength(sharedPasswordVerifier, "utf8") > SHARED_PASSWORD_VERIFIER_MAX_BYTES)
        ) {
            throw new SharedPasswordVerifierMetadataError();
        }
        const commit = this.#database.sqlite.transaction(() => {
            this.#db
                .insert(configTable)
                .values({ key: SECRETS_KEY, value: secretsValue })
                .onConflictDoUpdate({ target: configTable.key, set: { value: secretsValue } })
                .run();
            this.#db
                .insert(configTable)
                .values({ key: CONFIG_KEY, value: configValue })
                .onConflictDoUpdate({ target: configTable.key, set: { value: configValue } })
                .run();
            if (sharedPasswordVerifier !== undefined) {
                if (sharedPasswordVerifier === null) {
                    this.#db.delete(configTable).where(eq(configTable.key, SHARED_PASSWORD_VERIFIER_CONFIG_KEY)).run();
                } else {
                    this.#db
                        .insert(configTable)
                        .values({ key: SHARED_PASSWORD_VERIFIER_CONFIG_KEY, value: sharedPasswordVerifier })
                        .onConflictDoUpdate({
                            target: configTable.key,
                            set: { value: sharedPasswordVerifier }
                        })
                        .run();
                }
            }
            if (markKeychainNamespaceEvaluated) {
                this.#db
                    .insert(configTable)
                    .values({ key: KEYCHAIN_NAMESPACE_EVALUATED_KEY, value: KEYCHAIN_NAMESPACE_EVALUATED_VALUE })
                    .onConflictDoNothing()
                    .run();
            }
        });
        commit();
        // Publish the in-memory view only after SQLite committed both rows.
        this.#config = merged;
        return merged;
    }

    /**
     * Checkpoint the WAL and VACUUM so any plaintext bytes overwritten by a redacting write
     * (audit F18 migration) are physically purged from the DB file/freelist rather than
     * lingering until a future incidental vacuum. Re-applies the 0600 mode afterwards.
     */
    async compact(): Promise<void> {
        // Checkpoint, VACUUM, then checkpoint AGAIN. The second one is not redundant — without it
        // this method makes things strictly WORSE.
        //
        // In WAL mode a VACUUM rebuilds the database into the WAL, not the main file. So the
        // sequence used to be: checkpoint pushes the old, secret-bearing pages INTO the main file;
        // VACUUM writes the clean rebuild into a fresh WAL; and the main file is left holding the
        // plaintext until some unrelated later checkpoint happens to truncate it. Measured on a
        // scratch DB: after the redacting write the secret was absent from the main file (4 KB),
        // after checkpoint+VACUUM it was PRESENT (208 KB), and only after a second checkpoint was
        // it gone (12 KB). Prod matched that exactly — config.db was 970 KB holding 15 live pages
        // and a plaintext FCM key.
        this.#database.compact();
    }

    async listDevices(): Promise<Device[]> {
        return (await this.listPersistedDevices()).map(record => record.device);
    }

    async listPersistedDevices(): Promise<PersistedDeviceRecord[]> {
        // Skip unsupported or malformed rows independently so one corrupt registration cannot
        // suppress every valid delivery target. Purge still removes the hidden rows directly.
        return this.#db
            .select(DEVICE_READ_PROJECTION)
            .from(devicesTable)
            .all()
            .flatMap(row => {
                const device = rowToDevice(row);
                return device === null ? [] : [{ device, pushEncryptionKeyEnvelope: row.pushEncryptionKeyEnvelope }];
            });
    }

    async upsertDevice(device: Device): Promise<void> {
        if (device.provider === "fcm" && device.pushEncryptionKey !== undefined) {
            throw new Error("FCM push-encryption keys require vaulted device persistence");
        }
        await this.upsertDeviceWithPushEncryptionKeyEnvelope(device);
    }

    async upsertDeviceWithPushEncryptionKeyEnvelope(device: Device, envelope?: string): Promise<void> {
        if (device.provider === "fcm" && device.pushEncryptionKey !== undefined) {
            throw new Error("plaintext FCM push-encryption keys cannot cross the SQLite boundary");
        }
        if (device.provider !== "fcm" && envelope !== undefined) {
            throw new Error("only an FCM device can own a push-encryption key envelope");
        }
        if (
            envelope !== undefined &&
            (!isEnvelope(envelope) || Buffer.byteLength(envelope, "utf8") > MAX_DEVICE_PUSH_KEY_ENVELOPE_BYTES)
        ) {
            throw new Error("FCM push-encryption key envelope is invalid");
        }
        const mutableRow = {
            id: device.id,
            name: device.name,
            provider: device.provider,
            registration: registrationJson(device),
            createdAt: device.createdAt,
            lastActiveAt: device.lastActiveAt ?? null
        };
        const insertRow = {
            ...mutableRow,
            pushEncryptionKeyEnvelope: envelope ?? null
        };
        const updateRow =
            device.provider === "fcm" && envelope === undefined
                ? mutableRow
                : { ...mutableRow, pushEncryptionKeyEnvelope: envelope ?? null };
        this.#db
            .insert(devicesTable)
            .values(insertRow)
            // A legacy client refresh omits the key extension. Preserve an already-enrolled
            // envelope instead of silently downgrading that device to metadata-only delivery.
            .onConflictDoUpdate({ target: devicesTable.id, set: updateRow })
            .run();
    }

    async removeDevice(id: string): Promise<void> {
        this.#db.delete(devicesTable).where(eq(devicesTable.id, id)).run();
    }

    async removeDeviceIfDeliveryTargetMatches(expected: Device): Promise<boolean> {
        // Hold the write reservation across the bounded read and delete. There is no asynchronous
        // gap in which a registration refresh (including another connection) can replace the row.
        const remove = this.#database.sqlite.transaction(() => {
            const row = this.#db
                .select(DEVICE_READ_PROJECTION)
                .from(devicesTable)
                .where(eq(devicesTable.id, expected.id))
                .get();
            const current = row === undefined ? undefined : (rowToDevice(row) ?? undefined);
            if (!deviceDeliveryTargetsMatch(current, expected)) return false;
            return this.#db.delete(devicesTable).where(eq(devicesTable.id, expected.id)).run().changes === 1;
        });
        return remove.immediate();
    }

    async purgeDevices(): Promise<number> {
        // Delete rows directly instead of going through listDevices(): that reader intentionally
        // skips legacy/unknown providers which must still be removed by an explicit purge-all.
        return this.#db.delete(devicesTable).run().changes;
    }
}

function registrationJson(device: Device): string {
    switch (device.provider) {
        case "fcm":
            return JSON.stringify({
                token: device.token,
                ...(device.pushEncryptionKeyVersion === undefined
                    ? {}
                    : { pushEncryptionKeyVersion: device.pushEncryptionKeyVersion }),
                ...(device.pushEncryptionRotationId === undefined
                    ? {}
                    : { pushEncryptionRotationId: device.pushEncryptionRotationId }),
                ...(device.pushEncryptionPreviousKeyExpiresAt === undefined
                    ? {}
                    : { pushEncryptionPreviousKeyExpiresAt: device.pushEncryptionPreviousKeyExpiresAt })
            });
        case "webpush":
            return JSON.stringify({ subscription: device.subscription });
    }
}

interface DeviceReadRow {
    id: string;
    name: string;
    provider: string;
    registration: string;
    createdAt: number;
    lastActiveAt: number | null;
}

function rowToDevice(row: DeviceReadRow): Device | null {
    // Decide by the discriminator before inspecting registration JSON. Legacy providers may carry
    // obsolete, malformed, or very large payloads that have no authority in this runtime.
    if (row.provider !== "fcm" && row.provider !== "webpush") return null;
    if (
        typeof row.id !== "string" ||
        row.id.length === 0 ||
        row.id.length > MAX_DEVICE_ID_LENGTH ||
        typeof row.name !== "string" ||
        !Number.isSafeInteger(row.createdAt) ||
        row.createdAt < 0 ||
        (row.lastActiveAt != null && (!Number.isSafeInteger(row.lastActiveAt) || row.lastActiveAt < 0))
    ) {
        return null;
    }
    const base = { id: row.id, name: row.name, createdAt: row.createdAt, lastActiveAt: row.lastActiveAt ?? undefined };
    switch (row.provider) {
        case "fcm": {
            const registration = parseRegistrationObject(row.registration);
            if (registration === null) return null;
            const token = ownDataValue(registration, "token");
            if (typeof token !== "string" || token.length === 0 || token.length > MAX_FCM_TOKEN_LENGTH) {
                return null;
            }
            const keyVersion = ownDataValue(registration, "pushEncryptionKeyVersion");
            const rotationId = ownDataValue(registration, "pushEncryptionRotationId");
            const previousKeyExpiresAt = ownDataValue(registration, "pushEncryptionPreviousKeyExpiresAt");
            if (
                (keyVersion !== undefined &&
                    (!Number.isSafeInteger(keyVersion) || typeof keyVersion !== "number" || keyVersion < 1)) ||
                (rotationId !== undefined && !isCanonicalFcmPushUuidV4(rotationId)) ||
                (previousKeyExpiresAt !== undefined &&
                    (typeof previousKeyExpiresAt !== "number" ||
                        !Number.isSafeInteger(previousKeyExpiresAt) ||
                        previousKeyExpiresAt < 0)) ||
                (rotationId === undefined) !== (previousKeyExpiresAt === undefined) ||
                (rotationId !== undefined && (typeof keyVersion !== "number" || keyVersion < 2))
            ) {
                return null;
            }
            return {
                ...base,
                provider: "fcm",
                token,
                ...(keyVersion === undefined ? {} : { pushEncryptionKeyVersion: keyVersion }),
                ...(rotationId === undefined ? {} : { pushEncryptionRotationId: rotationId }),
                ...(previousKeyExpiresAt === undefined
                    ? {}
                    : { pushEncryptionPreviousKeyExpiresAt: previousKeyExpiresAt })
            };
        }
        case "webpush": {
            const registration = parseRegistrationObject(row.registration);
            const subscription = registration && ownDataValue(registration, "subscription");
            if (!isPlainObject(subscription)) return null;

            const endpoint = ownDataValue(subscription, "endpoint");
            const keys = ownDataValue(subscription, "keys");
            if (
                typeof endpoint !== "string" ||
                endpoint.length > MAX_WEB_PUSH_ENDPOINT_LENGTH ||
                !isPublicHttpsUrl(endpoint) ||
                !isPlainObject(keys)
            ) {
                return null;
            }

            const p256dh = ownDataValue(keys, "p256dh");
            const auth = ownDataValue(keys, "auth");
            if (
                typeof p256dh !== "string" ||
                p256dh.length > MAX_WEB_PUSH_KEY_LENGTH ||
                !isValidWebPushP256dh(p256dh) ||
                typeof auth !== "string" ||
                auth.length > MAX_WEB_PUSH_KEY_LENGTH ||
                !isValidWebPushAuth(auth)
            ) {
                return null;
            }

            return { ...base, provider: "webpush", subscription: { endpoint, keys: { p256dh, auth } } };
        }
    }
}

function parseRegistrationObject(value: unknown): Record<string, unknown> | null {
    if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_DEVICE_REGISTRATION_JSON_BYTES) {
        return null;
    }
    try {
        const parsed: unknown = JSON.parse(value);
        return isPlainObject(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function ownDataValue(record: Record<string, unknown>, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
