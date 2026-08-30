import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { types as utilTypes } from "node:util";
import type DatabaseType from "better-sqlite3";
import * as bplist from "bplist-parser";
import {
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    ownerOnlyFileStats,
    removeOwnerOnlyFile,
    writeOwnerOnlyFileAtomic,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";
import { decryptLocalStorageDb } from "./localStorage";
import { LOCAL_STORAGE_DB_PATH } from "../paths";

// Lazy-load the native better-sqlite3 only when we actually decrypt, so importing this module
// (transitively, via FindMyService) doesn't pull in the native addon.
const requireCjs = createRequire(import.meta.url);

/** A friend coordinate row decrypted from LocalStorage.db. Ported from upstream PR #810. */
export type RawFriendLocation = {
    /** Stable Find My identifier (serverUserID / serverID), trailing `~` stripped. */
    findMyId: string;
    /** Owner handle (email / phone) if resolvable from the `friends` table. */
    handle: string | null;
    /** Detached fields consumed from `secureLocations.value`. */
    location: {
        latitude?: number;
        longitude?: number;
        timestamp?: number | Date;
    };
};

const stripPadding = (id: string): string => id.replace(/~+$/, "");

function plainRecord(value: unknown): value is Record<string, unknown> {
    if (
        value === null ||
        typeof value !== "object" ||
        utilTypes.isProxy(value) ||
        Array.isArray(value)
    ) return false;
    try {
        const prototype = Object.getPrototypeOf(value);
        return prototype === Object.prototype || prototype === null;
    } catch {
        return false;
    }
}

type OwnDataValue =
    | { kind: "missing" }
    | { kind: "invalid" }
    | { kind: "value"; value: unknown };

function ownDataValue(record: Record<string, unknown>, key: string): OwnDataValue {
    try {
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        if (!descriptor) return { kind: "missing" };
        return Object.hasOwn(descriptor, "value")
            ? { kind: "value", value: descriptor.value }
            : { kind: "invalid" };
    } catch {
        return { kind: "invalid" };
    }
}

function projectLocation(value: unknown): RawFriendLocation["location"] | null {
    if (!plainRecord(value)) return null;
    const latitude = ownDataValue(value, "latitude");
    const longitude = ownDataValue(value, "longitude");
    const timestamp = ownDataValue(value, "timestamp");
    if (
        latitude.kind === "invalid" ||
        longitude.kind === "invalid" ||
        timestamp.kind === "invalid"
    ) return null;

    const location: RawFriendLocation["location"] = {};
    if (latitude.kind === "value" && typeof latitude.value === "number") {
        location.latitude = latitude.value;
    }
    if (longitude.kind === "value" && typeof longitude.value === "number") {
        location.longitude = longitude.value;
    }
    if (timestamp.kind === "value") {
        if (typeof timestamp.value === "number") {
            location.timestamp = timestamp.value;
        } else if (timestamp.value instanceof Date) {
            location.timestamp = new Date(Date.prototype.getTime.call(timestamp.value));
        }
    }
    return location;
}

function quoteSqliteIdentifier(value: string): string {
    return `"${value.replace(/"/g, "\"\"")}"`;
}

/**
 * Decrypt LocalStorage.db beneath the injected owner-only userData scratch root, open it, then
 * unlink the plaintext file and remove its directory before querying. macOS keeps the already-open
 * SQLite inode readable, while a crash during the query leaves no plaintext pathname behind.
 * `dbPath` is injectable so tests can point at a synthetic encrypted DB; production callers use
 * the real Find My cache path.
 */
const withDecryptedDb = <T>(
    key: Buffer,
    fn: (db: DatabaseType.Database) => T,
    privateTemporaryDirectory: string,
    dbPath: string = LOCAL_STORAGE_DB_PATH
): T => {
    const Database = requireCjs("better-sqlite3") as typeof DatabaseType;
    const plaintextName = "LocalStorage.sqlite";
    let createdTempPath: string | null = null;
    let directory: OwnerOnlyDirectory | null = null;
    let directoryPresent = false;
    let decrypted: Buffer | null = null;
    let db: DatabaseType.Database | null = null;
    let result!: T;
    let primaryFailure: unknown;
    let primaryFailed = false;
    try {
        const temporaryRoot = ensureOwnerOnlyDirectory(privateTemporaryDirectory);
        createdTempPath = fs.mkdtempSync(path.join(temporaryRoot.path, "findmy-localstorage-"));
        directoryPresent = true;
        directory = ensureOwnerOnlyDirectory(createdTempPath);
        decrypted = decryptLocalStorageDb(key, dbPath);
        const plaintext = decrypted;
        let writeFailure: unknown;
        let writeFailed = false;
        try {
            writeOwnerOnlyFileAtomic(directory, plaintextName, plaintext);
        } catch (error) {
            writeFailure = error;
            writeFailed = true;
        }
        let zeroFailure: unknown;
        let zeroFailed = false;
        try {
            plaintext.fill(0);
            decrypted = null;
        } catch (error) {
            zeroFailure = error;
            zeroFailed = true;
        }
        if (writeFailed && zeroFailed) {
            throw new AggregateError(
                [writeFailure, zeroFailure],
                "Find My plaintext write and memory cleanup both failed"
            );
        }
        if (writeFailed) throw writeFailure;
        if (zeroFailed) throw zeroFailure;

        const tmpPath = path.join(directory.path, plaintextName);
        // decryptLocalStorageDb has already merged the encrypted WAL into this main file, but the
        // SQLite header can still advertise WAL mode. A WAL-mode connection may stat/reopen its
        // pathname during the first query and therefore cannot safely run after unlink. Normalize
        // the private snapshot to rollback mode, close it, and verify that SQLite left only the
        // owner-only main file before opening the read-only handle that will survive unlink.
        db = new Database(tmpPath, { fileMustExist: true });
        const journalMode = db.pragma("journal_mode = DELETE", { simple: true });
        if (journalMode !== "delete") {
            throw new Error("decrypted Find My database could not leave WAL mode");
        }
        db.close();
        db = null;
        for (const suffix of ["-wal", "-shm", "-journal"]) {
            removeOwnerOnlyFile(directory, `${plaintextName}${suffix}`);
        }
        if (!ownerOnlyFileStats(directory, plaintextName)) {
            throw new Error("decrypted Find My database disappeared while it was normalized");
        }

        db = new Database(tmpPath, { readonly: true, fileMustExist: true });
        if (!removeOwnerOnlyFile(directory, plaintextName)) {
            throw new Error("decrypted Find My database disappeared before it could be unlinked");
        }
        assertOwnerOnlyDirectory(directory);
        fs.rmdirSync(directory.path);
        directoryPresent = false;
        result = fn(db);
    } catch (error) {
        primaryFailure = error;
        primaryFailed = true;
    }

    const cleanupFailures: unknown[] = [];
    const clean = (operation: () => void): void => {
        try {
            operation();
        } catch (error) {
            cleanupFailures.push(error);
        }
    };

    if (decrypted) {
        const plaintext = decrypted;
        clean(() => plaintext.fill(0));
    }

    let databaseClosed = db === null;
    if (db) {
        const database = db;
        clean(() => database.close());
        try {
            databaseClosed = !database.open;
        } catch (error) {
            cleanupFailures.push(error);
            databaseClosed = false;
        }
        if (!databaseClosed) {
            cleanupFailures.push(new Error("decrypted Find My database remained open during cleanup"));
        }
    }
    if (directoryPresent) {
        if (directory && databaseClosed) {
            const preparedDirectory = directory;
            for (const fileName of [
                `${plaintextName}-wal`,
                `${plaintextName}-shm`,
                `${plaintextName}-journal`,
                plaintextName
            ]) {
                clean(() => removeOwnerOnlyFile(preparedDirectory, fileName));
            }
            clean(() => {
                assertOwnerOnlyDirectory(preparedDirectory);
                fs.rmdirSync(preparedDirectory.path);
                directoryPresent = false;
            });
        } else if (createdTempPath) {
            const unpreparedTempPath = createdTempPath;
            // Directory preparation failed before any plaintext was decrypted. A non-recursive
            // removal cannot follow or erase an unexpected replacement.
            clean(() => {
                fs.rmdirSync(unpreparedTempPath);
                directoryPresent = false;
            });
        }
    }

    if (primaryFailed && cleanupFailures.length > 0) {
        throw new AggregateError(
            [primaryFailure, ...cleanupFailures],
            "Find My database operation and cleanup both failed"
        );
    }
    if (primaryFailed) throw primaryFailure;
    if (cleanupFailures.length === 1) throw cleanupFailures[0];
    if (cleanupFailures.length > 1) {
        throw new AggregateError(cleanupFailures, "Find My database cleanup failed");
    }
    return result;
};

/** Column names for a table (empty if the table doesn't exist). */
const tableColumns = (db: DatabaseType.Database, table: string): Set<string> => {
    try {
        const columns = new Set<string>();
        const rows: Iterable<unknown> = db
            .prepare(`PRAGMA table_info(${quoteSqliteIdentifier(table)})`)
            .iterate();
        for (const rawRow of rows) {
            if (!plainRecord(rawRow)) continue;
            const name = ownDataValue(rawRow, "name");
            if (name.kind === "value" && typeof name.value === "string") {
                columns.add(name.value);
            }
        }
        return columns;
    } catch {
        return new Set();
    }
};

/**
 * Reads + joins friend coordinates from the decrypted LocalStorage.db.
 * - `secureLocations` holds one coordinate plist per friend (keyed by serverUserID).
 * - `friends` maps serverID -> handleIdentifier (email/phone).
 */
export const readFriendLocations = (
    key: Buffer,
    privateTemporaryDirectory: string,
    dbPath?: string
): RawFriendLocation[] => {
    return withDecryptedDb(key, (db): RawFriendLocation[] => {
        // findMyId -> handle (defensive about column names). A single findMyId can have multiple
        // handle rows (email + phone) — prefer the email-style handle.
        const handleById = new Map<string, string>();
        const friendCols = tableColumns(db, "friends");
        const idCol = friendCols.has("handleServerIdentifier")
            ? "handleServerIdentifier"
            : friendCols.has("serverID")
              ? "serverID"
              : null;
        const handleCol = friendCols.has("handleIdentifier") ? "handleIdentifier" : null;
        if (idCol && handleCol) {
            const rows: Iterable<unknown> = db.prepare(
                `SELECT ${quoteSqliteIdentifier(idCol)} AS fid, ` +
                `${quoteSqliteIdentifier(handleCol)} AS handle FROM friends`
            ).iterate();
            for (const rawRow of rows) {
                if (!plainRecord(rawRow)) continue;
                const rawId = ownDataValue(rawRow, "fid");
                const rawHandle = ownDataValue(rawRow, "handle");
                if (
                    rawId.kind !== "value" ||
                    typeof rawId.value !== "string" ||
                    rawHandle.kind !== "value" ||
                    typeof rawHandle.value !== "string" ||
                    rawHandle.value.length === 0
                ) continue;
                const fid = stripPadding(rawId.value);
                if (!fid) continue;
                const current = handleById.get(fid);
                if (!current || (!current.includes("@") && rawHandle.value.includes("@"))) {
                    handleById.set(fid, rawHandle.value);
                }
            }
        }

        const out: RawFriendLocation[] = [];
        const locCols = tableColumns(db, "secureLocations");
        if (!locCols.has("value")) return out;
        const locIdCol = locCols.has("serverUserID")
            ? "serverUserID"
            : locCols.has("serverID")
              ? "serverID"
              : null;
        if (!locIdCol) return out;

        const rows: Iterable<unknown> = db.prepare(
            `SELECT ${quoteSqliteIdentifier(locIdCol)} AS id, value FROM secureLocations`
        ).iterate();
        for (const rawRow of rows) {
            if (!plainRecord(rawRow)) continue;
            const rawId = ownDataValue(rawRow, "id");
            const rawValue = ownDataValue(rawRow, "value");
            if (
                rawId.kind !== "value" ||
                typeof rawId.value !== "string" ||
                rawValue.kind !== "value" ||
                !Buffer.isBuffer(rawValue.value)
            ) continue;
            const fid = stripPadding(rawId.value);
            if (!fid) continue;
            try {
                const parsed: unknown = bplist.parseBuffer(rawValue.value)[0];
                const location = projectLocation(parsed);
                if (!location) continue;
                out.push({ findMyId: fid, handle: handleById.get(fid) ?? null, location });
            } catch {
                // skip unparseable rows
            }
        }

        return out;
    }, privateTemporaryDirectory, dbPath);
};

/**
 * Diagnostic: dump tables + columns + row counts of the decrypted LocalStorage.db. Useful on a real
 * machine to confirm the schema (where coordinates/handles live). Never logs coordinate values.
 */
export const dumpLocalStorageSchema = (
    key: Buffer,
    privateTemporaryDirectory: string,
    dbPath?: string
): Record<string, { columns: string[]; rowCount: number }> => {
    return withDecryptedDb(key, (db) => {
        const tableRows: Iterable<unknown> = db
            .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
            .iterate();
        const tableNames: string[] = [];
        for (const rawRow of tableRows) {
            if (!plainRecord(rawRow)) continue;
            const name = ownDataValue(rawRow, "name");
            if (name.kind === "value" && typeof name.value === "string" && name.value.length > 0) {
                tableNames.push(name.value);
            }
        }

        const schema = Object.create(null) as Record<string, { columns: string[]; rowCount: number }>;
        for (const name of tableNames) {
            const columns = [...tableColumns(db, name)];
            let rowCount = 0;
            try {
                const rawCount: unknown = db
                    .prepare(`SELECT COUNT(*) AS c FROM ${quoteSqliteIdentifier(name)}`)
                    .get();
                if (plainRecord(rawCount)) {
                    const count = ownDataValue(rawCount, "c");
                    if (
                        count.kind === "value" &&
                        typeof count.value === "number" &&
                        Number.isSafeInteger(count.value) &&
                        count.value >= 0
                    ) rowCount = count.value;
                }
            } catch {
                // ignore
            }
            schema[name] = { columns, rowCount };
        }
        return schema;
    }, privateTemporaryDirectory, dbPath);
};
