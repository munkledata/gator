import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
    appendOwnerOnlyFile,
    ensureOwnerOnlyDirectory,
    ownerOnlyFileStats,
    type OwnerOnlyDirectory
} from "../../core/ownerOnlyFs";

export interface OwnerOnlySqliteHandle {
    readonly sqlite: Database.Database;
    /** Re-check directory and database-family modes from metadata alone, opening no family file. */
    verify(): void;
    /** Close SQLite before releasing the handle; repeated shutdown calls are harmless. */
    close(): void;
}

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

function isErrno(error: unknown, code: string): boolean {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

/** The main database file plus every SQLite companion (`<name>-wal`, `-shm`, `-journal`, ...), sorted. */
export function readSqliteFamilyNames(directoryPath: string, fileName: string): string[] {
    return fs
        .readdirSync(directoryPath)
        .filter(name => name === fileName || name.startsWith(`${fileName}-`))
        .sort();
}

function assertOwnerOnlyMode(stats: fs.BigIntStats, mode: number, description: string): void {
    if ((stats.mode & 0o777n) !== BigInt(mode)) {
        throw new Error(`${description} does not have owner-only mode 0${mode.toString(8)}`);
    }
}

/**
 * Metadata-only checks for a live database. Opening and closing a database-family descriptor here
 * would release every POSIX lock SQLite holds on that inode in this process, so only lstat and
 * readdir run, and nothing is repaired.
 */
function verifyLiveSqliteFiles(directory: OwnerOnlyDirectory, fileName: string): void {
    const directoryStats = fs.lstatSync(directory.path, { bigint: true });
    if (!directoryStats.isDirectory()) throw new Error("sensitive SQLite directory is not a real directory");
    assertOwnerOnlyMode(directoryStats, DIRECTORY_MODE, "sensitive SQLite directory");
    const names = readSqliteFamilyNames(directory.path, fileName);
    if (!names.includes(fileName)) throw new Error("sensitive SQLite database is unavailable while open");
    for (const name of names) {
        const description = name === fileName ? "sensitive SQLite database" : "sensitive SQLite companion";
        let stats: fs.BigIntStats;
        try {
            stats = fs.lstatSync(path.join(directory.path, name), { bigint: true });
        } catch (error) {
            // SQLite removes WAL, SHM and journal companions on its own schedule.
            if (isErrno(error, "ENOENT") && name !== fileName) continue;
            throw error;
        }
        // A companion being removed can briefly lstat as a regular file with no links left.
        if (name !== fileName && stats.isFile() && stats.nlink === 0n) continue;
        if (!stats.isFile() || stats.nlink !== 1n) throw new Error(`${description} is not a regular single-link file`);
        assertOwnerOnlyMode(stats, FILE_MODE, description);
    }
}

/**
 * Open a writable SQLite database after making its directory 0700 and its main file plus every
 * companion a 0600 regular file. Legacy modes are repaired; symlinks, hardlinks, and special files
 * are rejected before SQLite could open them as a WAL, shared-memory file, or journal.
 */
export function openOwnerOnlySqlite(dbPath: string): OwnerOnlySqliteHandle {
    if (!path.isAbsolute(dbPath)) throw new Error("sensitive SQLite database path must be absolute");
    const directory = ensureOwnerOnlyDirectory(path.dirname(dbPath));
    const fileName = path.basename(dbPath);
    const names = readSqliteFamilyNames(directory.path, fileName);
    for (const name of names) ownerOnlyFileStats(directory, name);
    // better-sqlite3 opens by pathname; creating the inode here keeps SQLite from creating a
    // permissive one.
    if (!names.includes(fileName)) appendOwnerOnlyFile(directory, fileName, Buffer.alloc(0));

    const sqlite = new Database(path.join(directory.path, fileName));
    try {
        verifyLiveSqliteFiles(directory, fileName);
    } catch (error) {
        try {
            sqlite.close();
        } catch {
            // Preserve the error that made the database unusable.
        }
        throw error;
    }
    let closed = false;
    return {
        sqlite,
        verify: () => {
            if (closed || !sqlite.open) throw new Error("owner-only SQLite database is closed");
            verifyLiveSqliteFiles(directory, fileName);
        },
        close: () => {
            if (closed) return;
            if (sqlite.open) sqlite.close();
            closed = true;
        }
    };
}
