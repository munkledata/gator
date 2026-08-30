import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
    appendOwnerOnlyFile,
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    ownerOnlyFileStats,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";

interface FileIdentity {
    dev: bigint;
    ino: bigint;
}

interface PreparedSqlitePath {
    directory: OwnerOnlyDirectory;
    fileName: string;
    path: string;
    identity: FileIdentity;
}

export interface OwnerOnlySqliteHandle {
    readonly sqlite: Database.Database;
    /** Re-check live path metadata without opening or mutating any SQLite database-family file. */
    verify(): void;
    /** Close SQLite before releasing the handle; repeated shutdown calls are harmless. */
    close(): void;
}

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const LIVE_COMPANION_VERIFY_ATTEMPTS = 20;
const LIVE_COMPANION_RETRY_DELAY_MS = 10;
const LIVE_COMPANION_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function identityOf(stats: fs.BigIntStats): FileIdentity {
    return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino;
}

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function assertCurrentOwner(stats: fs.BigIntStats, description: string): void {
    const effectiveUser = process.geteuid?.();
    if (effectiveUser !== undefined && stats.uid !== BigInt(effectiveUser)) {
        throw new Error(`${description} is not owned by the current user`);
    }
}

function assertLiveDirectory(storage: PreparedSqlitePath): void {
    const root = path.parse(storage.directory.path).root;
    const relative = path.relative(root, storage.directory.path);
    let current = root;
    for (const segment of relative ? relative.split(path.sep) : []) {
        current = path.join(current, segment);
        const component = fs.lstatSync(current, { bigint: true });
        if (!component.isDirectory() || component.isSymbolicLink()) {
            throw new Error("sensitive SQLite directory path component is not a real directory");
        }
    }

    const stats = fs.lstatSync(storage.directory.path, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error("sensitive SQLite directory is not a real directory");
    }
    assertCurrentOwner(stats, "sensitive SQLite directory");
    if (!sameIdentity(storage.directory.identity, identityOf(stats))) {
        throw new Error("sensitive SQLite directory changed identity while the database was open");
    }
    if ((stats.mode & 0o777n) !== BigInt(DIRECTORY_MODE)) {
        throw new Error("sensitive SQLite directory does not have owner-only mode 0700");
    }
}

function assertLiveFileStats(stats: fs.BigIntStats, description: string): void {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1n) {
        throw new Error(`${description} is not a regular single-link file`);
    }
    assertCurrentOwner(stats, description);
    if ((stats.mode & 0o777n) !== BigInt(FILE_MODE)) {
        throw new Error(`${description} does not have owner-only mode 0600`);
    }
}

/**
 * A pathname lstat can briefly report a regular inode with no remaining directory links while
 * SQLite removes a WAL/SHM companion. Only that already-unlinked, otherwise-secure companion state
 * is transient; linked, special, mis-owned, and permissive files remain immediate security errors.
 */
function isTransientUnlinkedCompanion(stats: fs.BigIntStats): boolean {
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 0n) return false;
    assertCurrentOwner(stats, "sensitive SQLite companion");
    if ((stats.mode & 0o777n) !== BigInt(FILE_MODE)) {
        throw new Error("sensitive SQLite companion does not have owner-only mode 0600");
    }
    return true;
}

export function readSqliteFamilyNames(directoryPath: string, fileName: string): string[] {
    const directory = fs.opendirSync(directoryPath, { bufferSize: 1 });
    const names: string[] = [];
    let readFailure: unknown;
    let readFailed = false;
    try {
        while (true) {
            const entry = directory.readSync();
            if (!entry) break;
            if (entry.name === fileName || entry.name.startsWith(`${fileName}-`)) {
                names.push(entry.name);
            }
        }
    } catch (error) {
        readFailure = error;
        readFailed = true;
    }
    try {
        directory.closeSync();
    } catch (error) {
        if (!readFailed) throw error;
    }
    if (readFailed) throw readFailure;
    return names;
}

function liveFamilyNames(storage: PreparedSqlitePath): string[] {
    return readSqliteFamilyNames(storage.directory.path, storage.fileName).sort();
}

function verifyLiveMainDatabase(storage: PreparedSqlitePath): void {
    let stats: fs.BigIntStats;
    try {
        stats = fs.lstatSync(storage.path, { bigint: true });
    } catch {
        throw new Error("sensitive SQLite database is unavailable while open");
    }
    assertLiveFileStats(stats, "sensitive SQLite database");
    if (!sameIdentity(storage.identity, identityOf(stats))) {
        throw new Error("sensitive SQLite database changed identity while it was open");
    }
}

function waitForNextLiveCompanionSnapshot(attempt: number): void {
    if (attempt + 1 < LIVE_COMPANION_VERIFY_ATTEMPTS) {
        Atomics.wait(LIVE_COMPANION_RETRY_SIGNAL, 0, 0, LIVE_COMPANION_RETRY_DELAY_MS);
    }
}

function verifyLiveSqlitePath(storage: PreparedSqlitePath): void {
    for (let attempt = 0; attempt < LIVE_COMPANION_VERIFY_ATTEMPTS; attempt += 1) {
        // Directory and main-file failures are stable security failures, not companion churn.
        // Re-check them before every candidate snapshot and fail immediately if either changed.
        assertLiveDirectory(storage);
        verifyLiveMainDatabase(storage);
        const before = liveFamilyNames(storage);
        const observedCompanions = new Map<string, FileIdentity>();
        let transientChange = false;
        for (const name of before) {
            if (name === storage.fileName) continue;
            const companionPath = path.join(storage.directory.path, name);
            try {
                const first = fs.lstatSync(companionPath, { bigint: true });
                if (isTransientUnlinkedCompanion(first)) {
                    transientChange = true;
                    break;
                }
                const second = fs.lstatSync(companionPath, { bigint: true });
                if (isTransientUnlinkedCompanion(second)) {
                    transientChange = true;
                    break;
                }
                if (!sameIdentity(identityOf(first), identityOf(second))) {
                    transientChange = true;
                    break;
                }
                assertLiveFileStats(second, "sensitive SQLite companion");
                observedCompanions.set(name, identityOf(second));
            } catch (error) {
                if (isErrno(error, "ENOENT")) {
                    transientChange = true;
                    break;
                }
                throw error;
            }
        }
        const after = liveFamilyNames(storage);
        if (transientChange || before.length !== after.length || !before.every((name, index) => name === after[index])) {
            waitForNextLiveCompanionSnapshot(attempt);
            continue;
        }
        for (const [name, expectedIdentity] of observedCompanions) {
            try {
                const final = fs.lstatSync(path.join(storage.directory.path, name), { bigint: true });
                if (isTransientUnlinkedCompanion(final)) {
                    transientChange = true;
                    break;
                }
                if (!sameIdentity(expectedIdentity, identityOf(final))) {
                    transientChange = true;
                    break;
                }
                assertLiveFileStats(final, "sensitive SQLite companion");
            } catch (error) {
                if (isErrno(error, "ENOENT")) {
                    transientChange = true;
                    break;
                }
                throw error;
            }
        }
        if (transientChange) {
            waitForNextLiveCompanionSnapshot(attempt);
            continue;
        }
        const finalNames = liveFamilyNames(storage);
        if (before.length !== finalNames.length || !before.every((name, index) => name === finalNames[index])) {
            waitForNextLiveCompanionSnapshot(attempt);
            continue;
        }
        assertLiveDirectory(storage);
        verifyLiveMainDatabase(storage);
        return;
    }
    throw new Error("sensitive SQLite companions changed repeatedly while the database was open");
}

/** Before SQLite opens, descriptor-backed checks may safely repair legacy modes to 0600. */
function verifySqliteCompanion(directory: OwnerOnlyDirectory, fileName: string): void {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            ownerOnlyFileStats(directory, fileName);
            return;
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
}

/**
 * Correct or reject the main database and any SQLite-owned companion. The directory is app-owned,
 * so failing on an unexpected linked/special `config.db-*` entry is safer than allowing SQLite to
 * open it later as a WAL, shared-memory file, rollback journal, or super-journal.
 */
function secureSqliteFiles(directory: OwnerOnlyDirectory, fileName: string): void {
    assertOwnerOnlyDirectory(directory);
    const names = readSqliteFamilyNames(directory.path, fileName);
    for (const name of names) {
        if (name === fileName) ownerOnlyFileStats(directory, name);
        else verifySqliteCompanion(directory, name);
    }
    assertOwnerOnlyDirectory(directory);
}

function prepareSqlitePath(dbPath: string): PreparedSqlitePath {
    if (!path.isAbsolute(dbPath)) throw new Error("sensitive SQLite database path must be absolute");

    const directory = ensureOwnerOnlyDirectory(path.dirname(dbPath));
    const fileName = path.basename(dbPath);
    secureSqliteFiles(directory, fileName);
    if (ownerOnlyFileStats(directory, fileName) === null) {
        // better-sqlite3 opens only by pathname. Create the inode through the no-follow owner-only
        // helper first, so SQLite never gets the chance to create a permissive or linked main DB.
        appendOwnerOnlyFile(directory, fileName, Buffer.alloc(0));
    }
    const stats = ownerOnlyFileStats(directory, fileName);
    if (stats === null) throw new Error("sensitive SQLite database was not created");
    secureSqliteFiles(directory, fileName);
    return {
        directory,
        fileName,
        path: path.join(directory.path, fileName),
        identity: identityOf(stats)
    };
}

/**
 * Open a writable SQLite database only after preparing an owner-only real directory and a regular,
 * single-link, current-user-owned main file. Once SQLite is live, verification deliberately uses
 * only lstat/readdir metadata: closing an independently opened database-family descriptor would
 * release every POSIX lock SQLite owns for that inode in this process.
 */
export function openOwnerOnlySqlite(dbPath: string): OwnerOnlySqliteHandle {
    const storage = prepareSqlitePath(dbPath);
    let sqlite: Database.Database | undefined;
    try {
        sqlite = new Database(storage.path);
        const openedSqlite = sqlite;
        verifyLiveSqlitePath(storage);
        let closed = false;
        return {
            sqlite: openedSqlite,
            verify: () => {
                if (closed || !openedSqlite.open) throw new Error("owner-only SQLite database is closed");
                verifyLiveSqlitePath(storage);
            },
            close: () => {
                if (closed) return;
                if (openedSqlite.open) openedSqlite.close();
                closed = true;
            }
        };
    } catch (error) {
        try {
            sqlite?.close();
        } catch {
            // Preserve the path/security error that made the database unusable.
        }
        throw error;
    }
}
