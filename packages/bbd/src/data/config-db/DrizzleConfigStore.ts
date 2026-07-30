import fs from "node:fs";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { configTable, devicesTable } from "./tables";
import { type Config, DEFAULT_CONFIG, parseConfig } from "../../config/configSchema";
import type { ConfigStore } from "./ConfigStore";
import type { Device } from "../../notifications/types";

const CONFIG_KEY = "config";
/** Row holding the AES-GCM-encrypted secrets map, deliberately separate from the config blob. */
const SECRETS_KEY = "secrets";

/**
 * The production config store, backed by better-sqlite3 via Drizzle.
 *
 * Typecheck-verified here; running it needs the native better-sqlite3 addon (the
 * unit tests use {@link InMemoryConfigStore} instead). The whole config blob lives
 * in one row; devices are individual rows with a provider discriminator.
 */
export class DrizzleConfigStore implements ConfigStore {
    readonly #db: BetterSQLite3Database;
    readonly #sqlite: Database.Database;
    readonly #dbPath: string;
    #config: Config;

    constructor(dbPath: string) {
        this.#dbPath = dbPath;
        const sqlite = new Database(dbPath);
        this.#sqlite = sqlite;
        sqlite.pragma("journal_mode = WAL");

        // Restrict the DB (and its WAL sidecars, created by the pragma above) to the owner —
        // otherwise it lands world/group-readable under the process umask (audit S8).
        //
        // Audit F18: the long-lived CLOUD credentials (FCM service-account private_key, OAuth
        // client secret, Cloudflare DDNS token, zrok token, VAPID private key) are now moved out
        // of this plaintext blob into the macOS Keychain by VaultedConfigStore (which wraps this
        // store) — encrypted at rest and gated by the login keychain. This 0600 chmod remains as
        // defense-in-depth for the residual that stays here (the server `password`, plus any
        // secret that failed to vault, e.g. on a non-macOS host where VaultedConfigStore degrades
        // to plaintext). NOTE: file permissions are NOT at-rest encryption — the userData
        // directory SHOULD still be excluded from Time Machine / iCloud backups (a backup would
        // carry the `password` and any non-vaulted residual off-machine).
        for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
            try {
                fs.chmodSync(f, 0o600);
            } catch {
                /* sidecar may not exist yet on a brand-new DB — recreated owner-only on write */
            }
        }

        // A `config`/`devices` table left over from the legacy server (or an older bbd)
        // can have an incompatible schema — e.g. the legacy `config` table has no `key`
        // column — which makes every query throw ("no such column: key") and crashes the
        // daemon on boot. bbd never wrote to those tables, but rather than DROP them (which
        // silently destroys a user's old data on upgrade), RENAME the incompatible table to
        // a one-time backup so the rows survive for manual recovery; CREATE TABLE IF NOT
        // EXISTS then recreates a clean one. Table/column names here are compile-time
        // literals (never request data), so the interpolation is injection-free.
        const backupIfIncompatible = (table: string, requiredCol: string): void => {
            const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
            if (cols.length === 0 || cols.some(c => c.name === requiredCol)) return; // absent or already compatible
            const backup = `${table}_legacy_backup`;
            const exists = sqlite
                .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
                .get(backup);
            if (exists) {
                // Original legacy data was already preserved on a prior boot; this is a
                // newer incompatible copy we can safely discard without losing the backup.
                sqlite.exec(`DROP TABLE ${table}`);
            } else {
                sqlite.exec(`ALTER TABLE ${table} RENAME TO ${backup}`);
            }
        };
        backupIfIncompatible("config", "key");
        backupIfIncompatible("devices", "provider");

        sqlite.exec(
            `CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS devices (
                 id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL,
                 registration TEXT NOT NULL, created_at INTEGER NOT NULL, last_active_at INTEGER
             );`
        );
        this.#db = drizzle(sqlite);
        this.#config = this.#load();
    }

    #load(): Config {
        const row = this.#db.select().from(configTable).where(eq(configTable.key, CONFIG_KEY)).get();
        if (!row) return DEFAULT_CONFIG;
        return parseConfig(JSON.parse(row.value));
    }

    getConfig(): Config {
        return this.#config;
    }

    async setConfig(patch: Partial<Config>): Promise<Config> {
        const merged = parseConfig({ ...this.#config, ...patch });
        const value = JSON.stringify(merged);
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
        const row = this.#db.select().from(configTable).where(eq(configTable.key, SECRETS_KEY)).get();
        if (!row) return {};
        try {
            const parsed: unknown = JSON.parse(row.value);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
            // Keep only string values; a malformed row must degrade to "no secrets stored",
            // never throw on the boot path.
            return Object.fromEntries(
                Object.entries(parsed as Record<string, unknown>).filter(
                    (e): e is [string, string] => typeof e[1] === "string"
                )
            );
        } catch {
            return {};
        }
    }

    async setSecretsBlob(blob: Record<string, string>): Promise<void> {
        const value = JSON.stringify(blob);
        this.#db
            .insert(configTable)
            .values({ key: SECRETS_KEY, value })
            .onConflictDoUpdate({ target: configTable.key, set: { value } })
            .run();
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
        this.#sqlite.pragma("wal_checkpoint(TRUNCATE)");
        this.#sqlite.exec("VACUUM");
        this.#sqlite.pragma("wal_checkpoint(TRUNCATE)");
        for (const f of [this.#dbPath, `${this.#dbPath}-wal`, `${this.#dbPath}-shm`]) {
            try {
                fs.chmodSync(f, 0o600);
            } catch {
                /* sidecar may not exist */
            }
        }
    }

    async listDevices(): Promise<Device[]> {
        // Skip rows whose provider is no longer supported (e.g. a stale "unifiedpush"
        // row from an earlier build) instead of throwing and breaking the whole list.
        return this.#db
            .select()
            .from(devicesTable)
            .all()
            .map(rowToDevice)
            .filter((d): d is Device => d !== null);
    }

    async upsertDevice(device: Device): Promise<void> {
        const row = {
            id: device.id,
            name: device.name,
            provider: device.provider,
            registration: registrationJson(device),
            createdAt: device.createdAt,
            lastActiveAt: device.lastActiveAt ?? null
        };
        this.#db
            .insert(devicesTable)
            .values(row)
            .onConflictDoUpdate({ target: devicesTable.id, set: row })
            .run();
    }

    async removeDevice(id: string): Promise<void> {
        this.#db.delete(devicesTable).where(eq(devicesTable.id, id)).run();
    }
}

function registrationJson(device: Device): string {
    switch (device.provider) {
        case "fcm":
            return JSON.stringify({ token: device.token });
        case "webpush":
            return JSON.stringify({ subscription: device.subscription });
    }
}

function rowToDevice(row: typeof devicesTable.$inferSelect): Device | null {
    const reg = JSON.parse(row.registration);
    const base = { id: row.id, name: row.name, createdAt: row.createdAt, lastActiveAt: row.lastActiveAt ?? undefined };
    switch (row.provider) {
        case "fcm":
            return { ...base, provider: "fcm", token: reg.token };
        case "webpush":
            return { ...base, provider: "webpush", subscription: reg.subscription };
        default:
            // Unknown/legacy provider (e.g. a stale "unifiedpush" row) — skip it.
            return null;
    }
}
