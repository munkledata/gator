import { type Config, DEFAULT_CONFIG, parseConfig } from "../../config/configSchema";
import type { Device } from "../../notifications/types";
import type { SharedPasswordVerification } from "../../api/sharedPasswordAuthority";
import type { SecretEnvelopeVault } from "./secretEnvelope";

/** Storage-private row; older binaries ignore it and therefore fail closed with a blank password. */
export const SHARED_PASSWORD_VERIFIER_CONFIG_KEY = "shared_password_verifier_v1";

type OptionalConfigKey = {
    [Key in keyof Config]-?: Pick<Config, Key> extends Required<Pick<Config, Key>> ? never : Key;
}[keyof Config];

type RequiredVaultRedactionKey = "password" | "cloudflareDdnsApiToken" | "messageBackupSmbPassword";
type ConfigPersistenceUndefinedKey = OptionalConfigKey | RequiredVaultRedactionKey;

/**
 * A parsed config snapshot prepared for a shallow-merging persistence decorator. Optional fields
 * may carry explicit deletion markers, and the three required top-level secret leaves may be
 * blanked before the schema restores their public empty defaults. Other required settings retain
 * their ordinary Config value types.
 */
export type ConfigPersistenceSnapshot = {
    [Key in keyof Config]: Key extends ConfigPersistenceUndefinedKey ? Config[Key] | undefined : Config[Key];
};

/** Ordinary shallow updates and the full redacted snapshots emitted by VaultedConfigStore. */
export type ConfigPersistencePatch = Partial<ConfigPersistenceSnapshot>;

/**
 * Storage-private device row. The delivery target is parsed into the ordinary device union, while
 * the optional push key remains opaque ciphertext until the vaulted decorator authenticates it.
 */
export interface PersistedDeviceRecord {
    readonly device: Device;
    readonly pushEncryptionKeyEnvelope: unknown | null;
}

/**
 * The config boundary the rest of bbd uses. Production composes VaultedConfigStore over a
 * DrizzleConfigStore. The four optional members exist only on the vaulted store.
 */
export interface ConfigStore {
    /**
     * Optional narrow access to the live Keychain-backed envelope key. The vaulted production
     * decorator supplies it; plaintext stores deliberately do not invent a fallback key.
     */
    readonly secretEnvelopeVault?: SecretEnvelopeVault;
    /** The current, fully-parsed config (all defaults applied). */
    getConfig(): Config;
    /** Shallow-merge a patch over the top-level config, re-validate, persist, return it. */
    setConfig(patch: ConfigPersistencePatch): Promise<Config>;
    /** Present only on the composed secure store; raw persistence stores do not authenticate. */
    verifySharedPassword?(presented: string | undefined): Promise<SharedPasswordVerification>;
    /** Value-free live revision of the secure password authority, including rotation and clear. */
    readonly sharedPasswordGeneration?: number;
    /** Credential-free status for internal composition and the sanitized dashboard projection. */
    sharedPasswordConfigured?(): boolean;
    listDevices(): Promise<Device[]>;
    upsertDevice(device: Device): Promise<void>;
    removeDevice(id: string): Promise<void>;
    /**
     * Atomically remove only the captured failed delivery target. A refreshed registration under
     * the same device ID must survive a late failure from its previous target.
     */
    removeDeviceIfDeliveryTargetMatches(expected: Device): Promise<boolean>;
    /** Delete every persisted device row, including rows from providers this build cannot decode. */
    purgeDevices(): Promise<number>;
}

/**
 * The raw database store under VaultedConfigStore: DrizzleConfigStore in production,
 * InMemoryConfigStore in tests. Every member it adds is required, so the compiler checks what the
 * vault needs instead of the vault checking at run time.
 */
export interface ConfigPersistence extends ConfigStore {
    /**
     * Ciphertext in other tables that is protected by the shared data key. The vaulted decorator
     * inventories it before minting a missing key and authenticates it before migrating any config
     * plaintext, so a restored database cannot be split across incompatible keys.
     */
    getExternalSecretEnvelopes(): unknown[];
    /**
     * Physically reclaim/rewrite the backing store (checkpoint WAL + VACUUM) so bytes from a
     * just-overwritten value don't linger in freelist pages. Called after a credential-redacting
     * migration and retried while its durable purge marker remains.
     */
    compact(): Promise<void>;
    /**
     * Read the encrypted-secrets map: `{ [SecretSpec.key]: envelope }`, `{}` when absent.
     *
     * Kept in its OWN row, deliberately outside the config object. Secrets stored here are
     * ciphertext (see `secretEnvelope.ts`), but keeping them off `Config` means the config schema
     * is untouched, `sanitizeConfig` needs no new entry, and no read path — `GET /config`, admin
     * `get-config`, the `config-snapshot` broadcast — can ever serialize them by accident. The
     * secret's own path stays blanked from the config blob exactly as before.
     */
    getSecretsBlob(): Record<string, string>;
    /** Read the opaque, non-recoverable shared-password verifier from its dedicated private row. */
    getSharedPasswordVerifier(): string | null;
    /**
     * Atomically replace the encrypted-secrets map and update the public config. Implementations
     * must commit both writes or neither write. VaultedConfigStore requires this capability for
     * credential migration, rotation, and clearing so a failed second write cannot split the
     * redacted config from its ciphertext.
     */
    setConfigAndSecrets(patch: ConfigPersistencePatch, blob: Record<string, string>): Promise<Config>;
    /**
     * Atomically update config, encrypted envelopes, and the dedicated password-verifier row. A
     * null verifier deletes that row.
     */
    setConfigAndSecretsAndSharedPasswordVerifier(
        patch: ConfigPersistencePatch,
        blob: Record<string, string>,
        verifier: string | null
    ): Promise<Config>;
    /** Narrow persistence seam used only by the Keychain-backed device-key decorator. */
    listPersistedDevices(): Promise<PersistedDeviceRecord[]>;
    /**
     * Persist a device and optional already-sealed key envelope atomically. An omitted envelope
     * must preserve the existing value during refresh; a new row receives no envelope.
     */
    upsertDeviceWithPushEncryptionKeyEnvelope(device: Device, envelope?: string): Promise<void>;
}

/** In-memory store for tests and headless/no-DB contexts. */
export class InMemoryConfigStore implements ConfigPersistence {
    #config: Config;
    #secrets: Record<string, string> = {};
    #sharedPasswordVerifier: string | null = null;
    readonly #devices = new Map<string, Device>();
    readonly #devicePushKeyEnvelopes = new Map<string, string>();

    constructor(initial?: unknown) {
        this.#config = initial === undefined ? DEFAULT_CONFIG : parseConfig(initial);
    }

    getConfig(): Config {
        return this.#config;
    }

    async setConfig(patch: ConfigPersistencePatch): Promise<Config> {
        this.#config = parseConfig({ ...this.#config, ...patch });
        return this.#config;
    }

    getSecretsBlob(): Record<string, string> {
        return { ...this.#secrets };
    }

    getSharedPasswordVerifier(): string | null {
        return this.#sharedPasswordVerifier;
    }

    getExternalSecretEnvelopes(): unknown[] {
        // Device envelopes kept here stay outside the vault's startup key check, as they always
        // have for this test store.
        return [];
    }

    async compact(): Promise<void> {
        // No backing file exists. Providing the capability keeps the vault's durable purge-marker
        // lifecycle representative without pretending that in-memory bytes need SQLite cleanup.
    }

    async setConfigAndSecrets(patch: ConfigPersistencePatch, blob: Record<string, string>): Promise<Config> {
        // Validate and copy both drafts before publishing either one. Although this store is only
        // in memory, matching the production all-or-nothing contract keeps tests representative.
        const merged = parseConfig({ ...this.#config, ...patch });
        const nextSecrets = { ...blob };
        this.#config = merged;
        this.#secrets = nextSecrets;
        return merged;
    }

    async setConfigAndSecretsAndSharedPasswordVerifier(
        patch: ConfigPersistencePatch,
        blob: Record<string, string>,
        verifier: string | null
    ): Promise<Config> {
        const merged = parseConfig({ ...this.#config, ...patch });
        const nextSecrets = { ...blob };
        this.#config = merged;
        this.#secrets = nextSecrets;
        this.#sharedPasswordVerifier = verifier;
        return merged;
    }

    async listDevices(): Promise<Device[]> {
        return [...this.#devices.values()];
    }

    async upsertDevice(device: Device): Promise<void> {
        const existing = this.#devices.get(device.id);
        const next =
            device.provider === "fcm" &&
            device.pushEncryptionKey === undefined &&
            existing?.provider === "fcm" &&
            existing.pushEncryptionKey !== undefined
                ? {
                      ...device,
                      pushEncryptionKey: existing.pushEncryptionKey,
                      ...(existing.pushEncryptionType === undefined
                          ? {}
                          : { pushEncryptionType: existing.pushEncryptionType }),
                      ...(device.pushEncryptionKeyVersion !== undefined ||
                      existing.pushEncryptionKeyVersion === undefined
                          ? {}
                          : { pushEncryptionKeyVersion: existing.pushEncryptionKeyVersion }),
                      ...(device.pushEncryptionRotationId !== undefined ||
                      existing.pushEncryptionRotationId === undefined
                          ? {}
                          : { pushEncryptionRotationId: existing.pushEncryptionRotationId }),
                      ...(device.pushEncryptionPreviousKeyExpiresAt !== undefined ||
                      existing.pushEncryptionPreviousKeyExpiresAt === undefined
                          ? {}
                          : { pushEncryptionPreviousKeyExpiresAt: existing.pushEncryptionPreviousKeyExpiresAt })
                  }
                : device;
        this.#devices.set(device.id, next);
    }

    async listPersistedDevices(): Promise<PersistedDeviceRecord[]> {
        return [...this.#devices.values()].map(device => ({
            device: withoutPushEncryptionKey(device),
            pushEncryptionKeyEnvelope: this.#devicePushKeyEnvelopes.get(device.id) ?? null
        }));
    }

    async upsertDeviceWithPushEncryptionKeyEnvelope(device: Device, envelope?: string): Promise<void> {
        if (device.provider === "fcm" && device.pushEncryptionKey !== undefined) {
            throw new Error("plaintext FCM push-encryption keys cannot cross the persisted-device boundary");
        }
        if (device.provider !== "fcm" && envelope !== undefined) {
            throw new Error("only an FCM device can own a push-encryption key envelope");
        }
        this.#devices.set(device.id, withoutPushEncryptionKey(device));
        if (device.provider !== "fcm") this.#devicePushKeyEnvelopes.delete(device.id);
        else if (envelope !== undefined) this.#devicePushKeyEnvelopes.set(device.id, envelope);
    }

    async removeDevice(id: string): Promise<void> {
        this.#devices.delete(id);
        this.#devicePushKeyEnvelopes.delete(id);
    }

    async removeDeviceIfDeliveryTargetMatches(expected: Device): Promise<boolean> {
        // No await may separate the comparison from either deletion.
        if (!deviceDeliveryTargetsMatch(this.#devices.get(expected.id), expected)) return false;
        this.#devices.delete(expected.id);
        this.#devicePushKeyEnvelopes.delete(expected.id);
        return true;
    }

    async purgeDevices(): Promise<number> {
        const removed = this.#devices.size;
        this.#devices.clear();
        this.#devicePushKeyEnvelopes.clear();
        return removed;
    }
}

/** Delivery identity excludes display/activity and payload-encryption metadata. */
export function deviceDeliveryTargetsMatch(current: Device | undefined, expected: Device): boolean {
    if (!current || typeof current.id !== "string" || current.id.length === 0 || current.id !== expected.id) {
        return false;
    }
    if (current.provider === "fcm" && expected.provider === "fcm") {
        return typeof current.token === "string" && current.token.length > 0 && current.token === expected.token;
    }
    if (current.provider !== "webpush" || expected.provider !== "webpush") return false;
    const subscription = current.subscription;
    const expectedSubscription = expected.subscription;
    return (
        typeof subscription?.endpoint === "string" &&
        subscription.endpoint.length > 0 &&
        subscription.endpoint === expectedSubscription?.endpoint &&
        typeof subscription.keys?.p256dh === "string" &&
        subscription.keys.p256dh.length > 0 &&
        subscription.keys.p256dh === expectedSubscription.keys?.p256dh &&
        typeof subscription.keys.auth === "string" &&
        subscription.keys.auth.length > 0 &&
        subscription.keys.auth === expectedSubscription.keys.auth
    );
}

function withoutPushEncryptionKey(device: Device): Device {
    if (device.provider !== "fcm") return device;
    return {
        id: device.id,
        name: device.name,
        createdAt: device.createdAt,
        ...(device.lastActiveAt === undefined ? {} : { lastActiveAt: device.lastActiveAt }),
        provider: "fcm",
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
    };
}
