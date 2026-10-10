import {
    GATOR_KEYCHAIN_DATA_KEY_ACCOUNT,
    GATOR_KEYCHAIN_LEGACY_SECRET_ACCOUNT_VALUES
} from "@bluebubbles/admin-contract";
import { randomUUID } from "node:crypto";
import {
    createSharedPasswordVerifier,
    SharedPasswordAuthority,
    type SharedPasswordVerification
} from "../../api/sharedPasswordAuthority";
import { type Config, parseConfig } from "../../config/configSchema";
import type { Logger } from "../../core/logger";
import { formatSafeErrorMetadata } from "../../core/safeError";
import type { Device } from "../../notifications/types";
import {
    FCM_PUSH_ENCRYPTION_KEY_STORAGE_PLAINTEXT_BYTES,
    FCM_ENCRYPTION_TYPE,
    isCanonicalFcmPushEncryptionKey,
    parseSerializedFcmPushEncryptionKeyMaterial,
    serializeFcmPushEncryptionKey
} from "../../notifications/fcm/fcmPayloadCrypto";
import type { ConfigPersistencePatch, ConfigPersistenceSnapshot, ConfigStore } from "./ConfigStore";
import type { ReadOnlySecretStore, SecretStore } from "./SecretStore";
import {
    generateDataKey,
    maximumSecretEnvelopeStorageBytes,
    secretsEqual,
    unwrap,
    wrap,
    type SecretEnvelopeVault
} from "./secretEnvelope";

/** Durable marker committed with redaction and removed only after SQLite byte purging succeeds. */
const PLAINTEXT_PURGE_PENDING_KEY = "__bbd_plaintext_purge_pending_v1__";
const PLAINTEXT_PURGE_PENDING_VALUE = "1";
const RETIRED_ZROK_TOKEN_KEYCHAIN_ACCOUNTS = [
    "zrokToken",
    "zrok_token"
] as const satisfies readonly (typeof GATOR_KEYCHAIN_LEGACY_SECRET_ACCOUNT_VALUES)[number][];
const DEVICE_PUSH_KEY_ENVELOPE_MAX_BYTES = maximumSecretEnvelopeStorageBytes(
    FCM_PUSH_ENCRYPTION_KEY_STORAGE_PLAINTEXT_BYTES
);

/**
 * A long-lived credential that must NOT sit in the plaintext config DB (audit F18).
 *
 * Storage model (changed 2026-07-30): the Keychain holds ONE 32-byte AES data key, and each
 * secret is AES-GCM ciphertext in the inner store's `secrets` row — "the keychain holds the key,
 * the database holds the locked box". Previously each secret went into the Keychain directly,
 * which silently truncated anything over 96 bytes (`security` reads via getpass(3)); the ~1.7 KB
 * FCM service-account key therefore never vaulted and stayed in plaintext. Each secret is still
 * redacted from the on-disk config blob and re-hydrated into the in-memory config, so every
 * consumer (remote authentication, FCM, Cloudflare DDNS, Web Push) reads it transparently.
 */
interface SecretSpec {
    /** Stable id for per-path bookkeeping and mapping onto a reviewed log label. */
    key: string;
    /** Keychain account name. */
    account: (typeof GATOR_KEYCHAIN_LEGACY_SECRET_ACCOUNT_VALUES)[number];
    /** Read the hydrated value without exposing a stringly-typed object path. */
    read(config: Config): unknown;
    /** True when a patch explicitly addresses this leaf, including an explicit clear. */
    hasOwnPatch(patch: ConfigPersistencePatch): boolean;
    /** Deserialize and write one hydrated value into its exact typed Config leaf. */
    hydrateSerialized(config: Config, serialized: string): void;
    /** Carry a redaction/deletion marker through the inner store's shallow merge. */
    redact(config: ConfigPersistenceSnapshot): void;
    /** Config value -> opaque stored string. */
    serialize(v: unknown): string;
    /**
     * Optional sanity check on a value read back from LEGACY keychain storage, before we trust it.
     *
     * Exists because the old keychain path could silently truncate: `security` caps the value at
     * 128 base64 chars (96 raw bytes) and still exits 0, so a large secret became a valid-looking
     * prefix. For a JSON-object secret that prefix is unparseable, which is a reliable tell. Without
     * this, migrating a truncated fragment would overwrite the good plaintext and destroy the
     * credential. Defaults to "any non-empty string is plausible".
     */
    isPlausible?(s: string): boolean;
}

interface SecretInitResult {
    spec: SecretSpec;
    /** True when the value came from the old per-secret Keychain layout. */
    legacySource: boolean;
}

const asString = (v: unknown): string => (typeof v === "string" ? v : String(v));

function hasOwnDataPath(value: unknown, path: readonly PropertyKey[]): boolean {
    let current = value;
    for (const key of path) {
        if (current === null || typeof current !== "object") return false;
        const descriptor = Reflect.getOwnPropertyDescriptor(current, key);
        if (!descriptor || !Object.hasOwn(descriptor, "value")) return false;
        current = descriptor.value;
    }
    return true;
}

function deserializeServiceAccount(serialized: string): unknown {
    try {
        return JSON.parse(serialized);
    } catch {
        return serialized;
    }
}

function serializeServiceAccount(value: unknown): string {
    if (typeof value === "string") return value;
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
        throw new TypeError("service account is not JSON serializable");
    }
    return serialized;
}

const LEGACY_PASSWORD_SECRET_SPEC: SecretSpec = {
    key: "password",
    account: "password",
    read: config => config.password,
    hasOwnPatch: patch => hasOwnDataPath(patch, ["password"]),
    hydrateSerialized: (config, serialized) => {
        config.password = serialized;
    },
    redact: config => {
        config.password = undefined;
    },
    serialize: asString
};

/** Current recoverable secrets. The shared password is accepted only as a migration source. */
const SECRET_SPECS: readonly SecretSpec[] = [
    {
        key: "fcm.serviceAccount",
        account: "notifications.fcm.serviceAccount",
        read: config => config.notifications.fcm.serviceAccount,
        hasOwnPatch: patch => hasOwnDataPath(patch, ["notifications", "fcm", "serviceAccount"]),
        hydrateSerialized: (config, serialized) => {
            config.notifications.fcm.serviceAccount = deserializeServiceAccount(serialized);
        },
        redact: config => {
            config.notifications.fcm.serviceAccount = undefined;
        },
        // The service account is usually a parsed object (sometimes a raw JSON string).
        serialize: serializeServiceAccount,
        // A service account is a JSON object. A truncated legacy keychain value cannot parse, so
        // this rejects exactly the corruption the old 96-byte ceiling produced. On prod the stored
        // fragment cut off mid-`client_email`, and without this check migrating it would have
        // replaced the real 1.7KB key with 96 bytes of nothing.
        isPlausible: s => {
            try {
                const parsed: unknown = JSON.parse(s);
                return parsed !== null && typeof parsed === "object" && "private_key" in parsed;
            } catch {
                return false;
            }
        }
    },
    {
        key: "fcm.oauthClientSecret",
        account: "notifications.fcm.oauthClientSecret",
        read: config => config.notifications.fcm.oauthClientSecret,
        hasOwnPatch: patch => hasOwnDataPath(patch, ["notifications", "fcm", "oauthClientSecret"]),
        hydrateSerialized: (config, serialized) => {
            config.notifications.fcm.oauthClientSecret = serialized;
        },
        redact: config => {
            config.notifications.fcm.oauthClientSecret = undefined;
        },
        serialize: asString
    },
    {
        key: "webpush.vapidPrivateKey",
        account: "notifications.webpush.vapidPrivateKey",
        read: config => config.notifications.webpush.vapidPrivateKey,
        hasOwnPatch: patch => hasOwnDataPath(patch, ["notifications", "webpush", "vapidPrivateKey"]),
        hydrateSerialized: (config, serialized) => {
            config.notifications.webpush.vapidPrivateKey = serialized;
        },
        redact: config => {
            config.notifications.webpush.vapidPrivateKey = undefined;
        },
        serialize: asString
    },
    {
        key: "cloudflareDdnsApiToken",
        account: "cloudflareDdnsApiToken",
        read: config => config.cloudflareDdnsApiToken,
        hasOwnPatch: patch => hasOwnDataPath(patch, ["cloudflareDdnsApiToken"]),
        hydrateSerialized: (config, serialized) => {
            config.cloudflareDdnsApiToken = serialized;
        },
        redact: config => {
            config.cloudflareDdnsApiToken = undefined;
        },
        serialize: asString
    },
    {
        key: "messageBackupSmbPassword",
        account: "messageBackupSmbPassword",
        read: config => config.messageBackupSmbPassword,
        hasOwnPatch: patch => hasOwnDataPath(patch, ["messageBackupSmbPassword"]),
        hydrateSerialized: (config, serialized) => {
            config.messageBackupSmbPassword = serialized;
        },
        redact: config => {
            config.messageBackupSmbPassword = undefined;
        },
        serialize: asString
    }
];

const LEGACY_SECRET_SPECS: readonly SecretSpec[] = [LEGACY_PASSWORD_SECRET_SPEC, ...SECRET_SPECS];

/**
 * Write-only secret aliases accepted by direct/internal callers as well as the admin adapter.
 * Keep this closed and local to the Vault so a future non-secret config alias cannot accidentally
 * acquire credential semantics. Canonical own-property presence wins, including an explicit clear.
 */
const SECRET_PATCH_KEY_FAMILIES = [
    { canonical: "cloudflareDdnsApiToken", alias: "cloudflare_ddns_api_token" },
    { canonical: "messageBackupSmbPassword", alias: "message_backup_smb_password" }
] as const;

/** Map internal account identifiers onto a closed set before they reach any log sink. */
function reviewedSecretLabel(spec: SecretSpec): string {
    switch (spec.key) {
        case "password":
            return "shared_auth_credential";
        case "fcm.serviceAccount":
            return "fcm_service_account";
        case "fcm.oauthClientSecret":
            return "fcm_oauth_client_secret";
        case "webpush.vapidPrivateKey":
            return "webpush_vapid_private_key";
        case "cloudflareDdnsApiToken":
            return "cloudflare_ddns_api_token";
        case "messageBackupSmbPassword":
            return "message_backup_smb_password";
        default:
            return "unknown";
    }
}

function isNonEmpty(v: unknown): boolean {
    if (v == null) return false;
    if (typeof v === "string") return v.length > 0;
    if (typeof v === "object") return Object.keys(v).length > 0;
    return true;
}

function clone<T>(v: T): T {
    return structuredClone(v);
}

/**
 * A credential mutation could not be committed without writing plaintext. The operation layer
 * already maps errors carrying these fields to a typed 503 response, so the dashboard receives an
 * actionable, retryable failure instead of either a generic 500 or a false-success response.
 * The vault checks the Keychain only at startup, so the default message asks for a restart; the
 * request works again once Gator has been reopened with the Keychain unlocked.
 */
export class SecretStorageUnavailableError extends Error {
    readonly status = 503 as const;
    readonly type = "secret_storage_unavailable";
    readonly retryable = true;

    constructor(
        message = "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator.",
        cause?: unknown
    ) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "SecretStorageUnavailableError";
    }
}

/** Fail closed when a secret leaf changed, including a requested clear during an outage. */
function secretValueChanged(before: Config, after: Config, spec: SecretSpec): boolean {
    const previous = spec.read(before);
    const next = spec.read(after);
    const previousPresent = isNonEmpty(previous);
    const nextPresent = isNonEmpty(next);
    if (!previousPresent && !nextPresent) return false;
    if (previousPresent !== nextPresent) return true;
    try {
        return !secretsEqual(spec.serialize(previous), spec.serialize(next));
    } catch {
        // A value we cannot serialize safely must be treated as changed, never passed through to
        // the plaintext store on the assumption that it was harmless.
        return true;
    }
}

/**
 * A {@link ConfigStore} decorator that keeps long-lived credentials in a {@link SecretStore}
 * (the macOS Keychain) instead of the plaintext config DB (audit F18).
 *
 * Invariants:
 *  - When the data key is available, `getConfig()` returns a fully hydrated config (secrets present
 *    in memory), so consumers need no storage-specific changes. During a key outage, encrypted
 *    leaves stay blank and their opaque ciphertext is preserved.
 *  - A secret is redacted from disk ONLY in the same durable transaction that stores its verified
 *    ciphertext (verify-before-redact), so a failed second write can never lose a credential.
 *  - If the secret store is unavailable (non-macOS, locked, error), existing state remains
 *    readable and ordinary config updates still work, but every changed credential fails before
 *    persistence. Newly entered secrets are never silently downgraded to plaintext.
 */
export class VaultedConfigStore implements ConfigStore {
    readonly #inner: ConfigStore;
    readonly #secrets: SecretStore;
    readonly #legacySecrets: ReadOnlySecretStore | undefined;
    readonly #logger: Logger;
    readonly #sharedPasswordAuthority = new SharedPasswordAuthority();
    #config!: Config;
    #sharedPasswordVerifier: string | null = null;
    #vaulting = false;
    /**
     * The AES-256 data key, base64. The Keychain holds ONLY this (44 chars, well inside its
     * 96-byte ceiling); every real secret is AES-GCM ciphertext in the inner store's `secrets`
     * row. See `secretEnvelope.ts` for why.
     */
    #dataKey: string | null = null;
    /** `{ [SecretSpec.key]: envelope }`, mirrored from the inner store. */
    #envelopes: Record<string, string> = {};
    /** Ciphertext exists but could not be hydrated with the current Keychain/data-key state. */
    readonly #unavailableSecrets = new Set<string>();
    // Serializes setConfig so the keychain awaits can't interleave two read-modify-write cycles
    // into a lost update (audit F18 review).
    #writeChain: Promise<unknown> = Promise.resolve();
    /** Best-effort post-commit work; never delays publication of new authentication authority. */
    readonly #backgroundMaintenance = new Set<Promise<void>>();

    /**
     * Reuse the already-loaded Keychain data key without exposing it. Webhook persistence uses
     * this exact capability so config and webhook envelopes cannot drift onto independent keys.
     */
    readonly secretEnvelopeVault: SecretEnvelopeVault = Object.freeze({
        seal: (plaintext: string): string => this.#sealSharedSecret(plaintext),
        open: (envelope: string): string => this.#openSharedSecret(envelope)
    });

    private constructor(inner: ConfigStore, secrets: SecretStore, logger: Logger, legacySecrets?: ReadOnlySecretStore) {
        this.#inner = inner;
        this.#secrets = secrets;
        this.#logger = logger;
        // Direct/custom compositions historically seeded per-secret values in their own store.
        // Keep that Gator-owned compatibility path through a read-only view. Production passes the
        // separate read-only shared-service reader explicitly.
        this.#legacySecrets = legacySecrets ?? Object.freeze({ get: (account: string) => secrets.get(account) });
    }

    #sealSharedSecret(plaintext: string): string {
        const dataKey = this.#dataKey;
        if (!this.#vaulting || !dataKey) throw new SecretStorageUnavailableError();
        try {
            const envelope = wrap(plaintext, dataKey);
            if (!secretsEqual(unwrap(envelope, dataKey), plaintext)) {
                throw new Error("envelope round-trip mismatch");
            }
            return envelope;
        } catch (error) {
            throw new SecretStorageUnavailableError(
                "The credential could not be encrypted securely. No changes were saved; verify Keychain access and try again.",
                error
            );
        }
    }

    #openSharedSecret(envelope: string): string {
        const dataKey = this.#dataKey;
        if (!this.#vaulting || !dataKey) throw new SecretStorageUnavailableError();
        try {
            return unwrap(envelope, dataKey);
        } catch (error) {
            throw new SecretStorageUnavailableError(
                "An encrypted credential could not be read safely. Restore Keychain access and try again.",
                error
            );
        }
    }

    /** Build the store and run the one-time migration / hydration. */
    static async create(
        inner: ConfigStore,
        secrets: SecretStore,
        logger: Logger,
        legacySecrets?: ReadOnlySecretStore
    ): Promise<VaultedConfigStore> {
        const store = new VaultedConfigStore(inner, secrets, logger, legacySecrets);
        await store.#init();
        return store;
    }

    async #init(): Promise<void> {
        const retiredCleanupCapabilities = [
            this.#inner.isRetiredZrokTokenCleanupComplete,
            this.#inner.stripRetiredZrokTokenStorage,
            this.#inner.markRetiredZrokTokenCleanupComplete
        ];
        const supportsRetiredZrokTokenCleanup = retiredCleanupCapabilities.every(
            capability => capability !== undefined
        );
        if (
            !supportsRetiredZrokTokenCleanup &&
            retiredCleanupCapabilities.some(capability => capability !== undefined)
        ) {
            throw new SecretStorageUnavailableError(
                "The configuration store cannot safely finish obsolete Zrok credential cleanup. Existing stored data was preserved."
            );
        }

        let retiredZrokTokenCleanupPending = false;
        if (supportsRetiredZrokTokenCleanup) {
            try {
                // Run even after a prior completion marker: a restored/downgraded database may
                // reintroduce a retired representation. The store atomically resets completion in
                // that case before ordinary config parsing or envelope verification can erase it.
                await this.#inner.stripRetiredZrokTokenStorage!.call(this.#inner);
                retiredZrokTokenCleanupPending = !this.#inner.isRetiredZrokTokenCleanupComplete!.call(this.#inner);
            } catch (error) {
                this.#logger.error(
                    `retired Zrok credential storage cleanup failed; result=startup-aborted; ${formatSafeErrorMetadata(
                        error
                    )}`
                );
                throw new SecretStorageUnavailableError(
                    "Obsolete Zrok credential storage could not be retired safely. Existing stored data was preserved; restart to retry or restore a trusted configuration backup.",
                    error
                );
            }
        }

        let disk = this.#inner.getConfig();
        this.#config = clone(disk);
        // Ciphertext is safe to inventory without the data key. Loading it before the Keychain
        // probe lets an outage distinguish an explicitly requested clear from an already-blank
        // public config leaf, so the clear cannot falsely succeed and resurrect on next unlock.
        try {
            this.#envelopes = this.#inner.getSecretsBlob?.() ?? {};
        } catch (e) {
            // A missing row is a valid empty vault, but a present unreadable/malformed row is not.
            // Continuing with `{}` could let migration or the next credential write replace
            // recoverable ciphertext. Abort before probing or mutating Keychain/SQLite instead.
            this.#logger.error(
                `config vault encrypted metadata read failed; result=startup-aborted; ` +
                    `recovery=retry-or-restore-or-reset; ${formatSafeErrorMetadata(e)}`
            );
            throw new SecretStorageUnavailableError(
                "Encrypted credential metadata could not be read safely. Retry after checking storage access, restore a trusted configuration backup, or reset configuration before restarting.",
                e
            );
        }

        let storedSharedPasswordVerifier: string | null;
        try {
            storedSharedPasswordVerifier = this.#inner.getSharedPasswordVerifier?.() ?? null;
            if (storedSharedPasswordVerifier !== null) {
                this.#sharedPasswordAuthority.rotate(storedSharedPasswordVerifier);
                this.#sharedPasswordVerifier = storedSharedPasswordVerifier;
                this.#config.password = this.#nextSharedPasswordMarker();
            }
        } catch (error) {
            this.#logger.error(
                `shared password verifier metadata invalid; result=startup-aborted; ${formatSafeErrorMetadata(error)}`
            );
            throw new SecretStorageUnavailableError(
                "Saved shared-password verifier metadata is invalid. Restore a trusted configuration backup or reset configuration before restarting.",
                error
            );
        }

        const recoverablePasswordOnDiskAtOpen = isNonEmpty(disk.password);
        const recoverablePasswordEnvelopeAtOpen = this.#envelopes[LEGACY_PASSWORD_SECRET_SPEC.key] !== undefined;
        if (storedSharedPasswordVerifier === null && recoverablePasswordOnDiskAtOpen) {
            const plaintext = disk.password;
            let verifier: string;
            try {
                verifier = await createSharedPasswordVerifier(plaintext);
            } catch (error) {
                // Running with an unconfigured verifier would make the still-present password look
                // usable while every request rejects it. Abort this boot and leave the recoverable
                // row/envelope untouched so the exact migration can retry on the next start.
                this.#logger.error(
                    `shared password verifier migration failed; result=startup-aborted; ${formatSafeErrorMetadata(
                        error
                    )}`
                );
                throw new SecretStorageUnavailableError(
                    "The saved shared password could not be migrated safely. Existing stored data was preserved; restart to retry or reset the password.",
                    error
                );
            }

            const nextEnvelopes = { ...this.#envelopes };
            delete nextEnvelopes[LEGACY_PASSWORD_SECRET_SPEC.key];
            nextEnvelopes[PLAINTEXT_PURGE_PENDING_KEY] = PLAINTEXT_PURGE_PENDING_VALUE;
            const hydrated = clone(disk);
            hydrated.password = this.#nextSharedPasswordMarker();
            await this.#persistRedactedAndSecrets(
                hydrated,
                new Set([LEGACY_PASSWORD_SECRET_SPEC.key]),
                nextEnvelopes,
                false,
                { verifier }
            );

            // Publish verifier authority only after the redaction/verifier transaction commits.
            this.#sharedPasswordVerifier = verifier;
            this.#sharedPasswordAuthority.rotate(verifier);
            this.#envelopes = nextEnvelopes;
            disk = this.#inner.getConfig();
            this.#config = clone(disk);
            this.#config.password = hydrated.password;
            try {
                await this.#sharedPasswordAuthority.prime(plaintext);
            } catch (error) {
                this.#logger.warn(`shared password verifier cache priming deferred; ${formatSafeErrorMetadata(error)}`);
            }
            this.#logger.info("shared password migrated from recoverable database storage");
        } else if (
            storedSharedPasswordVerifier !== null &&
            (recoverablePasswordOnDiskAtOpen || recoverablePasswordEnvelopeAtOpen)
        ) {
            const nextEnvelopes = { ...this.#envelopes };
            delete nextEnvelopes[LEGACY_PASSWORD_SECRET_SPEC.key];
            nextEnvelopes[PLAINTEXT_PURGE_PENDING_KEY] = PLAINTEXT_PURGE_PENDING_VALUE;
            await this.#persistRedactedAndSecrets(
                this.#config,
                new Set([LEGACY_PASSWORD_SECRET_SPEC.key]),
                nextEnvelopes,
                false,
                { verifier: storedSharedPasswordVerifier }
            );
            this.#envelopes = nextEnvelopes;
            disk = this.#inner.getConfig();
            this.#config = clone(disk);
            this.#config.password = this.#nextSharedPasswordMarker();
            this.#logger.info("shared password recoverable database copy retired");
        }

        // Physical purge does not require the data key. Retry before any Keychain early-return so
        // a locked Keychain cannot strand plaintext bytes left by an interrupted prior migration.
        const retiredStoragePurgeComplete = this.#hasPendingPlaintextPurge()
            ? await this.#retryPendingPlaintextPurge()
            : true;

        const namespaceState = this.#inner.getKeychainNamespaceMigrationState?.() ?? {
            // A store without the durable capability is never allowed to consult cross-application
            // compatibility input. This preserves the old injectable/test boundary fail-closed.
            persistedConfigAtOpen: false,
            evaluated: true
        };
        const initSecretSpecs = this.#sharedPasswordVerifier === null ? LEGACY_SECRET_SPECS : SECRET_SPECS;
        let namespaceEvaluationPending = !namespaceState.evaluated;
        const encryptedAtOpen = this.#hasStoredEncryptedEnvelopes();
        const soleAuthorityEncryptedAtOpen = this.#hasSoleAuthorityEncryptedEnvelopes(disk);

        // #load on the inner store persists defaults, so a fresh database would look established on
        // its second boot. Commit the one-way marker BEFORE any Keychain early-return to ensure a
        // locked first boot or reset/relaunch can never become eligible to read another app's items.
        if (namespaceEvaluationPending && !namespaceState.persistedConfigAtOpen && !encryptedAtOpen) {
            await this.#persistRedactedAndSecrets(disk, new Set<string>(), this.#envelopes, true);
            namespaceEvaluationPending = false;
            this.#logger.info("config vault Gator Keychain namespace initialized");
        }

        let available = false;
        try {
            available = await this.#secrets.available();
        } catch (e) {
            this.#logger.error(`config vault availability check failed; ${formatSafeErrorMetadata(e)}`);
        }
        if (!available) {
            this.#vaulting = false;
            this.#markEnvelopedSecretsUnavailable();
            if (retiredZrokTokenCleanupPending) {
                this.#logger.warn("retired Zrok credential Keychain cleanup deferred; Keychain unavailable");
            }
            if (this.#sharedPasswordVerifier !== null) {
                this.#logger.warn("shared password legacy Keychain cleanup deferred; Keychain unavailable");
            }
            // If disk secrets are already blank, they were likely vaulted by a prior run and are
            // now UNREADABLE (locked/inaccessible keychain) rather than simply unset — say so
            // loudly so an operator isn't left with a silently half-broken server.
            const maybeVaultedButUnreadable = soleAuthorityEncryptedAtOpen;
            this.#logger.warn(
                maybeVaultedButUnreadable
                    ? "config vault unavailable; encrypted credentials could not be loaded"
                    : "config vault unavailable; plaintext credential migration deferred"
            );
            return;
        }

        if (retiredZrokTokenCleanupPending && retiredStoragePurgeComplete) {
            const keychainCleanupComplete = await this.#discardRetiredZrokTokenLegacyItems();
            if (keychainCleanupComplete) {
                try {
                    await this.#inner.markRetiredZrokTokenCleanupComplete!.call(this.#inner);
                    retiredZrokTokenCleanupPending = false;
                    this.#logger.info("retired Zrok credential storage cleanup completed");
                } catch (error) {
                    this.#logger.warn(
                        `retired Zrok credential cleanup completion deferred; ${formatSafeErrorMetadata(error)}`
                    );
                }
            }
        } else if (retiredZrokTokenCleanupPending) {
            this.#logger.warn("retired Zrok credential cleanup deferred; plaintext purge remains pending");
        }

        if (this.#sharedPasswordVerifier !== null) {
            await this.#discardRetiredPasswordLegacyItem();
        }

        let legacyCandidates = new Map<string, string>();
        if (namespaceEvaluationPending && !encryptedAtOpen) {
            try {
                legacyCandidates = await this.#readLegacyPerSecretCandidates(disk, initSecretSpecs);
            } catch (e) {
                // Do not mint a key or commit the one-way marker when the compatibility inventory
                // was incomplete. Plaintext remains authoritative and the exact evaluation retries.
                this.#vaulting = false;
                this.#logger.error(
                    `config vault legacy namespace inventory failed; migration deferred; ${formatSafeErrorMetadata(e)}`
                );
                return;
            }

            const hasPlaintextCredential = initSecretSpecs.some(spec => isNonEmpty(spec.read(disk)));
            if (legacyCandidates.size === 0 && !hasPlaintextCredential) {
                // Nothing needs a data key. Marking now avoids leaving an unmarked database if key
                // creation succeeds but a later SQLite write is interrupted.
                await this.#persistRedactedAndSecrets(disk, new Set<string>(), this.#envelopes, true);
                namespaceEvaluationPending = false;
                this.#logger.info("config vault legacy Keychain namespace evaluated; imported=0");
            }
        }

        // Load or mint the single data key. Everything else is ciphertext in the inner store, so
        // this is the ONLY keychain item — and at 44 base64 chars it is one of the few things the
        // CLI can actually hold.
        let dataKey: string;
        try {
            // A legacy data key is safe to consider only when ciphertext genuinely depends on it,
            // because it must authenticate every sole-authority envelope before publication.
            // Unlike per-secret values, it receives no authority from mere shared-service presence.
            dataKey = await this.#loadOrCreateDataKey(soleAuthorityEncryptedAtOpen, disk);
            this.#dataKey = dataKey;
        } catch (e) {
            this.#vaulting = false;
            this.#markEnvelopedSecretsUnavailable();
            this.#logger.error(`config vault data-key acquisition failed; ${formatSafeErrorMetadata(e)}`);
            return;
        }

        // A present Keychain item can still be stale (for example, after restoring config.db from
        // a backup on a machine with a different data key). Verify every envelope that is the sole
        // persisted credential copy before hydrating or migrating ANY credential. Otherwise a
        // plaintext credential could be moved under the stale key while older envelopes remain
        // recoverable only with the original key, leaving the vault split across incompatible keys.
        try {
            this.#verifyExistingEnvelopes(disk, dataKey);
        } catch (e) {
            this.#dataKey = null;
            this.#vaulting = false;
            this.#markEnvelopedSecretsUnavailable();
            this.#logger.error(
                `config vault data-key verification failed; migration deferred; ${formatSafeErrorMetadata(e)}`
            );
            return;
        }
        this.#vaulting = true;

        // Process each secret independently. Cross-service compatibility reads were completed as
        // one fail-closed inventory above; this phase only encrypts/hydrates in-memory drafts.
        const results = (
            await Promise.all(initSecretSpecs.map(spec => this.#initSpec(disk, spec, dataKey, legacyCandidates)))
        ).filter((result): result is SecretInitResult => result != null);
        const redactKeys = new Set(results.map(result => result.spec.key));
        const migratedPlaintext = results.some(result => !result.legacySource);
        let migratedSharedPasswordVerifier: string | null = null;
        let migratedSharedPassword: string | undefined;
        if (this.#sharedPasswordVerifier === null && isNonEmpty(this.#config.password)) {
            const plaintext = this.#config.password;
            try {
                migratedSharedPasswordVerifier = await createSharedPasswordVerifier(plaintext);
                migratedSharedPassword = plaintext;
                delete this.#envelopes[LEGACY_PASSWORD_SECRET_SPEC.key];
                redactKeys.add(LEGACY_PASSWORD_SECRET_SPEC.key);
                this.#config.password = this.#nextSharedPasswordMarker();
            } catch (error) {
                this.#logger.error(
                    `shared password verifier migration failed; result=startup-aborted; ${formatSafeErrorMetadata(
                        error
                    )}`
                );
                throw new SecretStorageUnavailableError(
                    "The saved shared password could not be migrated safely. Existing stored data was preserved; restart to retry or reset the password.",
                    error
                );
            }
        }
        const retiredRecoverablePassword =
            migratedSharedPasswordVerifier !== null &&
            (recoverablePasswordOnDiskAtOpen || recoverablePasswordEnvelopeAtOpen);
        const purgeRequired = migratedPlaintext || retiredRecoverablePassword;

        if (results.length > 0 || namespaceEvaluationPending || migratedSharedPasswordVerifier !== null) {
            // #config is hydrated before this full-snapshot write. Re-redact every pre-existing,
            // envelope-backed leaf that was blank on disk, not just the credential migrated during
            // this boot. A failed plaintext migration is deliberately excluded because its disk
            // value remains the only authoritative copy and must never be blanked.
            for (const spec of initSecretSpecs) {
                if (!isNonEmpty(spec.read(disk)) && this.#envelopes[spec.key] !== undefined) {
                    redactKeys.add(spec.key);
                }
            }
            if (purgeRequired) {
                this.#envelopes[PLAINTEXT_PURGE_PENDING_KEY] = PLAINTEXT_PURGE_PENDING_VALUE;
            }
            // The ciphertext and its redacted public config are one durable unit. Only after that
            // transaction commits may an obsolete item in Gator's OWN namespace be discarded. The
            // pre-namespace BlueBubbles-compatible service remains read-only forever.
            await this.#persistRedactedAndSecrets(
                this.#config,
                redactKeys,
                this.#envelopes,
                namespaceEvaluationPending,
                migratedSharedPasswordVerifier === null ? undefined : { verifier: migratedSharedPasswordVerifier }
            );
            if (migratedSharedPasswordVerifier !== null) {
                this.#sharedPasswordVerifier = migratedSharedPasswordVerifier;
                this.#sharedPasswordAuthority.rotate(migratedSharedPasswordVerifier);
                if (migratedSharedPassword !== undefined) {
                    try {
                        await this.#sharedPasswordAuthority.prime(migratedSharedPassword);
                    } catch (error) {
                        this.#logger.warn(
                            `shared password verifier cache priming deferred; ${formatSafeErrorMetadata(error)}`
                        );
                    }
                }
            }
            await Promise.all(
                results.map(async result => {
                    if (
                        result.spec.key === LEGACY_PASSWORD_SECRET_SPEC.key &&
                        migratedSharedPasswordVerifier !== null
                    ) {
                        await this.#discardRetiredPasswordLegacyItem();
                    } else {
                        await this.#discardLegacyItem(result.spec);
                    }
                    if (result.legacySource) {
                        this.#logger.info(
                            `config vault legacy credential migrated; kind=${reviewedSecretLabel(result.spec)}`
                        );
                    }
                })
            );
            if (namespaceEvaluationPending) {
                this.#logger.info(
                    `config vault legacy Keychain namespace evaluated; imported=${String(
                        results.filter(result => result.legacySource).length
                    )}`
                );
            }
            let purgeCompleted = true;
            if (purgeRequired) purgeCompleted = await this.#retryPendingPlaintextPurge();
            if (purgeRequired && !purgeCompleted) {
                this.#logger.warn("config vault commit completed; plaintext purge remains pending");
            } else {
                this.#logger.info("config vault migration completed");
            }
        }
    }

    /** Mark every reviewed ciphertext leaf as unreadable for this process. */
    #markEnvelopedSecretsUnavailable(): void {
        for (const spec of LEGACY_SECRET_SPECS) {
            if (this.#envelopes[spec.key] !== undefined) this.#unavailableSecrets.add(spec.key);
        }
    }

    /** Physical envelope evidence blocks broad per-secret compatibility, even if supersedable. */
    #hasStoredEncryptedEnvelopes(): boolean {
        return (
            Object.keys(this.#envelopes).some(key => key !== PLAINTEXT_PURGE_PENDING_KEY) ||
            (this.#inner.hasExternalSecretEnvelopeStorage?.() ??
                (this.#inner.getExternalSecretEnvelopes?.().length ?? 0) > 0)
        );
    }

    /** True only when at least one envelope needs its historical key to remain recoverable. */
    #hasSoleAuthorityEncryptedEnvelopes(disk: Config): boolean {
        for (const key of Object.keys(this.#envelopes)) {
            if (key === PLAINTEXT_PURGE_PENDING_KEY) continue;
            const currentSpec = LEGACY_SECRET_SPECS.find(spec => spec.key === key);
            if (!currentSpec || !isNonEmpty(currentSpec.read(disk))) return true;
        }
        return (this.#inner.getExternalSecretEnvelopes?.().length ?? 0) > 0;
    }

    /** Prove one Keychain data key can decrypt every envelope that cannot be safely superseded. */
    #verifyExistingEnvelopes(disk: Config, dataKey: string): void {
        for (const [key, envelope] of Object.entries(this.#envelopes)) {
            if (key === PLAINTEXT_PURGE_PENDING_KEY) continue;
            const currentSpec = LEGACY_SECRET_SPECS.find(spec => spec.key === key);
            // A known nonempty disk leaf is independently recoverable and is about to replace its
            // stale envelope. Unknown keys have no safe plaintext mapping in this older build, so
            // they must authenticate too; otherwise a downgrade could silently split the vault.
            if (currentSpec && isNonEmpty(currentSpec.read(disk))) continue;
            unwrap(envelope, dataKey);
        }
        for (const envelope of this.#inner.getExternalSecretEnvelopes?.() ?? []) {
            if (typeof envelope !== "string" || envelope.length === 0) {
                throw new Error("external encrypted credential metadata is invalid");
            }
            unwrap(envelope, dataKey);
        }
    }

    #hasPendingPlaintextPurge(): boolean {
        return Object.prototype.hasOwnProperty.call(this.#envelopes, PLAINTEXT_PURGE_PENDING_KEY);
    }

    /**
     * Retry physical removal of overwritten plaintext and durably clear the marker afterwards.
     * Any failure leaves the marker intact so the next process start tries again.
     */
    async #retryPendingPlaintextPurge(): Promise<boolean> {
        if (!this.#hasPendingPlaintextPurge()) return true;
        const compact = this.#inner.compact;
        if (!compact) {
            this.#logger.error("config vault plaintext purge unavailable; retry remains pending");
            return false;
        }
        try {
            await compact.call(this.#inner);
        } catch (e) {
            this.#logger.error(
                `config vault plaintext purge failed; retry remains pending; ${formatSafeErrorMetadata(e)}`
            );
            return false;
        }

        const nextEnvelopes = { ...this.#envelopes };
        delete nextEnvelopes[PLAINTEXT_PURGE_PENDING_KEY];
        try {
            // Reuse the atomic capability with the already-redacted backing config. If this marker
            // clear fails, compaction is harmlessly repeated on the next start.
            await this.#persistRedactedAndSecrets(this.#inner.getConfig(), new Set<string>(), nextEnvelopes);
        } catch (e) {
            this.#logger.error(
                `config vault plaintext-purge marker clear failed; retry remains pending; ${formatSafeErrorMetadata(e)}`
            );
            return false;
        }
        this.#envelopes = nextEnvelopes;
        this.#logger.info("config vault plaintext purge completed");
        return true;
    }

    /** Migrate-or-hydrate one secret during init. Returns its migration work when ciphertext and
     *  redaction must be committed together, else null. Mutates this.#config to hold the value. */
    /**
     * Remove a keychain item we wrote but could NOT verify, so a later run can never trust it.
     *
     * Closes a silent data-loss trap. A failed vault used to leave the bad item in place, and a
     * truncated write (see `MacKeychainSecretStore`'s getpass ceiling) produces a prefix that
     * round-trips *cleanly*. So if the plaintext were ever cleared from config.db — reasonably,
     * believing the keychain held the real value — the next boot would hydrate the fragment, vault
     * it successfully, redact disk, and destroy the credential for good. An unverified secret is
     * worse than no secret: delete it and keep the plaintext, which the caller has already decided
     * to preserve.
     *
     * Best-effort by design: this runs on an error path and must never mask the original failure.
     */
    async #discardUnverifiedSecret(spec: SecretSpec): Promise<void> {
        try {
            await this.#secrets.delete(spec.account);
        } catch (e) {
            this.#logger.warn(
                `config vault unverified-item cleanup failed; kind=${reviewedSecretLabel(spec)}; ${formatSafeErrorMetadata(
                    e
                )}`
            );
        }
    }

    /**
     * Fetch the Gator-namespaced data key, minting one only when no ciphertext depends on an older
     * key. A legacy-service key may be copied only after it proves it can authenticate every
     * envelope that has no independently recoverable plaintext.
     */
    async #loadOrCreateDataKey(hasSoleAuthorityEnvelopes: boolean, disk: Config): Promise<string> {
        let existing: string | null = null;
        try {
            existing = await this.#secrets.get(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT);
        } catch (error) {
            // With no encrypted dependency this is a real ongoing-store failure, not permission to
            // overwrite an unreadable item. With sole-authority envelopes, the authenticated legacy
            // candidate below is the only safe recovery input and publication still requires a
            // verified write/readback through the ongoing store.
            if (!hasSoleAuthorityEnvelopes) throw error;
        }
        if (existing != null && existing.length > 0) {
            try {
                this.#assertUsableDataKey(existing);
                if (!hasSoleAuthorityEnvelopes) return existing;
                this.#verifyExistingEnvelopes(disk, existing);
                return existing;
            } catch {
                // An invalid Gator item receives no authority. With sole-authority ciphertext only
                // an authenticated legacy candidate may replace it; without ciphertext a fresh key
                // is safe.
            }
        }

        if (hasSoleAuthorityEnvelopes) {
            if (!this.#legacySecrets) {
                throw new Error("data key missing for existing encrypted credentials");
            }
            const candidate = await this.#legacySecrets.get(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT);
            if (candidate == null || candidate.length === 0) {
                throw new Error("legacy data key missing for existing encrypted credentials");
            }

            // This verification MUST precede publication into Gator's service. It considers config
            // and webhook envelopes and skips only a row with admitted plaintext that will replace
            // that exact ciphertext during its owner store's migration.
            this.#assertUsableDataKey(candidate);
            this.#verifyExistingEnvelopes(disk, candidate);
            await this.#secrets.set(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT, candidate);
            const readback = await this.#secrets.get(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT);
            if (readback !== candidate) throw new Error("migrated data key readback mismatch");
            this.#logger.info("config vault data key copied into Gator Keychain namespace");
            return candidate;
        }

        const fresh = generateDataKey();
        await this.#secrets.set(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT, fresh);
        const readback = await this.#secrets.get(GATOR_KEYCHAIN_DATA_KEY_ACCOUNT);
        if (readback !== fresh) throw new Error("data key readback mismatch");
        this.#logger.info("config vault data key created in Gator Keychain namespace");
        return fresh;
    }

    /** Reject malformed key material even when the sole-authority envelope set is empty. */
    #assertUsableDataKey(dataKey: string): void {
        const plaintext = "gator-keychain-namespace-probe";
        const envelope = wrap(plaintext, dataKey);
        if (!secretsEqual(unwrap(envelope, dataKey), plaintext)) {
            throw new Error("data key self-check mismatch");
        }
    }

    /**
     * Inventory the old shared service exactly once for an established, pre-envelope Gator DB.
     * Every operation is a read; rejected/accepted items remain untouched for a coexisting owner.
     */
    async #readLegacyPerSecretCandidates(disk: Config, specs: readonly SecretSpec[]): Promise<Map<string, string>> {
        const reader = this.#legacySecrets;
        if (!reader) return new Map();

        const entries = await Promise.all(
            specs.map(async spec => {
                if (isNonEmpty(spec.read(disk))) return null;
                const stored = await reader.get(spec.account);
                if (stored == null || stored.length === 0) return null;
                const plausible = spec.isPlausible ? spec.isPlausible(stored) : true;
                if (!plausible) {
                    this.#logger.error(`config vault legacy credential rejected; kind=${reviewedSecretLabel(spec)}`);
                    return null;
                }
                return [spec.key, stored] as const;
            })
        );
        return new Map(entries.filter((entry): entry is readonly [string, string] => entry !== null));
    }

    /** Encrypt + record an envelope in memory. Caller persists the blob. */
    #putEnvelope(spec: SecretSpec, serialized: string, dataKey: string): string {
        const envelope = wrap(serialized, dataKey);
        this.#envelopes[spec.key] = envelope;
        return envelope;
    }

    async #initSpec(
        disk: Config,
        spec: SecretSpec,
        dataKey: string,
        legacyCandidates: ReadonlyMap<string, string>
    ): Promise<SecretInitResult | null> {
        const diskVal = spec.read(disk);
        if (isNonEmpty(diskVal)) {
            // Plaintext on disk → encrypt, verify it decrypts back, then mark for redaction.
            const previousEnvelope = this.#envelopes[spec.key];
            try {
                const serialized = spec.serialize(diskVal);
                const envelope = this.#putEnvelope(spec, serialized, dataKey);
                // Verify-before-redact, unchanged in spirit: never blank disk until we have proven
                // we can get the value back. Now a pure in-process check rather than a keychain
                // round-trip, so it cannot be defeated by a silently-truncating backend.
                if (!secretsEqual(unwrap(envelope, dataKey), serialized)) {
                    throw new Error("envelope round-trip mismatch");
                }
                spec.hydrateSerialized(this.#config, serialized);
                return { spec, legacySource: false };
            } catch (e) {
                this.#logger.error(
                    `config vault migration encryption failed; kind=${reviewedSecretLabel(spec)}; ${formatSafeErrorMetadata(
                        e
                    )}`
                );
                if (previousEnvelope === undefined) delete this.#envelopes[spec.key];
                else this.#envelopes[spec.key] = previousEnvelope;
                await this.#discardUnverifiedSecret(spec);
                return null; // plaintext preserved on disk + in memory — no loss
            }
        }

        // Disk blank → prefer an envelope from a previous run.
        const envelope = this.#envelopes[spec.key];
        if (envelope) {
            try {
                spec.hydrateSerialized(this.#config, unwrap(envelope, dataKey));
            } catch (e) {
                this.#unavailableSecrets.add(spec.key);
                // Do NOT delete or overwrite: a lost/rotated data key must degrade to "credential
                // unavailable this run", never to "credential destroyed".
                this.#logger.error(
                    `config vault hydration failed; kind=${reviewedSecretLabel(spec)}; ${formatSafeErrorMetadata(e)}`
                );
            }
            return null;
        }

        // No envelope → accept only the already-inventoried, one-time read-only compatibility copy.
        const stored = legacyCandidates.get(spec.key);
        if (stored !== undefined) {
            this.#putEnvelope(spec, stored, dataKey);
            spec.hydrateSerialized(this.#config, stored);
            return { spec, legacySource: true };
        }
        return null;
    }

    /**
     * Drop a historical per-secret item in Gator's OWN namespace once its value lives in an
     * envelope. The pre-namespace compatibility service is intentionally inaccessible here.
     */
    async #discardLegacyItem(spec: SecretSpec): Promise<void> {
        try {
            await this.#secrets.delete(spec.account);
        } catch {
            /* leaving a stale item is harmless — envelopes take priority on every later boot */
        }
    }

    /** A durable verifier wins forever, so an obsolete Gator-owned plaintext copy can be retried. */
    async #discardRetiredPasswordLegacyItem(): Promise<boolean> {
        try {
            const existing = await this.#secrets.get(LEGACY_PASSWORD_SECRET_SPEC.account);
            if (existing == null || existing.length === 0) return true;
            await this.#secrets.delete(LEGACY_PASSWORD_SECRET_SPEC.account);
            const readback = await this.#secrets.get(LEGACY_PASSWORD_SECRET_SPEC.account);
            if (readback != null && readback.length > 0) throw new Error("legacy item remained after deletion");
            this.#logger.info("shared password legacy Keychain copy retired");
            return true;
        } catch (error) {
            this.#logger.warn(`shared password legacy Keychain cleanup deferred; ${formatSafeErrorMetadata(error)}`);
            return false;
        }
    }

    /**
     * Delete only the two obsolete copies in Gator's own Keychain service. The separately injected
     * shared-service reader remains read-only because a coexisting BlueBubbles app may own it.
     */
    async #discardRetiredZrokTokenLegacyItems(): Promise<boolean> {
        let complete = true;
        for (const account of RETIRED_ZROK_TOKEN_KEYCHAIN_ACCOUNTS) {
            try {
                const existing = await this.#secrets.get(account);
                if (existing !== null) await this.#secrets.delete(account);
                const readback = await this.#secrets.get(account);
                if (readback !== null) {
                    throw new Error("retired item remained after deletion");
                }
            } catch (error) {
                complete = false;
                this.#logger.warn(
                    `retired Zrok credential Keychain cleanup deferred; ${formatSafeErrorMetadata(error)}`
                );
            }
        }
        return complete;
    }

    /**
     * Remove a stale Gator-owned per-secret copy before an explicit credential mutation can
     * supersede the current envelope. A thrown delete and a silent no-op both fail closed.
     */
    async #discardLegacyItemStrict(spec: SecretSpec): Promise<void> {
        try {
            const existing = await this.#secrets.get(spec.account);
            if (existing == null || existing.length === 0) return;
            await this.#secrets.delete(spec.account);
            const readback = await this.#secrets.get(spec.account);
            if (readback != null && readback.length > 0) throw new Error("legacy item remained after deletion");
        } catch (e) {
            this.#logger.error(
                `config vault legacy-item cleanup failed; kind=${reviewedSecretLabel(spec)}; ${formatSafeErrorMetadata(
                    e
                )}`
            );
            throw new SecretStorageUnavailableError(
                "An obsolete credential copy could not be removed safely. No configuration changes were saved; verify Keychain access and try again.",
                e
            );
        }
    }

    /** Persist a copy of `hydrated` with the `redactKeys` secret leaves blanked (others kept). */
    async #persistRedacted(hydrated: ConfigPersistenceSnapshot, redactKeys: Set<string>): Promise<void> {
        const redacted: ConfigPersistenceSnapshot = clone(hydrated);
        for (const spec of LEGACY_SECRET_SPECS) {
            if (redactKeys.has(spec.key)) spec.redact(redacted);
        }
        // Defense in depth: a configured authority means config.password is only an in-memory
        // revision marker. Never rely on every caller remembering to add its redaction key.
        if (this.#sharedPasswordVerifier !== null) LEGACY_PASSWORD_SECRET_SPEC.redact(redacted);
        // `redacted` is the FULL config (every top-level key present), so the inner store's
        // shallow-merge persists exactly this — secrets blanked, everything else preserved.
        await this.#inner.setConfig(redacted);
    }

    #nextSharedPasswordMarker(): string {
        return `__gator_shared_password_configured_v1__:${randomUUID()}`;
    }

    verifySharedPassword(presented: string | undefined): Promise<SharedPasswordVerification> {
        return this.#sharedPasswordAuthority.verify(presented);
    }

    /**
     * False when the Keychain or the data key was unavailable at startup. Saved credentials then
     * stay locked until Gator restarts.
     */
    get secureStorageAvailable(): boolean {
        return this.#vaulting && this.#dataKey !== null;
    }

    get sharedPasswordGeneration(): number {
        return this.#sharedPasswordAuthority.generation;
    }

    sharedPasswordConfigured(): boolean {
        return this.#sharedPasswordAuthority.configured;
    }

    #trackBackgroundMaintenance(task: Promise<void>): void {
        this.#backgroundMaintenance.add(task);
        void task.then(
            () => this.#backgroundMaintenance.delete(task),
            () => this.#backgroundMaintenance.delete(task)
        );
    }

    /**
     * Defer optional cleanup until the caller has received the committed config and can revoke
     * old sockets/download grants. A durable purge marker makes interruption safe; purge itself is
     * inserted into the config write chain so its marker-clear write cannot race a later update.
     */
    #scheduleCommittedPasswordMaintenance(options: {
        submittedPassword?: string;
        discardLegacyItem: boolean;
        purgeRecoverableStorage: boolean;
    }): void {
        if (options.submittedPassword !== undefined || options.discardLegacyItem) {
            const credentialMaintenance = new Promise<void>(resolve => setImmediate(resolve))
                .then(async () => {
                    if (options.submittedPassword !== undefined) {
                        try {
                            await this.#sharedPasswordAuthority.prime(options.submittedPassword);
                        } catch (error) {
                            this.#logger.warn(
                                `shared password verifier cache priming deferred; ${formatSafeErrorMetadata(error)}`
                            );
                        }
                    }
                    if (options.discardLegacyItem) await this.#discardRetiredPasswordLegacyItem();
                })
                .catch(error => {
                    this.#logger.warn(
                        `shared password post-commit cleanup deferred; ${formatSafeErrorMetadata(error)}`
                    );
                });
            this.#trackBackgroundMaintenance(credentialMaintenance);
        }

        if (options.purgeRecoverableStorage) {
            const purgeMaintenance = new Promise<void>(resolve => setImmediate(resolve))
                .then(async () => {
                    const purge = this.#writeChain.then(() => this.#retryPendingPlaintextPurge());
                    this.#writeChain = purge.then(
                        () => undefined,
                        () => undefined
                    );
                    await purge;
                })
                .catch(error => {
                    this.#logger.warn(`shared password post-commit purge deferred; ${formatSafeErrorMetadata(error)}`);
                });
            this.#trackBackgroundMaintenance(purgeMaintenance);
        }
    }

    getConfig(): Config {
        return this.#config;
    }

    async setConfig(patch: ConfigPersistencePatch): Promise<Config> {
        // Run writes one at a time. Each waits for the previous to commit, then reads the latest
        // this.#config — so the keychain awaits in #doSetConfig can't interleave a lost update.
        const task = this.#writeChain.then(() => this.#doSetConfig(patch));
        this.#writeChain = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    }

    async #doSetConfig(patch: ConfigPersistencePatch): Promise<Config> {
        const normalizedPatch: ConfigPersistencePatch = { ...patch };
        for (const { canonical, alias } of SECRET_PATCH_KEY_FAMILIES) {
            const hasCanonical = Object.prototype.hasOwnProperty.call(normalizedPatch, canonical);
            const hasAlias = Object.prototype.hasOwnProperty.call(normalizedPatch, alias);
            if (!hasCanonical && !hasAlias) continue;
            normalizedPatch[canonical] = hasCanonical ? normalizedPatch[canonical] : normalizedPatch[alias];
            // Carry a deletion marker through the full-snapshot write so an inner shallow merge
            // cannot resurrect a stale plaintext alias.
            normalizedPatch[alias] = undefined;
        }
        const merged = parseConfig({ ...this.#config, ...normalizedPatch });
        // Fail safe: a patch that does not name a secret leaf keeps that secret, even if a caller
        // bypassed ConfigService. Only a patch that names the leaf (including an explicit clear)
        // may change or delete it.
        for (const spec of SECRET_SPECS) {
            if (spec.hasOwnPatch(normalizedPatch)) continue;
            const current = spec.read(this.#config);
            if (isNonEmpty(current) && !isNonEmpty(spec.read(merged))) {
                spec.hydrateSerialized(merged, spec.serialize(current));
            }
        }
        const durable: ConfigPersistenceSnapshot = { ...merged };
        // The vault persists a full parsed snapshot through another shallow-merging store. Carry
        // reviewed optional-field deletion markers across that decorator boundary or the inner
        // store can resurrect a retired alias from its cached row even though the vaulted in-memory
        // view removed it.
        for (const key of [
            "socket_port",
            "server_address",
            "config_schema_version",
            "setup_state",
            "tutorialIsDone",
            "tutorial_is_done",
            "cloudflare_ddns_api_token",
            "message_backup_smb_password",
            "enableZrok",
            "enable_zrok",
            "proxyService",
            "proxy_service",
            "autoLockMac",
            "auto_lock_mac",
            "startViaTerminal",
            "start_via_terminal",
            "useCustomCertificate",
            "use_custom_certificate",
            "hideDockIcon",
            "hide_dock_icon",
            "startMinimized",
            "start_minimized",
            "facetimeCalling",
            "facetime_calling",
            "auto_caffeinate",
            "auto_start",
            "auto_start_method",
            "enable_private_api",
            "enable_ft_private_api",
            "encrypt_coms",
            "tunnel_provider",
            "tls_enabled",
            "tls_port",
            "tls_mode",
            "tls_cert_path",
            "tls_key_path",
            "tls_domain",
            "acme_email",
            "acme_staging",
            "cloudflare_ddns_enabled",
            "cloudflare_ddns_record",
            "cloudflare_ddns_zone",
            "cloudflare_ddns_proxied",
            "cloudflare_ddns_interval_seconds",
            "rcs_reconcile_enabled",
            "rcs_discovery_minutes",
            "rcs_enabled",
            "rcs_ping_minutes",
            "open_findmy_on_startup",
            "message_backup_enabled",
            "message_backup_destination_type",
            "message_backup_folder_path",
            "message_backup_smb_url",
            "message_backup_smb_username",
            "message_backup_interval",
            "message_backup_retain_snapshots",
            "persist_logs",
            "error_log_ingestion_enabled"
        ] as const) {
            if (Object.prototype.hasOwnProperty.call(normalizedPatch, key) && normalizedPatch[key] === undefined) {
                durable[key] = undefined;
            }
        }

        const passwordPatched = LEGACY_PASSWORD_SECRET_SPEC.hasOwnPatch(normalizedPatch);
        const dataKey = this.#dataKey;
        if (!this.#vaulting || !dataKey) {
            // Password verifier writes do not need the Keychain. Every recoverable-secret mutation
            // still does, and a mixed patch must remain all-or-nothing.
            const unsafeMutation = SECRET_SPECS.some(
                spec => secretValueChanged(this.#config, merged, spec) || spec.hasOwnPatch(normalizedPatch)
            );
            if (unsafeMutation) {
                throw new SecretStorageUnavailableError();
            }
        }

        let nextSharedPasswordVerifier = this.#sharedPasswordVerifier;
        let submittedPassword: string | undefined;
        if (passwordPatched) {
            if (isNonEmpty(merged.password)) {
                submittedPassword = merged.password;
                try {
                    nextSharedPasswordVerifier = await createSharedPasswordVerifier(submittedPassword);
                } catch (error) {
                    this.#logger.error(
                        `shared password verifier creation failed; result=update-rejected; ${formatSafeErrorMetadata(
                            error
                        )}`
                    );
                    throw new SecretStorageUnavailableError(
                        "The shared password could not be protected safely. No configuration changes were saved; try again.",
                        error
                    );
                }
                merged.password = this.#nextSharedPasswordMarker();
            } else {
                nextSharedPasswordVerifier = null;
                merged.password = "";
            }
            // This marker exists only to make ConfigService observe a committed rotation. The
            // legacy-inclusive redaction below guarantees it never crosses the SQLite boundary.
            durable.password = merged.password;
        }

        // Build the next envelope map as a draft. A failure while encrypting one credential must
        // not delete or replace any previously persisted ciphertext, nor leave a partial in-memory
        // map that a later unrelated config write could accidentally commit.
        const nextEnvelopes = { ...this.#envelopes };
        const redactKeys = new Set<string>();
        let envelopesChanged = false;
        const retireRecoverablePasswordStorage = passwordPatched || this.#sharedPasswordVerifier !== null;
        const recoverablePasswordOnDisk = isNonEmpty(this.#inner.getConfig().password);
        const recoverablePasswordEnvelope = nextEnvelopes[LEGACY_PASSWORD_SECRET_SPEC.key] !== undefined;
        const retiredRecoverablePassword =
            retireRecoverablePasswordStorage && (recoverablePasswordOnDisk || recoverablePasswordEnvelope);
        if (retireRecoverablePasswordStorage) {
            redactKeys.add(LEGACY_PASSWORD_SECRET_SPEC.key);
            if (recoverablePasswordEnvelope) {
                delete nextEnvelopes[LEGACY_PASSWORD_SECRET_SPEC.key];
                envelopesChanged = true;
            }
            if (
                retiredRecoverablePassword &&
                nextEnvelopes[PLAINTEXT_PURGE_PENDING_KEY] !== PLAINTEXT_PURGE_PENDING_VALUE
            ) {
                nextEnvelopes[PLAINTEXT_PURGE_PENDING_KEY] = PLAINTEXT_PURGE_PENDING_VALUE;
                envelopesChanged = true;
            }
        }

        if (!this.#vaulting || !dataKey) {
            if (passwordPatched) {
                await this.#persistRedactedAndSecrets(durable, redactKeys, nextEnvelopes, true, {
                    verifier: nextSharedPasswordVerifier
                });
            } else if (envelopesChanged) {
                await this.#persistRedactedAndSecrets(durable, redactKeys, nextEnvelopes);
            } else if (this.#sharedPasswordVerifier !== null) {
                await this.#persistRedacted(durable, redactKeys);
            } else {
                // A legacy password/envelope with no verifier remains untouched while its Keychain
                // authority is unavailable; an unrelated public update cannot destroy it.
                await this.#inner.setConfig(durable);
            }

            this.#envelopes = nextEnvelopes;
            this.#config = merged;
            if (passwordPatched) {
                this.#sharedPasswordVerifier = nextSharedPasswordVerifier;
                if (nextSharedPasswordVerifier === null) this.#sharedPasswordAuthority.clear();
                else this.#sharedPasswordAuthority.rotate(nextSharedPasswordVerifier);
                this.#unavailableSecrets.delete(LEGACY_PASSWORD_SECRET_SPEC.key);
            }
            this.#scheduleCommittedPasswordMaintenance({
                submittedPassword,
                discardLegacyItem: passwordPatched,
                purgeRecoverableStorage: retiredRecoverablePassword
            });
            return merged;
        }

        const explicitlyMutatedSpecs = SECRET_SPECS.filter(
            spec => spec.hasOwnPatch(normalizedPatch) || secretValueChanged(this.#config, merged, spec)
        );
        for (const spec of SECRET_SPECS) {
            if (this.#unavailableSecrets.has(spec.key)) {
                if (spec.hasOwnPatch(normalizedPatch)) throw new SecretStorageUnavailableError();
                // An unrelated public update must keep both the opaque envelope and the blank
                // config leaf. Treating the blank placeholder as a user-requested clear would
                // destroy recoverable ciphertext after a lost/replaced data key.
                redactKeys.add(spec.key);
                continue;
            }
            const val = spec.read(merged);
            if (isNonEmpty(val)) {
                try {
                    const serialized = spec.serialize(val);
                    // Skip a secret whose value hasn't changed. Every save used to re-vault ALL
                    // every spec regardless of the patch, which is why one failing secret logged
                    // three identical errors on every boot (ConfigService.update calls setConfig
                    // unconditionally, and three components write config during startup).
                    const current = nextEnvelopes[spec.key];
                    if (current && this.#decryptsTo(current, serialized, dataKey)) {
                        redactKeys.add(spec.key);
                        continue;
                    }
                    const envelope = wrap(serialized, dataKey);
                    nextEnvelopes[spec.key] = envelope;
                    if (!secretsEqual(unwrap(envelope, dataKey), serialized)) {
                        throw new Error("envelope round-trip mismatch");
                    }
                    envelopesChanged = true;
                    redactKeys.add(spec.key); // safe to remove from disk now
                } catch (e) {
                    this.#logger.error(
                        `config vault update encryption failed; kind=${reviewedSecretLabel(spec)}; ${formatSafeErrorMetadata(
                            e
                        )}`
                    );
                    throw new SecretStorageUnavailableError(
                        "The credential could not be encrypted securely. No configuration changes were saved; verify Keychain access and try again.",
                        e
                    );
                }
            } else {
                // Cleared → drop the envelope. Strict cleanup below also removes any historical
                // per-secret copy from Gator's own service; the shared legacy service is untouched.
                if (nextEnvelopes[spec.key] !== undefined) {
                    delete nextEnvelopes[spec.key];
                    envelopesChanged = true;
                }
                redactKeys.add(spec.key);
            }
        }

        // This is intentionally before the DB commit. The current envelope remains authoritative
        // if cleanup or the later transaction fails, while a stale Gator-owned per-secret item can
        // no longer resurrect after a successful clear.
        for (const spec of explicitlyMutatedSpecs) await this.#discardLegacyItemStrict(spec);
        if (passwordPatched) {
            await this.#persistRedactedAndSecrets(durable, redactKeys, nextEnvelopes, true, {
                verifier: nextSharedPasswordVerifier
            });
        } else if (envelopesChanged) {
            await this.#persistRedactedAndSecrets(durable, redactKeys, nextEnvelopes);
        } else {
            await this.#persistRedacted(durable, redactKeys);
        }
        // Publish neither in-memory draft until its corresponding durable write succeeds.
        this.#envelopes = nextEnvelopes;
        this.#config = merged;
        if (passwordPatched) {
            this.#sharedPasswordVerifier = nextSharedPasswordVerifier;
            if (nextSharedPasswordVerifier === null) this.#sharedPasswordAuthority.clear();
            else this.#sharedPasswordAuthority.rotate(nextSharedPasswordVerifier);
            this.#unavailableSecrets.delete(LEGACY_PASSWORD_SECRET_SPEC.key);
        }
        this.#scheduleCommittedPasswordMaintenance({
            submittedPassword,
            discardLegacyItem: passwordPatched,
            purgeRecoverableStorage: retiredRecoverablePassword
        });
        return merged;
    }

    /** Whether `envelope` already holds exactly `serialized` (so re-encrypting would be a no-op). */
    #decryptsTo(envelope: string, serialized: string, dataKey: string): boolean {
        try {
            return secretsEqual(unwrap(envelope, dataKey), serialized);
        } catch {
            return false;
        }
    }

    /** Commit ciphertext and its redacted config together; a partial write would lose secrets. */
    async #persistRedactedAndSecrets(
        hydrated: ConfigPersistenceSnapshot,
        redactKeys: Set<string>,
        envelopes: Record<string, string>,
        markKeychainNamespaceEvaluated = false,
        sharedPasswordUpdate?: { verifier: string | null }
    ): Promise<void> {
        const redacted: ConfigPersistenceSnapshot = clone(hydrated);
        for (const spec of LEGACY_SECRET_SPECS) {
            if (redactKeys.has(spec.key)) spec.redact(redacted);
        }
        // A verifier update (including clear) and every write under an existing verifier must keep
        // the non-secret live marker out of the public config row regardless of caller bookkeeping.
        if (this.#sharedPasswordVerifier !== null || sharedPasswordUpdate !== undefined) {
            LEGACY_PASSWORD_SECRET_SPEC.redact(redacted);
        }
        try {
            if (sharedPasswordUpdate) {
                const write = this.#inner.setConfigAndSecretsAndSharedPasswordVerifier;
                if (!write) {
                    throw new SecretStorageUnavailableError(
                        "The configuration store cannot atomically persist the shared-password verifier. Existing stored data was preserved."
                    );
                }
                await write.call(
                    this.#inner,
                    redacted,
                    envelopes,
                    sharedPasswordUpdate.verifier,
                    markKeychainNamespaceEvaluated
                );
            } else {
                const write = markKeychainNamespaceEvaluated
                    ? this.#inner.setConfigAndSecretsAndMarkKeychainNamespaceEvaluated
                    : this.#inner.setConfigAndSecrets;
                if (!write) {
                    throw new SecretStorageUnavailableError(
                        markKeychainNamespaceEvaluated
                            ? "The configuration store cannot atomically finalize the Gator Keychain namespace. Existing stored data was preserved."
                            : "The configuration store cannot atomically persist encrypted credentials. Existing stored data was preserved."
                    );
                }
                await write.call(this.#inner, redacted, envelopes);
            }
        } catch (e) {
            if (e instanceof SecretStorageUnavailableError) throw e;
            throw new SecretStorageUnavailableError(
                "The encrypted credential store could not be updated atomically. Existing stored data was preserved; try again.",
                e
            );
        }
    }

    async listDevices(): Promise<Device[]> {
        const readPersisted = this.#inner.listPersistedDevices;
        if (!readPersisted) return this.#inner.listDevices();
        const records = await readPersisted.call(this.#inner);
        return records.map(record => {
            const device = record.device;
            if (
                device.provider !== "fcm" ||
                typeof record.pushEncryptionKeyEnvelope !== "string" ||
                record.pushEncryptionKeyEnvelope.length > DEVICE_PUSH_KEY_ENVELOPE_MAX_BYTES ||
                Buffer.byteLength(record.pushEncryptionKeyEnvelope, "utf8") > DEVICE_PUSH_KEY_ENVELOPE_MAX_BYTES
            ) {
                return device;
            }
            try {
                const pushEncryption = parseSerializedFcmPushEncryptionKeyMaterial(
                    this.secretEnvelopeVault.open(record.pushEncryptionKeyEnvelope)
                );
                return pushEncryption !== null
                    ? {
                          ...device,
                          pushEncryptionKey: pushEncryption.key,
                          pushEncryptionType: pushEncryption.type
                      }
                    : device;
            } catch {
                // Startup inventory already reports an unavailable/mismatched shared key. Delivery
                // must degrade to metadata-only while preserving the opaque row for later recovery.
                return device;
            }
        });
    }

    async upsertDevice(device: Device): Promise<void> {
        const writePersisted = this.#inner.upsertDeviceWithPushEncryptionKeyEnvelope;
        if (device.provider !== "fcm" || device.pushEncryptionKey === undefined) {
            if (writePersisted) {
                await writePersisted.call(this.#inner, device);
                return;
            }
            await this.#inner.upsertDevice(device);
            return;
        }
        if (!isCanonicalFcmPushEncryptionKey(device.pushEncryptionKey)) {
            throw new SecretStorageUnavailableError(
                "The device push-encryption key is invalid. No device changes were saved."
            );
        }
        if (!writePersisted) {
            throw new SecretStorageUnavailableError(
                "The configuration store cannot persist device push encryption securely. No device changes were saved."
            );
        }
        const envelope = this.secretEnvelopeVault.seal(
            serializeFcmPushEncryptionKey(device.pushEncryptionKey, device.pushEncryptionType ?? FCM_ENCRYPTION_TYPE)
        );
        await writePersisted.call(this.#inner, withoutPushEncryptionKey(device), envelope);
    }

    removeDevice(id: string): Promise<void> {
        return this.#inner.removeDevice(id);
    }

    removeDeviceIfDeliveryTargetMatches(expected: Device): Promise<boolean> {
        // Delivery identity is persisted independently of encrypted payload keys; do not decrypt
        // or split the underlying store's atomic comparison and deletion.
        return this.#inner.removeDeviceIfDeliveryTargetMatches(expected);
    }

    purgeDevices(): Promise<number> {
        return this.#inner.purgeDevices();
    }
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
