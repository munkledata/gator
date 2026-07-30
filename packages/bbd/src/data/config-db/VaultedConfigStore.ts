import { type Config, parseConfig } from "../../config/configSchema";
import type { Logger } from "../../core/logger";
import type { Device } from "../../notifications/types";
import type { ConfigStore } from "./ConfigStore";
import type { SecretStore } from "./SecretStore";
import { generateDataKey, secretsEqual, unwrap, wrap } from "./secretEnvelope";

/** Keychain account holding the AES data key. The only item this store keeps in the Keychain. */
const DATA_KEY_ACCOUNT = "__bbd_secrets_data_key__";

/**
 * A long-lived credential that must NOT sit in the plaintext config DB (audit F18).
 *
 * Storage model (changed 2026-07-30): the Keychain holds ONE 32-byte AES data key, and each
 * secret is AES-GCM ciphertext in the inner store's `secrets` row — "the keychain holds the key,
 * the database holds the locked box". Previously each secret went into the Keychain directly,
 * which silently truncated anything over 96 bytes (`security` reads via getpass(3)); the ~1.7 KB
 * FCM service-account key therefore never vaulted and stayed in plaintext. Each secret is still
 * redacted from the on-disk config blob and re-hydrated into the in-memory config, so every
 * consumer (FCM provider, Cloudflare DDNS, zrok tunnel, Web Push) reads it transparently.
 */
interface SecretSpec {
    /** Stable id for logs / per-path bookkeeping. */
    key: string;
    /** Keychain account name. */
    account: string;
    /** Dot path into the Config object. */
    path: string[];
    /** Config value -> opaque stored string. */
    serialize(v: unknown): string;
    /** Stored string -> config value. */
    deserialize(s: string): unknown;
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

const asString = (v: unknown): string => (typeof v === "string" ? v : String(v));

const SECRET_SPECS: readonly SecretSpec[] = [
    {
        key: "fcm.serviceAccount",
        account: "notifications.fcm.serviceAccount",
        path: ["notifications", "fcm", "serviceAccount"],
        // The service account is usually a parsed object (sometimes a raw JSON string).
        serialize: v => (typeof v === "string" ? v : JSON.stringify(v)),
        deserialize: s => {
            try {
                return JSON.parse(s);
            } catch {
                return s;
            }
        },
        // A service account is a JSON object. A truncated legacy keychain value cannot parse, so
        // this rejects exactly the corruption the old 96-byte ceiling produced. On prod the stored
        // fragment cut off mid-`client_email`, and without this check migrating it would have
        // replaced the real 1.7KB key with 96 bytes of nothing.
        isPlausible: s => {
            try {
                const parsed: unknown = JSON.parse(s);
                return !!parsed && typeof parsed === "object" && "private_key" in (parsed as object);
            } catch {
                return false;
            }
        }
    },
    {
        key: "fcm.oauthClientSecret",
        account: "notifications.fcm.oauthClientSecret",
        path: ["notifications", "fcm", "oauthClientSecret"],
        serialize: asString,
        deserialize: s => s
    },
    {
        key: "webpush.vapidPrivateKey",
        account: "notifications.webpush.vapidPrivateKey",
        path: ["notifications", "webpush", "vapidPrivateKey"],
        serialize: asString,
        deserialize: s => s
    },
    {
        key: "cloudflareDdnsApiToken",
        account: "cloudflareDdnsApiToken",
        path: ["cloudflareDdnsApiToken"],
        serialize: asString,
        deserialize: s => s
    },
    {
        key: "messageBackupSmbPassword",
        account: "messageBackupSmbPassword",
        path: ["messageBackupSmbPassword"],
        serialize: asString,
        deserialize: s => s
    },
    {
        // zrok token lives in the .passthrough() surface (not the typed core) — keyed snake_case.
        key: "zrok_token",
        account: "zrok_token",
        path: ["zrok_token"],
        serialize: asString,
        deserialize: s => s
    }
];

function getPath(obj: unknown, path: string[]): unknown {
    let cur: unknown = obj;
    for (const k of path) {
        if (cur == null || typeof cur !== "object") return undefined;
        cur = (cur as Record<string, unknown>)[k];
    }
    return cur;
}

/** Set a leaf (creating intermediate objects). `undefined` keeps the key but blanks the value
 *  so JSON.stringify drops it — used to redact a secret from the persisted blob. */
function setPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
    let cur = obj;
    for (let i = 0; i < path.length - 1; i++) {
        const k = path[i] as string;
        if (cur[k] == null || typeof cur[k] !== "object") cur[k] = {};
        cur = cur[k] as Record<string, unknown>;
    }
    cur[path[path.length - 1] as string] = value;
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
 * A {@link ConfigStore} decorator that keeps long-lived credentials in a {@link SecretStore}
 * (the macOS Keychain) instead of the plaintext config DB (audit F18).
 *
 * Invariants:
 *  - `getConfig()` always returns a FULLY-hydrated config (secrets present in memory), so no
 *    consumer changes — only the on-disk representation is redacted.
 *  - A secret is redacted from disk ONLY after it is confirmed stored+readable in the secret
 *    store (verify-before-redact), so a keychain failure can never lose a credential.
 *  - If the secret store is unavailable (non-macOS, locked, error), it degrades to the inner
 *    store's plaintext behavior and logs once — never crashes.
 */
export class VaultedConfigStore implements ConfigStore {
    readonly #inner: ConfigStore;
    readonly #secrets: SecretStore;
    readonly #logger: Logger;
    #config!: Config;
    #vaulting = false;
    /**
     * The AES-256 data key, base64. The Keychain holds ONLY this (44 chars, well inside its
     * 96-byte ceiling); every real secret is AES-GCM ciphertext in the inner store's `secrets`
     * row. See `secretEnvelope.ts` for why.
     */
    #dataKey: string | null = null;
    /** `{ [SecretSpec.key]: envelope }`, mirrored from the inner store. */
    #envelopes: Record<string, string> = {};
    // Serializes setConfig so the keychain awaits can't interleave two read-modify-write cycles
    // into a lost update (audit F18 review).
    #writeChain: Promise<unknown> = Promise.resolve();

    private constructor(inner: ConfigStore, secrets: SecretStore, logger: Logger) {
        this.#inner = inner;
        this.#secrets = secrets;
        this.#logger = logger;
    }

    /** Build the store and run the one-time migration / hydration. */
    static async create(inner: ConfigStore, secrets: SecretStore, logger: Logger): Promise<VaultedConfigStore> {
        const store = new VaultedConfigStore(inner, secrets, logger);
        await store.#init();
        return store;
    }

    async #init(): Promise<void> {
        const disk = this.#inner.getConfig();
        this.#config = clone(disk);

        let available = false;
        try {
            available = await this.#secrets.available();
        } catch (e) {
            this.#logger.error("[config] secret store availability check failed", e);
        }
        if (!available) {
            this.#vaulting = false;
            // If disk secrets are already blank, they were likely vaulted by a prior run and are
            // now UNREADABLE (locked/inaccessible keychain) rather than simply unset — say so
            // loudly so an operator isn't left with a silently half-broken server.
            const maybeVaultedButUnreadable = SECRET_SPECS.some(s => !isNonEmpty(getPath(disk, s.path)));
            this.#logger.warn(
                maybeVaultedButUnreadable
                    ? "[config] secret store unavailable — any vaulted cloud credentials (FCM/Cloudflare/zrok/VAPID) cannot be loaded; push/DDNS/tunnel may not work until the login keychain is unlocked/accessible (audit F18)"
                    : "[config] secret store unavailable — credentials remain in the plaintext config DB (audit F18 inactive on this host)"
            );
            return;
        }
        // Load or mint the single data key. Everything else is ciphertext in the inner store, so
        // this is the ONLY keychain item — and at 44 base64 chars it is one of the few things the
        // CLI can actually hold.
        try {
            this.#dataKey = await this.#loadOrCreateDataKey();
        } catch (e) {
            this.#vaulting = false;
            this.#logger.error(
                "[config] could not obtain the secrets data key — credentials remain in the plaintext config DB",
                e
            );
            return;
        }
        this.#envelopes = this.#inner.getSecretsBlob?.() ?? {};
        this.#vaulting = true;

        // Process each secret independently and CONCURRENTLY (each may do an isolated keychain
        // round-trip for the legacy migration; serial spawns add ~5x boot latency). Each returns
        // its key if it should be redacted from disk. setPath into this.#config is synchronous,
        // so no cross-spec races.
        const results = await Promise.all(SECRET_SPECS.map(spec => this.#initSpec(disk, spec)));
        const redactKeys = new Set<string>(results.filter((k): k is string => k != null));
        // One write for every envelope produced above.
        if (redactKeys.size > 0) await this.#inner.setSecretsBlob?.(this.#envelopes);

        if (redactKeys.size > 0) {
            await this.#persistRedacted(this.#config, redactKeys);
            // Purge the just-overwritten plaintext bytes from the DB file (SQLite leaves them in
            // freelist pages otherwise) — one-time, only after a real migration.
            try {
                await this.#inner.compact?.();
            } catch (e) {
                this.#logger.error("[config] post-migration compaction failed (secrets are vaulted+redacted; old bytes may persist until next vacuum)", e);
            }
            this.#logger.info(
                `[config] encrypted ${redactKeys.size} credential(s) under the Keychain-held data key and redacted their plaintext from config.db (audit F18)`
            );
        }
    }

    /** Migrate-or-hydrate one secret during init. Returns its key if it must be redacted from disk
     *  (i.e. it is now safely in the keychain), else null. Mutates this.#config to hold the value. */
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
                `[config] could not remove the unverified ${spec.account} keychain item; ` +
                    `do NOT clear its plaintext from the config DB until this is resolved`,
                e
            );
        }
    }

    /**
     * Fetch the data key from the Keychain, minting and storing one on first run.
     *
     * Verified by round-trip like any other write. If the key is ever lost, every envelope becomes
     * undecryptable — so this must be the one thing we are strict about.
     */
    async #loadOrCreateDataKey(): Promise<string> {
        const existing = await this.#secrets.get(DATA_KEY_ACCOUNT);
        if (existing != null && existing.length > 0) return existing;
        const fresh = generateDataKey();
        await this.#secrets.set(DATA_KEY_ACCOUNT, fresh);
        const readback = await this.#secrets.get(DATA_KEY_ACCOUNT);
        if (readback !== fresh) throw new Error("data key readback mismatch");
        this.#logger.info("[config] created a new secrets data key in the macOS Keychain");
        return fresh;
    }

    /** Encrypt + record an envelope in memory. Caller persists the blob. */
    #putEnvelope(spec: SecretSpec, serialized: string): void {
        this.#envelopes[spec.key] = wrap(serialized, this.#dataKey!);
    }

    async #initSpec(disk: Config, spec: SecretSpec): Promise<string | null> {
        const diskVal = getPath(disk, spec.path);
        if (isNonEmpty(diskVal)) {
            // Plaintext on disk → encrypt, verify it decrypts back, then mark for redaction.
            try {
                const serialized = spec.serialize(diskVal);
                this.#putEnvelope(spec, serialized);
                // Verify-before-redact, unchanged in spirit: never blank disk until we have proven
                // we can get the value back. Now a pure in-process check rather than a keychain
                // round-trip, so it cannot be defeated by a silently-truncating backend.
                if (!secretsEqual(unwrap(this.#envelopes[spec.key]!, this.#dataKey!), serialized)) {
                    throw new Error("envelope round-trip mismatch");
                }
                setPath(this.#config as unknown as Record<string, unknown>, spec.path, spec.deserialize(serialized));
                // The plaintext is now safe in an envelope; drop any legacy keychain item for this
                // secret, including the truncated fragments the old code left behind.
                await this.#discardLegacyItem(spec);
                return spec.key;
            } catch (e) {
                this.#logger.error(`[config] could not encrypt ${spec.account}; leaving it in the config DB`, e);
                delete this.#envelopes[spec.key];
                await this.#discardUnverifiedSecret(spec);
                return null; // plaintext preserved on disk + in memory — no loss
            }
        }

        // Disk blank → prefer an envelope from a previous run.
        const envelope = this.#envelopes[spec.key];
        if (envelope) {
            try {
                setPath(this.#config as unknown as Record<string, unknown>, spec.path, spec.deserialize(unwrap(envelope, this.#dataKey!)));
            } catch (e) {
                // Do NOT delete or overwrite: a lost/rotated data key must degrade to "credential
                // unavailable this run", never to "credential destroyed".
                this.#logger.error(
                    `[config] could not decrypt ${spec.account} (its credential is unavailable this run; the stored ciphertext has been left untouched)`,
                    e
                );
            }
            return null;
        }

        // No envelope → migrate from the LEGACY keychain layout written by older builds.
        try {
            const stored = await this.#secrets.get(spec.account);
            if (stored != null && stored.length > 0) {
                const plausible = spec.isPlausible ? spec.isPlausible(stored) : true;
                if (!plausible) {
                    // Almost certainly a value truncated by the old 96-byte keychain ceiling.
                    // Refusing it is the whole point — hydrating a fragment would let the next
                    // save encrypt and persist the fragment as if it were the real credential.
                    this.#logger.error(
                        `[config] the legacy keychain item for ${spec.account} is not a valid secret (very likely truncated by the macOS 96-byte limit) — ignoring and removing it; re-enter this credential in the dashboard`
                    );
                    await this.#discardLegacyItem(spec);
                    return null;
                }
                this.#putEnvelope(spec, stored);
                setPath(this.#config as unknown as Record<string, unknown>, spec.path, spec.deserialize(stored));
                await this.#discardLegacyItem(spec);
                this.#logger.info(`[config] migrated ${spec.account} from the keychain to an encrypted envelope`);
                return spec.key;
            }
        } catch (e) {
            this.#logger.error(`[config] could not read ${spec.account} from the keychain (its credential is unavailable this run)`, e);
        }
        return null;
    }

    /** Drop a legacy per-secret keychain item once its value lives in an envelope. Best-effort. */
    async #discardLegacyItem(spec: SecretSpec): Promise<void> {
        try {
            await this.#secrets.delete(spec.account);
        } catch {
            /* leaving a stale item is harmless — envelopes take priority on every later boot */
        }
    }

    /** Persist a copy of `hydrated` with the `redactKeys` secret leaves blanked (others kept). */
    async #persistRedacted(hydrated: Config, redactKeys: Set<string>): Promise<void> {
        const redacted = clone(hydrated) as unknown as Record<string, unknown>;
        for (const spec of SECRET_SPECS) {
            if (redactKeys.has(spec.key)) setPath(redacted, spec.path, undefined);
        }
        // `redacted` is the FULL config (every top-level key present), so the inner store's
        // shallow-merge persists exactly this — secrets blanked, everything else preserved.
        await this.#inner.setConfig(redacted as Partial<Config>);
    }

    getConfig(): Config {
        return this.#config;
    }

    async setConfig(patch: Partial<Config>): Promise<Config> {
        // Run writes one at a time. Each waits for the previous to commit, then reads the latest
        // this.#config — so the keychain awaits in #doSetConfig can't interleave a lost update.
        const task = this.#writeChain.then(() => this.#doSetConfig(patch));
        this.#writeChain = task.then(
            () => undefined,
            () => undefined
        );
        return task;
    }

    async #doSetConfig(patch: Partial<Config>): Promise<Config> {
        const merged = parseConfig({ ...this.#config, ...patch });

        if (!this.#vaulting) {
            this.#config = merged;
            await this.#inner.setConfig(merged);
            return merged;
        }

        const redactKeys = new Set<string>();
        let envelopesChanged = false;
        for (const spec of SECRET_SPECS) {
            const val = getPath(merged, spec.path);
            if (isNonEmpty(val)) {
                try {
                    const serialized = spec.serialize(val);
                    // Skip a secret whose value hasn't changed. Every save used to re-vault ALL
                    // six specs regardless of the patch, which is why one failing secret logged
                    // three identical errors on every boot (ConfigService.update calls setConfig
                    // unconditionally, and three components write config during startup).
                    const current = this.#envelopes[spec.key];
                    if (current && this.#decryptsTo(current, serialized)) {
                        redactKeys.add(spec.key);
                        continue;
                    }
                    this.#putEnvelope(spec, serialized);
                    if (!secretsEqual(unwrap(this.#envelopes[spec.key]!, this.#dataKey!), serialized)) {
                        throw new Error("envelope round-trip mismatch");
                    }
                    envelopesChanged = true;
                    redactKeys.add(spec.key); // safe to remove from disk now
                } catch (e) {
                    this.#logger.error(`[config] could not encrypt ${spec.account} on save; it will be written to the config DB`, e);
                    delete this.#envelopes[spec.key];
                    envelopesChanged = true;
                    await this.#discardUnverifiedSecret(spec);
                    // Not added to redactKeys → its plaintext value persists to disk. No loss.
                }
            } else {
                // Cleared → drop the envelope, and also clear any legacy keychain item so a
                // stale one can't resurrect the old secret on the next boot's hydrate.
                if (this.#envelopes[spec.key] !== undefined) {
                    delete this.#envelopes[spec.key];
                    envelopesChanged = true;
                }
                await this.#discardLegacyItem(spec);
                redactKeys.add(spec.key);
            }
        }

        if (envelopesChanged) await this.#inner.setSecretsBlob?.(this.#envelopes);
        this.#config = merged;
        await this.#persistRedacted(merged, redactKeys);
        return merged;
    }

    /** Whether `envelope` already holds exactly `serialized` (so re-encrypting would be a no-op). */
    #decryptsTo(envelope: string, serialized: string): boolean {
        try {
            return secretsEqual(unwrap(envelope, this.#dataKey!), serialized);
        } catch {
            return false;
        }
    }

    listDevices(): Promise<Device[]> {
        return this.#inner.listDevices();
    }

    upsertDevice(device: Device): Promise<void> {
        return this.#inner.upsertDevice(device);
    }

    removeDevice(id: string): Promise<void> {
        return this.#inner.removeDevice(id);
    }
}
