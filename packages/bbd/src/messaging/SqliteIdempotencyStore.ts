import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Logger } from "../core/logger";
import type {
    IdempotencyPersistence,
    IdempotencyReserveResult,
    StoredIdempotencyEntry,
    StoredIdempotencyState
} from "./IdempotencyCache";

interface StoredRow {
    key: string;
    fingerprint: string;
    token: string;
    state: string;
    value_json: unknown;
    expires_at: number | null;
}

interface TableColumn {
    name: string;
    notnull: 0 | 1;
}

const SCHEMA_VERSION = 1;
const PERSISTED_REPLAY_JSON_MAX_BYTES = 64 * 1024;
const INVALID_REPLAY_STORAGE_SENTINEL = 0;
const OVERSIZED_REPLAY_STORAGE_SENTINEL = 1;
const REPLAY_VALUE_READ_SQL = `
    CASE
        WHEN value_json IS NULL THEN NULL
        WHEN typeof(value_json) = 'text' THEN
            CASE
                WHEN length(CAST(value_json AS BLOB)) <= ${PERSISTED_REPLAY_JSON_MAX_BYTES}
                    THEN value_json
                ELSE ${OVERSIZED_REPLAY_STORAGE_SENTINEL}
            END
        ELSE ${INVALID_REPLAY_STORAGE_SENTINEL}
    END AS value_json`;
/** Old rows predate request fingerprints, so they must never match a newly fingerprinted request. */
const LEGACY_UNKNOWN_FINGERPRINT = "__bbd_legacy_unknown_fingerprint_v0__";
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A failure row keeps a retry of the same send from going out twice after an unknown outcome, so it
 * must outlive every success replay window (90 days, the longest IMESSAGE_*_REPLAY_TTL_MS). After
 * twice that, nobody retries the send any more and the row only costs space.
 */
export const FAILURE_ROW_RETENTION_MS = 180 * DAY_MS;
/** A legacy row can never match a request again, so it only ever answers "key reused". */
export const LEGACY_ROW_RETENTION_MS = 90 * DAY_MS;

/** Row counts by state. Legacy rows are counted apart, so the five numbers add up to the row total. */
export interface SendLedgerShape {
    readonly reserved: number;
    readonly provisional: number;
    readonly success: number;
    readonly failure: number;
    /** Rows written before request fingerprints existed (see LEGACY_UNKNOWN_FINGERPRINT). */
    readonly legacyUnknown: number;
}

export interface SqliteIdempotencyStoreOptions {
    /** Clock that stamps `updated_at` and ages rows out. Production uses the wall clock. */
    readonly now?: () => number;
    /** Gets one warning, with counts only, for each purge that aged out at least one row. */
    readonly logger?: Pick<Logger, "warn">;
}

export interface IdempotencyReplayValueContext {
    readonly key: string;
    readonly token: string;
}

export type IdempotencyReplayValueGuard = (
    value: unknown,
    context: IdempotencyReplayValueContext
) => boolean;

function errno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function prepareOwnerOnlyDatabaseFile(dbPath: string): { fd: number; identity: fs.Stats } {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let fd: number;
    try {
        fd = fs.openSync(dbPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
    } catch (error) {
        if (!errno(error, "EEXIST")) throw error;
        fd = fs.openSync(dbPath, fs.constants.O_RDWR | noFollow);
    }

    try {
        const identity = fs.fstatSync(fd);
        if (!identity.isFile() || identity.nlink !== 1) {
            throw new Error("send idempotency database must be a regular single-link file");
        }
        // Apply this before SQLite can create a journal or write schema contents. This also repairs
        // an older database created under a permissive umask.
        fs.fchmodSync(fd, 0o600);
        return { fd, identity };
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Crash-safe, bounded send tombstones in a dedicated SQLite database. The database contains only
 * an idempotency key, request fingerprint, send result metadata, success expiry, and the time of
 * each row's last change — never message text, recipients, or attachment bytes.
 */
export class SqliteIdempotencyStore<T> implements IdempotencyPersistence<T> {
    readonly #sqlite: Database.Database;
    readonly #replayValueGuard?: IdempotencyReplayValueGuard;
    readonly #now: () => number;
    readonly #logger?: Pick<Logger, "warn">;
    readonly #fileName: string;

    constructor(
        dbPath: string,
        replayValueGuard?: IdempotencyReplayValueGuard,
        options: SqliteIdempotencyStoreOptions = {}
    ) {
        this.#replayValueGuard = replayValueGuard;
        this.#now = options.now ?? Date.now;
        this.#logger = options.logger;
        this.#fileName = path.basename(dbPath);
        const prepared = prepareOwnerOnlyDatabaseFile(dbPath);
        let sqlite: Database.Database | undefined;
        try {
            sqlite = new Database(dbPath);
            const openedIdentity = fs.statSync(dbPath);
            if (!sameFile(prepared.identity, openedIdentity)) {
                throw new Error("send idempotency database path changed while it was being opened");
            }
            this.#sqlite = sqlite;
            this.#sqlite.pragma("journal_mode = DELETE");
            this.#sqlite.pragma("synchronous = FULL");
            this.#sqlite.pragma("busy_timeout = 5000");
            this.#initializeSchema();

            const finalIdentity = fs.statSync(dbPath);
            if (!sameFile(prepared.identity, finalIdentity)) {
                throw new Error("send idempotency database path changed during initialization");
            }
            fs.fchmodSync(prepared.fd, 0o600);
        } catch (error) {
            sqlite?.close();
            throw error;
        } finally {
            fs.closeSync(prepared.fd);
        }
    }

    /**
     * `updated_at` is the unix-ms time of the row's last change. Its default of 0 lets the previous
     * release, which does not know the column, keep writing this file during a rollback; such rows
     * are stamped at the next open (see #stampUnstampedRows). The schema version therefore stays 1.
     */
    #createCurrentTable(): void {
        this.#sqlite.exec(
            `CREATE TABLE send_idempotency (
                 key TEXT PRIMARY KEY,
                 fingerprint TEXT NOT NULL,
                 token TEXT NOT NULL,
                 state TEXT NOT NULL CHECK (state IN ('reserved', 'provisional', 'success', 'failure')),
                 value_json TEXT,
                 expires_at INTEGER,
                 updated_at INTEGER NOT NULL DEFAULT 0,
                 CHECK (
                     (state = 'success' AND expires_at IS NOT NULL) OR
                     (state != 'success' AND expires_at IS NULL)
                 ),
                 CHECK (
                     (state IN ('provisional', 'success') AND value_json IS NOT NULL) OR
                     (state IN ('reserved', 'failure') AND value_json IS NULL)
                 )
             );
             CREATE INDEX send_idempotency_expiry
                 ON send_idempotency(expires_at);
             CREATE INDEX send_idempotency_updated
                 ON send_idempotency(updated_at);`
        );
    }

    /** Rows written by a daemon that predates `updated_at` start their retention clock now. */
    #stampUnstampedRows(): void {
        this.#sqlite.prepare("UPDATE send_idempotency SET updated_at = ? WHERE updated_at = 0").run(this.#now());
    }

    #initializeSchema(): void {
        const version = this.#sqlite.pragma("user_version", { simple: true }) as number;
        if (!Number.isSafeInteger(version) || version < 0 || version > SCHEMA_VERSION) {
            throw new Error(`unsupported send idempotency schema version ${String(version)}`);
        }
        const table = this.#sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'send_idempotency'")
            .get() as { name: string } | undefined;
        if (!table) {
            this.#sqlite.transaction(() => {
                this.#createCurrentTable();
                this.#sqlite.pragma(`user_version = ${SCHEMA_VERSION}`);
            })();
            return;
        }

        const columns = this.#sqlite.pragma("table_info(send_idempotency)") as TableColumn[];
        const fingerprint = columns.find(column => column.name === "fingerprint");
        const expiresAt = columns.find(column => column.name === "expires_at");
        const requiredCurrentColumns = ["key", "fingerprint", "token", "state", "value_json", "expires_at"];
        const currentShape =
            version === SCHEMA_VERSION &&
            requiredCurrentColumns.every(name => columns.some(column => column.name === name)) &&
            fingerprint?.notnull === 1 &&
            expiresAt?.notnull === 0;
        if (currentShape) {
            this.#sqlite.transaction(() => {
                if (!columns.some(column => column.name === "updated_at")) {
                    this.#sqlite.exec("ALTER TABLE send_idempotency ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
                }
                this.#sqlite.exec(
                    `CREATE INDEX IF NOT EXISTS send_idempotency_expiry ON send_idempotency(expires_at);
                     CREATE INDEX IF NOT EXISTS send_idempotency_updated ON send_idempotency(updated_at);`
                );
                this.#stampUnstampedRows();
            })();
            return;
        }

        const requiredLegacyColumns = ["key", "token", "state", "value_json", "expires_at"];
        if (!requiredLegacyColumns.every(name => columns.some(column => column.name === name))) {
            throw new Error("send idempotency database has an unsupported intermediate schema");
        }
        this.#sqlite.transaction(() => {
            this.#sqlite.exec(
                `DROP INDEX IF EXISTS send_idempotency_expiry;
                 ALTER TABLE send_idempotency RENAME TO send_idempotency_legacy;`
            );
            this.#createCurrentTable();
            const fingerprintExpression = fingerprint
                ? "COALESCE(fingerprint, ?)"
                : "?";
            this.#sqlite
                .prepare(
                    `INSERT INTO send_idempotency
                         (key, fingerprint, token, state, value_json, expires_at, updated_at)
                     SELECT key,
                            ${fingerprintExpression},
                            token,
                            state,
                            value_json,
                            CASE WHEN state = 'success' THEN expires_at ELSE NULL END,
                            ?
                       FROM send_idempotency_legacy`
                )
                .run(LEGACY_UNKNOWN_FINGERPRINT, this.#now());
            this.#sqlite.exec("DROP TABLE send_idempotency_legacy");
            this.#sqlite.pragma(`user_version = ${SCHEMA_VERSION}`);
        })();
    }

    #entry(row: StoredRow): StoredIdempotencyEntry<T> {
        const state = row.state as StoredIdempotencyState;
        if (
            typeof row.key !== "string" ||
            typeof row.fingerprint !== "string" ||
            row.fingerprint.length === 0 ||
            typeof row.token !== "string" ||
            row.token.length === 0 ||
            (state !== "reserved" && state !== "provisional" && state !== "success" && state !== "failure")
        ) {
            throw new Error("send idempotency database contains an invalid row");
        }
        if (state === "success") {
            if (!Number.isSafeInteger(row.expires_at) || (row.expires_at ?? -1) < 0 || row.value_json === null) {
                throw new Error("send idempotency database contains an invalid success row");
            }
        } else if (row.expires_at !== null) {
            throw new Error("send idempotency database contains an expiring non-success row");
        }

        if (state === "success" || state === "provisional") {
            if (row.value_json === null) throw new Error("send idempotency database contains a missing replay value");
            if (row.value_json === OVERSIZED_REPLAY_STORAGE_SENTINEL) {
                throw new Error("send idempotency database contains an oversized replay value");
            }
            if (typeof row.value_json !== "string") {
                throw new Error("send idempotency database contains an invalid replay storage class");
            }
            if (Buffer.byteLength(row.value_json, "utf8") > PERSISTED_REPLAY_JSON_MAX_BYTES) {
                throw new Error("send idempotency database contains an oversized replay value");
            }
            let value: unknown;
            try {
                value = JSON.parse(row.value_json);
            } catch {
                throw new Error("send idempotency database contains an invalid replay value");
            }
            if (!this.#isAdmittedReplayValue(value, { key: row.key, token: row.token })) {
                throw new Error("send idempotency database contains an invalid replay value");
            }
            return {
                key: row.key,
                fingerprint: row.fingerprint,
                token: row.token,
                state,
                expiresAt: row.expires_at,
                value: value as T
            };
        }
        if (row.value_json !== null) throw new Error("send idempotency tombstone unexpectedly contains a value");
        return {
            key: row.key,
            fingerprint: row.fingerprint,
            token: row.token,
            state,
            expiresAt: null
        };
    }

    #row(key: string): StoredRow | undefined {
        return this.#sqlite
            .prepare(
                `SELECT key, fingerprint, token, state, ${REPLAY_VALUE_READ_SQL}, expires_at
                   FROM send_idempotency
                  WHERE key = ?`
            )
            .get(key) as StoredRow | undefined;
    }

    /**
     * Delete rows that no longer protect anything: confirmed successes past their replay expiry (by
     * the caller's clock, as before), failed sends older than 180 days, and legacy rows older than 90
     * days. Aging uses the store's own clock because that clock stamped `updated_at`. One warning
     * per purge that aged out at least one row, with counts only.
     */
    #deleteExpired(nowMs: number, key?: string): void {
        const keyScope = key === undefined ? "" : " AND key = ?";
        const keyParams = key === undefined ? [] : [key];
        const storeNow = this.#now();
        this.#sqlite
            .prepare(`DELETE FROM send_idempotency WHERE state = 'success' AND expires_at <= ?${keyScope}`)
            .run(nowMs, ...keyParams);
        const failures = this.#sqlite
            .prepare(
                `DELETE FROM send_idempotency
                  WHERE state = 'failure' AND fingerprint != ? AND updated_at <= ?${keyScope}`
            )
            .run(LEGACY_UNKNOWN_FINGERPRINT, storeNow - FAILURE_ROW_RETENTION_MS, ...keyParams).changes;
        const legacy = this.#sqlite
            .prepare(`DELETE FROM send_idempotency WHERE fingerprint = ? AND updated_at <= ?${keyScope}`)
            .run(LEGACY_UNKNOWN_FINGERPRINT, storeNow - LEGACY_ROW_RETENTION_MS, ...keyParams).changes;
        if (failures + legacy > 0) {
            this.#logger?.warn(
                `send history: ${this.#fileName} aged out ${failures} failed-send rows older than ` +
                    `${FAILURE_ROW_RETENTION_MS / DAY_MS} days and ${legacy} legacy rows older than ` +
                    `${LEGACY_ROW_RETENTION_MS / DAY_MS} days`
            );
        }
    }

    /** Row counts by state, legacy rows apart. Read-only: it never purges or changes durable send state. */
    shape(): SendLedgerShape {
        return this.#sqlite
            .prepare(
                `SELECT COUNT(CASE WHEN fingerprint != @legacy AND state = 'reserved' THEN 1 END) AS reserved,
                        COUNT(CASE WHEN fingerprint != @legacy AND state = 'provisional' THEN 1 END) AS provisional,
                        COUNT(CASE WHEN fingerprint != @legacy AND state = 'success' THEN 1 END) AS success,
                        COUNT(CASE WHEN fingerprint != @legacy AND state = 'failure' THEN 1 END) AS failure,
                        COUNT(CASE WHEN fingerprint = @legacy THEN 1 END) AS legacyUnknown
                   FROM send_idempotency`
            )
            .get({ legacy: LEGACY_UNKNOWN_FINGERPRINT }) as SendLedgerShape;
    }

    load(nowMs: number, maxEntries: number): StoredIdempotencyEntry<T>[] {
        return this.#sqlite.transaction(() => {
            this.#deleteExpired(nowMs);
            const rows = this.#sqlite
                .prepare(
                    `SELECT key, fingerprint, token, state, ${REPLAY_VALUE_READ_SQL}, expires_at
                       FROM send_idempotency
                      ORDER BY CASE WHEN expires_at IS NULL THEN 0 ELSE 1 END, expires_at ASC
                      LIMIT ?`
                )
                .all(maxEntries) as StoredRow[];
            return rows.map(row => this.#entry(row));
        })();
    }

    lookup(key: string, nowMs: number): StoredIdempotencyEntry<T> | undefined {
        return this.#sqlite.transaction(() => {
            this.#deleteExpired(nowMs, key);
            const row = this.#row(key);
            return row ? this.#entry(row) : undefined;
        })();
    }

    reserve(
        key: string,
        fingerprint: string,
        token: string,
        nowMs: number,
        maxEntries: number
    ): IdempotencyReserveResult<T> {
        const reserve = this.#sqlite.transaction((): IdempotencyReserveResult<T> => {
            this.#deleteExpired(nowMs);
            const existing = this.#row(key);
            if (existing) return { kind: "existing", entry: this.#entry(existing) };

            const count = this.#sqlite.prepare("SELECT COUNT(*) AS count FROM send_idempotency").get() as {
                count: number;
            };
            let evictedKeys: string[] = [];
            if (count.count >= maxEntries) {
                // A confirmed success only stops a retry from sending twice, and the oldest confirmed
                // sends are the least likely to be retried, so they make room. A send's row is
                // inserted when it is reserved and only updated after that, and SQLite gives each new
                // row a rowid one above the largest in the table, so the smallest rowids are the
                // oldest sends. Expiry order would be wrong: an iMessage group text confirmed a minute
                // ago keeps only 15 minutes, so it would go before a 90-day send from months ago.
                // Reserved, provisional and unknown rows are never removed here, because removing one
                // could send a message twice.
                const needed = count.count - maxEntries + 1;
                const oldest = this.#sqlite
                    .prepare(
                        `SELECT key FROM send_idempotency
                          WHERE state = 'success'
                          ORDER BY rowid ASC
                          LIMIT ?`
                    )
                    .all(needed) as { key: string }[];
                if (oldest.length < needed) return { kind: "capacity" };
                const forget = this.#sqlite.prepare("DELETE FROM send_idempotency WHERE key = ? AND state = 'success'");
                for (const row of oldest) forget.run(row.key);
                evictedKeys = oldest.map(row => row.key);
            }
            this.#sqlite
                .prepare(
                    `INSERT INTO send_idempotency
                         (key, fingerprint, token, state, value_json, expires_at, updated_at)
                     VALUES (?, ?, ?, 'reserved', NULL, NULL, ?)`
                )
                .run(key, fingerprint, token, this.#now());
            return evictedKeys.length > 0 ? { kind: "reserved", evictedKeys } : { kind: "reserved" };
        });
        return reserve();
    }

    #serialized(value: T, context: IdempotencyReplayValueContext): string {
        if (!this.#isAdmittedReplayValue(value, context)) {
            throw new Error("send idempotency result has an invalid replay value");
        }
        const serialized = JSON.stringify(value);
        if (serialized === undefined) throw new Error("send idempotency result is not serializable");
        if (Buffer.byteLength(serialized, "utf8") > PERSISTED_REPLAY_JSON_MAX_BYTES) {
            throw new Error("send idempotency result exceeds the replay persistence limit");
        }
        return serialized;
    }

    #isAdmittedReplayValue(value: unknown, context: IdempotencyReplayValueContext): boolean {
        if (!this.#replayValueGuard) return true;
        try {
            return this.#replayValueGuard(value, context);
        } catch {
            return false;
        }
    }

    #assertOneChange(changes: number, action: string): void {
        if (changes !== 1) throw new Error(`send idempotency ${action} lost its durable reservation`);
    }

    settleProvisional(key: string, token: string, value: T): void {
        const result = this.#sqlite
            .prepare(
                `UPDATE send_idempotency
                    SET state = 'provisional', value_json = ?, expires_at = NULL, updated_at = ?
                  WHERE key = ? AND token = ? AND state = 'reserved'`
            )
            .run(this.#serialized(value, { key, token }), this.#now(), key, token);
        this.#assertOneChange(result.changes, "provisional settlement");
    }

    settleSuccess(key: string, token: string, value: T, expiresAt: number): void {
        const result = this.#sqlite
            .prepare(
                `UPDATE send_idempotency
                    SET state = 'success', value_json = ?, expires_at = ?, updated_at = ?
                  WHERE key = ? AND token = ? AND state IN ('reserved', 'provisional')`
            )
            .run(this.#serialized(value, { key, token }), expiresAt, this.#now(), key, token);
        this.#assertOneChange(result.changes, "success settlement");
    }

    settleFailure(
        key: string,
        fingerprint: string,
        token: string,
        expectedState: StoredIdempotencyState,
        expectedSuccessExpiresAt?: number
    ): void {
        this.#sqlite.transaction(() => {
            const current = this.#row(key);
            if (!current) {
                const inserted = this.#sqlite
                    .prepare(
                        `INSERT INTO send_idempotency
                             (key, fingerprint, token, state, value_json, expires_at, updated_at)
                         VALUES (?, ?, ?, 'failure', NULL, NULL, ?)`
                    )
                    .run(key, fingerprint, token, this.#now());
                this.#assertOneChange(inserted.changes, "failure settlement");
                return;
            }
            if (current.token !== token || current.fingerprint !== fingerprint) {
                throw new Error("send idempotency failure settlement found a different reservation");
            }
            const ownsObservedState = current.state === expectedState;
            const ownsAttemptedSuccess =
                current.state === "success" && current.expires_at === expectedSuccessExpiresAt;
            if (!ownsObservedState && !ownsAttemptedSuccess) {
                throw new Error("send idempotency failure settlement found a changed reservation");
            }
            // settleSuccess may have committed before its response was lost. Only that exact
            // attempted expiry may be replaced when the caller's formerly observed state is stale.
            const result = this.#sqlite
                .prepare(
                    `UPDATE send_idempotency
                        SET state = 'failure', value_json = NULL, expires_at = NULL, updated_at = ?
                      WHERE key = ? AND token = ? AND fingerprint = ?
                        AND state = ? AND expires_at IS ?`
                )
                .run(this.#now(), key, token, fingerprint, current.state, current.expires_at);
            this.#assertOneChange(result.changes, "failure settlement");
        })();
    }

    remove(key: string, token: string, expectedState: StoredIdempotencyState): void {
        const result = this.#sqlite
            .prepare("DELETE FROM send_idempotency WHERE key = ? AND token = ? AND state = ?")
            .run(key, token, expectedState);
        this.#assertOneChange(result.changes, "removal");
    }

    /** Passive ownership snapshot; does not query or mutate durable send state. */
    isOpen(): boolean {
        return this.#sqlite.open;
    }

    close(): void {
        if (this.#sqlite.open) this.#sqlite.close();
    }
}
