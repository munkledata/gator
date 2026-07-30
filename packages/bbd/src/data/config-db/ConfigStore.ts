import { type Config, DEFAULT_CONFIG, parseConfig } from "../../config/configSchema";
import type { Device } from "../../notifications/types";

/**
 * Persistence boundary for the writable config DB. Implementations: the production
 * {@link DrizzleConfigStore} (better-sqlite3) and {@link InMemoryConfigStore}
 * (tests / headless). Callers depend on this interface, never on Drizzle directly.
 */
export interface ConfigStore {
    /** The current, fully-parsed config (all defaults applied). */
    getConfig(): Config;
    /** Shallow-merge a patch over the top-level config, re-validate, persist, return it. */
    setConfig(patch: Partial<Config>): Promise<Config>;
    /**
     * Optional: physically reclaim/rewrite the backing store (checkpoint WAL + VACUUM) so bytes
     * from a just-overwritten value don't linger in freelist pages. Called once after a
     * credential-redacting migration (audit F18) to purge the old plaintext secret from disk.
     */
    compact?(): Promise<void>;
    /**
     * Read the encrypted-secrets map: `{ [SecretSpec.key]: envelope }`, `{}` when absent.
     *
     * Kept in its OWN row, deliberately outside the config object. Secrets stored here are
     * ciphertext (see `secretEnvelope.ts`), but keeping them off `Config` means the config schema
     * is untouched, `sanitizeConfig` needs no new entry, and no read path — `GET /config`, admin
     * `get-config`, the `config-update` broadcast — can ever serialize them by accident. The
     * secret's own path stays blanked from the config blob exactly as before.
     */
    getSecretsBlob?(): Record<string, string>;
    /** Replace the encrypted-secrets map wholesale. */
    setSecretsBlob?(blob: Record<string, string>): Promise<void>;
    listDevices(): Promise<Device[]>;
    upsertDevice(device: Device): Promise<void>;
    removeDevice(id: string): Promise<void>;
}

/** In-memory store for tests and headless/no-DB contexts. */
export class InMemoryConfigStore implements ConfigStore {
    #config: Config;
    #secrets: Record<string, string> = {};
    readonly #devices = new Map<string, Device>();

    constructor(initial?: unknown) {
        this.#config = initial === undefined ? DEFAULT_CONFIG : parseConfig(initial);
    }

    getConfig(): Config {
        return this.#config;
    }

    async setConfig(patch: Partial<Config>): Promise<Config> {
        this.#config = parseConfig({ ...this.#config, ...patch });
        return this.#config;
    }

    getSecretsBlob(): Record<string, string> {
        return { ...this.#secrets };
    }

    async setSecretsBlob(blob: Record<string, string>): Promise<void> {
        this.#secrets = { ...blob };
    }

    async listDevices(): Promise<Device[]> {
        return [...this.#devices.values()];
    }

    async upsertDevice(device: Device): Promise<void> {
        this.#devices.set(device.id, device);
    }

    async removeDevice(id: string): Promise<void> {
        this.#devices.delete(id);
    }
}
