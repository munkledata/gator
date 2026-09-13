import Database from "better-sqlite3";
import { drizzle as createDrizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { HealthStatus } from "../../core/lifecycle";
import { openOwnerOnlySqlite, type OwnerOnlySqliteHandle } from "./ownerOnlySqlite";
import {
    LEGACY_BACKUP_PURGE_PENDING_KEY,
    migrateApplicationDatabase,
    verifyApplicationDatabaseSchema
} from "./applicationDatabaseMigrations";

const WAL_SETUP_MAX_ATTEMPTS = 20;
const WAL_SETUP_BUSY_TIMEOUT_MS = 100;
const WAL_SETUP_RETRY_DELAY_MS = 10;
const NORMAL_BUSY_TIMEOUT_MS = 5_000;
const WAL_SETUP_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const RETRYABLE_SQLITE_BUSY_CODES = new Set([
    "SQLITE_BUSY",
    "SQLITE_BUSY_RECOVERY",
    "SQLITE_BUSY_SNAPSHOT",
    "SQLITE_BUSY_TIMEOUT"
]);

function isRetryableSqliteBusy(error: unknown): error is Database.SqliteError {
    return error instanceof Database.SqliteError && RETRYABLE_SQLITE_BUSY_CODES.has(error.code);
}

function enableWalMode(sqlite: Database.Database): void {
    // SQLite may bypass its ordinary busy handler when concurrent fresh connections are all
    // promoting read locks while changing the persistent journal mode. Keep each native wait short,
    // then release the failed statement and retry so the connection holding the write lock can win.
    sqlite.pragma(`busy_timeout = ${WAL_SETUP_BUSY_TIMEOUT_MS}`);
    for (let attempt = 1; attempt <= WAL_SETUP_MAX_ATTEMPTS; attempt += 1) {
        let mode: unknown;
        try {
            mode = sqlite.pragma("journal_mode = WAL", { simple: true });
        } catch (error) {
            if (!isRetryableSqliteBusy(error) || attempt === WAL_SETUP_MAX_ATTEMPTS) throw error;
            Atomics.wait(WAL_SETUP_RETRY_SIGNAL, 0, 0, WAL_SETUP_RETRY_DELAY_MS);
            continue;
        }

        if (mode !== "wal") throw new Error("application database did not enter WAL mode");
        // This is a newly opened better-sqlite3 connection, whose normal configured timeout is five
        // seconds. A failed setup is closed by the constructor; only a usable connection reaches
        // migrations with the ordinary timeout restored.
        sqlite.pragma(`busy_timeout = ${NORMAL_BUSY_TIMEOUT_MS}`);
        return;
    }
}

function checkpointAndTruncateWal(sqlite: Database.Database): void {
    const rows = sqlite.pragma("wal_checkpoint(TRUNCATE)");
    if (
        !Array.isArray(rows) ||
        rows.length !== 1 ||
        typeof rows[0] !== "object" ||
        rows[0] === null ||
        !("busy" in rows[0]) ||
        rows[0].busy !== 0
    ) {
        throw new Error("application database WAL checkpoint did not complete without contention");
    }
}

export type ApplicationDrizzleDatabase = BetterSQLite3Database;

/**
 * The narrow shared capability passed to config.db stores. Consumers can query and compact the
 * database, but the ApplicationDatabase owner retains close/start/stop lifecycle authority.
 */
export interface ApplicationDatabaseConnection {
    readonly sqlite: Database.Database;
    readonly drizzle: ApplicationDrizzleDatabase;
    compact(): void;
}

/**
 * The single lifecycle owner for the writable application database (config.db).
 *
 * The composition root injects its narrow connection capability into every config.db store. Those
 * stores share the exposed SQLite and Drizzle handles, while only this supervised owner closes them.
 */
export class ApplicationDatabase implements ApplicationDatabaseConnection {
    readonly name = "application-database";
    readonly sqlite: Database.Database;
    readonly drizzle: ApplicationDrizzleDatabase;
    readonly #storage: OwnerOnlySqliteHandle;
    #closed = false;

    constructor(dbPath: string) {
        const storage = openOwnerOnlySqlite(dbPath);
        this.#storage = storage;
        this.sqlite = storage.sqlite;

        try {
            enableWalMode(this.sqlite);
            migrateApplicationDatabase(this.sqlite);
            if (
                this.sqlite.prepare("SELECT 1 FROM config WHERE key = ?").get(LEGACY_BACKUP_PURGE_PENDING_KEY) !==
                undefined
            ) {
                this.compact();
                this.sqlite.prepare("DELETE FROM config WHERE key = ?").run(LEGACY_BACKUP_PURGE_PENDING_KEY);
                if (
                    this.sqlite.prepare("SELECT 1 FROM config WHERE key = ?").get(
                        LEGACY_BACKUP_PURGE_PENDING_KEY
                    ) !== undefined
                ) {
                    throw new Error("application database legacy backup purge marker was not deleted");
                }
            }
            storage.verify();
            this.drizzle = createDrizzle(this.sqlite);
        } catch (error) {
            try {
                storage.close();
            } catch {
                // Preserve the migration/security error that made construction fail.
            }
            throw error;
        }
    }

    get connection(): ApplicationDatabaseConnection {
        return this;
    }

    /** The handle is opened eagerly so config can compose the app; start validates it for Supervisor. */
    start(): void {
        this.verify();
    }

    /** Report only live handle ownership; startup remains authority for schema and file checks. */
    health(): HealthStatus {
        const open = !this.#closed && this.sqlite.open;
        return open
            ? {
                  ok: true,
                  detail: "application database is open",
                  classification: { state: "healthy", requirement: "required" }
              }
            : {
                  ok: false,
                  detail: "application database is closed",
                  classification: { state: "unhealthy", requirement: "required" }
              };
    }

    /** Re-check both schema integrity and the owner-only database/companion identities. */
    verify(): void {
        if (this.#closed) throw new Error("application database is closed");
        verifyApplicationDatabaseSchema(this.sqlite);
        this.#storage.verify();
    }

    /**
     * Physically purge overwritten secret bytes from both the main file and WAL. The second
     * checkpoint is required because VACUUM writes its rebuilt pages through WAL mode.
     */
    compact(): void {
        if (this.#closed) throw new Error("application database is closed");
        checkpointAndTruncateWal(this.sqlite);
        this.sqlite.exec("VACUUM");
        checkpointAndTruncateWal(this.sqlite);
        this.#storage.verify();
    }

    /** Close the shared connection once; repeated shutdown signals are harmless. */
    close(): void {
        if (this.#closed) return;
        this.#storage.close();
        this.#closed = true;
    }

    stop(): void {
        this.close();
    }
}
