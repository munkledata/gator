import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openOwnerOnlySqlite } from "../src/data/config-db/ownerOnlySqlite";
import { ApplicationDatabase } from "../src/data/config-db/ApplicationDatabase";

const mutableFs = fs as unknown as { lstatSync: typeof fs.lstatSync };

const SQLITE_WRITE_PROBE_SOURCE = [
    'import Database from "better-sqlite3";',
    "const database = new Database(process.argv[1], { timeout: 0 });",
    "try {",
    "  database.exec('BEGIN IMMEDIATE');",
    "  database.exec('ROLLBACK');",
    "  process.stdout.write('acquired');",
    "} catch (error) {",
    "  if (error instanceof Database.SqliteError && error.code.startsWith('SQLITE_BUSY')) {",
    "    process.stdout.write('locked');",
    "  } else {",
    "    process.stderr.write(error instanceof Error ? error.name + ': ' + error.message : 'unknown error');",
    "    process.exitCode = 2;",
    "  }",
    "} finally {",
    "  database.close();",
    "}"
].join("\n");

function mode(filePath: string): number {
    return fs.statSync(filePath).mode & 0o777;
}

function withTempDir(run: (directory: string) => void): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-owner-sqlite-"));
    try {
        run(directory);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

function probeExternalWriteLock(dbPath: string): "acquired" | "locked" {
    const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", SQLITE_WRITE_PROBE_SOURCE, dbPath],
        { cwd: process.cwd(), encoding: "utf8", timeout: 5_000 }
    );
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^(acquired|locked)$/);
    return result.stdout as "acquired" | "locked";
}

test("owner-only SQLite preparation creates a 0700 directory and 0600 live database files", () => {
    withTempDir(directory => {
        fs.chmodSync(directory, 0o755);
        const dbPath = path.join(directory, "config.db");
        const storage = openOwnerOnlySqlite(dbPath);
        try {
            storage.sqlite.pragma("journal_mode = WAL");
            storage.sqlite.exec("CREATE TABLE secured (value TEXT)");
            storage.verify();

            assert.equal(mode(directory), 0o700);
            assert.equal(mode(dbPath), 0o600);
            for (const suffix of ["-wal", "-shm"]) {
                const companion = `${dbPath}${suffix}`;
                assert.ok(fs.existsSync(companion), `${suffix} companion should be live while WAL is open`);
                assert.equal(mode(companion), 0o600);
            }
        } finally {
            storage.close();
        }
    });
});

test("live owner-only verification opens and closes no SQLite database-family descriptor", () => {
    withTempDir(directory => {
        const dbPath = path.join(directory, "config.db");
        const canonicalDbPath = path.join(fs.realpathSync(directory), "config.db");
        const storage = openOwnerOnlySqlite(dbPath);
        const originalOpenSync = fs.openSync;
        const originalCloseSync = fs.closeSync;
        const trackedDescriptors = new Set<number>();
        const openedDatabasePaths: string[] = [];
        const closedDatabaseDescriptors: number[] = [];
        try {
            storage.sqlite.pragma("journal_mode = WAL");
            storage.sqlite.exec("CREATE TABLE secured (value TEXT)");

            fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
                const descriptor = Reflect.apply(originalOpenSync, fs, args) as number;
                const openedPath = path.resolve(String(args[0]));
                if (openedPath === canonicalDbPath || openedPath.startsWith(`${canonicalDbPath}-`)) {
                    trackedDescriptors.add(descriptor);
                    openedDatabasePaths.push(openedPath);
                }
                return descriptor;
            }) as typeof fs.openSync;
            fs.closeSync = ((descriptor: number) => {
                if (trackedDescriptors.has(descriptor)) closedDatabaseDescriptors.push(descriptor);
                originalCloseSync(descriptor);
            }) as typeof fs.closeSync;

            storage.verify();
            assert.deepEqual(openedDatabasePaths, []);
            assert.deepEqual(closedDatabaseDescriptors, []);
        } finally {
            fs.openSync = originalOpenSync;
            fs.closeSync = originalCloseSync;
            storage.close();
        }
    });
});

test("live owner-only verification preserves SQLite's external writer lock", () => {
    withTempDir(directory => {
        const dbPath = path.join(directory, "config.db");
        const storage = openOwnerOnlySqlite(dbPath);
        try {
            storage.sqlite.exec("CREATE TABLE secured (value TEXT)");
            storage.sqlite.exec("BEGIN IMMEDIATE");
            storage.verify();

            assert.equal(probeExternalWriteLock(dbPath), "locked");
        } finally {
            if (storage.sqlite.inTransaction) storage.sqlite.exec("ROLLBACK");
            storage.close();
        }
    });
});

test("live mode drift fails without mutation and a closed reopen repairs it", () => {
    withTempDir(directory => {
        const dbPath = path.join(directory, "config.db");
        const storage = openOwnerOnlySqlite(dbPath);
        const databaseFamily = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
        try {
            storage.sqlite.pragma("journal_mode = WAL");
            storage.sqlite.exec("CREATE TABLE secured (value TEXT)");
            for (const filePath of databaseFamily) fs.chmodSync(filePath, 0o644);

            assert.throws(() => storage.verify(), /owner-only mode 0600/);
            for (const filePath of databaseFamily) assert.equal(mode(filePath), 0o644);
        } finally {
            storage.close();
        }

        const reopened = openOwnerOnlySqlite(dbPath);
        try {
            reopened.sqlite.pragma("journal_mode = WAL");
            reopened.sqlite.exec("INSERT INTO secured VALUES ('recovered')");
            reopened.verify();
            for (const filePath of databaseFamily) assert.equal(mode(filePath), 0o600);
        } finally {
            reopened.close();
        }
    });
});

test("live verification tolerates a companion that is being removed", () => {
    withTempDir(directory => {
        const dbPath = path.join(directory, "config.db");
        const canonicalShmPath = path.join(fs.realpathSync(directory), "config.db-shm");
        const storage = openOwnerOnlySqlite(dbPath);
        const originalLstatSync = fs.lstatSync;
        try {
            storage.sqlite.pragma("journal_mode = WAL");
            storage.sqlite.exec("CREATE TABLE secured (value TEXT)");
            // Another process closing the database can leave the SHM briefly visible with no links.
            mutableFs.lstatSync = ((target: fs.PathLike, options?: unknown) => {
                const stats = Reflect.apply(originalLstatSync, fs, [target, options]) as fs.BigIntStats;
                if (path.resolve(String(target)) !== canonicalShmPath) return stats;
                return new Proxy(stats, {
                    get: (value, property) => {
                        if (property === "nlink") return 0n;
                        const member = Reflect.get(value, property, value) as unknown;
                        return typeof member === "function" ? member.bind(value) : member;
                    }
                });
            }) as typeof fs.lstatSync;

            storage.verify();
        } finally {
            mutableFs.lstatSync = originalLstatSync;
            storage.close();
        }
    });
});

test("live directory and main-database failures remain immediate and non-mutating", () => {
    withTempDir(directory => {
        const dbPath = path.join(directory, "config.db");
        const canonicalDbPath = path.join(fs.realpathSync(directory), "config.db");
        const storage = openOwnerOnlySqlite(dbPath);
        const originalLstatSync = fs.lstatSync;
        let companionLstatCalls = 0;
        let reportMainAsUnlinked = false;
        try {
            storage.sqlite.pragma("journal_mode = WAL");
            storage.sqlite.exec("CREATE TABLE secured (value TEXT)");
            mutableFs.lstatSync = ((target: fs.PathLike, options?: unknown) => {
                const resolved = path.resolve(String(target));
                if (resolved.startsWith(`${canonicalDbPath}-`)) companionLstatCalls += 1;
                const stats = Reflect.apply(originalLstatSync, fs, [target, options]) as fs.BigIntStats;
                if (resolved !== canonicalDbPath || !reportMainAsUnlinked) return stats;
                return new Proxy(stats, {
                    get: (value, property) => {
                        if (property === "nlink") return 0n;
                        const member = Reflect.get(value, property, value) as unknown;
                        return typeof member === "function" ? member.bind(value) : member;
                    }
                });
            }) as typeof fs.lstatSync;

            fs.chmodSync(directory, 0o755);
            assert.throws(() => storage.verify(), /directory does not have owner-only mode 0700/);
            assert.equal(companionLstatCalls, 0, "directory failure stops before companion snapshots");
            assert.equal(mode(directory), 0o755, "live verification does not repair the directory");
            fs.chmodSync(directory, 0o700);

            fs.chmodSync(dbPath, 0o644);
            assert.throws(() => storage.verify(), /database does not have owner-only mode 0600/);
            assert.equal(companionLstatCalls, 0, "main-database failure stops before companion snapshots");
            assert.equal(mode(dbPath), 0o644, "live verification does not repair the main database");
            fs.chmodSync(dbPath, 0o600);

            reportMainAsUnlinked = true;
            assert.throws(() => storage.verify(), /database is not a regular single-link file/);
            assert.equal(companionLstatCalls, 0, "an unlinked main database is never companion churn");
            reportMainAsUnlinked = false;
        } finally {
            mutableFs.lstatSync = originalLstatSync;
            fs.chmodSync(directory, 0o700);
            if (fs.existsSync(dbPath)) fs.chmodSync(dbPath, 0o600);
            storage.close();
        }
    });
});

test("owner-only SQLite preparation repairs legacy modes before opening", () => {
    withTempDir(directory => {
        const dbPath = path.join(directory, "config.db");
        const staleCompanion = `${dbPath}-legacy`;
        fs.writeFileSync(dbPath, "");
        fs.writeFileSync(staleCompanion, "old");
        fs.chmodSync(directory, 0o755);
        fs.chmodSync(dbPath, 0o644);
        fs.chmodSync(staleCompanion, 0o644);

        const storage = openOwnerOnlySqlite(dbPath);
        try {
            assert.equal(mode(directory), 0o700);
            assert.equal(mode(dbPath), 0o600);
            assert.equal(mode(staleCompanion), 0o600);
        } finally {
            storage.close();
        }
    });
});

test("owner-only SQLite rejects relative paths", () => {
    assert.throws(() => openOwnerOnlySqlite("config.db"), /must be absolute/);
});

test("owner-only SQLite rejects a final symlink without touching its target", () => {
    withTempDir(directory => {
        const target = path.join(directory, "target.db");
        const dbPath = path.join(directory, "config.db");
        fs.writeFileSync(target, "target-canary", { mode: 0o644 });
        fs.symlinkSync(target, dbPath);

        assert.throws(() => openOwnerOnlySqlite(dbPath), /symbolic|regular single-link|sensitive file/i);
        assert.equal(fs.readFileSync(target, "utf8"), "target-canary");
        assert.equal(mode(target), 0o644);
    });
});

test("owner-only SQLite rejects an intermediate symlink without changing the target directory", () => {
    withTempDir(directory => {
        const targetDirectory = path.join(directory, "real");
        const linkedDirectory = path.join(directory, "linked");
        fs.mkdirSync(targetDirectory, { mode: 0o755 });
        fs.symlinkSync(targetDirectory, linkedDirectory);

        assert.throws(
            () => openOwnerOnlySqlite(path.join(linkedDirectory, "config.db")),
            /path component is not a real directory/i
        );
        assert.equal(mode(targetDirectory), 0o755);
        assert.equal(fs.existsSync(path.join(targetDirectory, "config.db")), false);
    });
});

test("owner-only SQLite rejects a hardlinked database without changing the other link", () => {
    withTempDir(directory => {
        const target = path.join(directory, "target.db");
        const dbPath = path.join(directory, "config.db");
        fs.writeFileSync(target, "hardlink-canary", { mode: 0o644 });
        fs.linkSync(target, dbPath);

        assert.throws(() => openOwnerOnlySqlite(dbPath), /regular single-link/i);
        assert.equal(fs.readFileSync(target, "utf8"), "hardlink-canary");
        assert.equal(mode(target), 0o644);
    });
});

test("owner-only SQLite rejects a linked companion before SQLite initializes", () => {
    withTempDir(directory => {
        const target = path.join(directory, "target.wal");
        const dbPath = path.join(directory, "config.db");
        fs.writeFileSync(dbPath, "", { mode: 0o600 });
        fs.writeFileSync(target, "companion-canary", { mode: 0o644 });
        fs.symlinkSync(target, `${dbPath}-wal`);

        assert.throws(() => openOwnerOnlySqlite(dbPath), /symbolic|regular single-link|sensitive file/i);
        assert.equal(fs.readFileSync(target, "utf8"), "companion-canary");
        assert.equal(mode(target), 0o644);
    });
});

test("owner-only SQLite rejects a directory in place of the database", () => {
    withTempDir(directory => {
        const dbPath = path.join(directory, "config.db");
        fs.mkdirSync(dbPath);
        assert.throws(() => openOwnerOnlySqlite(dbPath), /regular single-link/i);
    });
});

test("the sole production config.db owner rejects a symlink before any store can see its target", () => {
    withTempDir(directory => {
        const target = path.join(directory, "target.db");
        const dbPath = path.join(directory, "config.db");
        fs.writeFileSync(target, "application-database-canary", { mode: 0o644 });
        fs.symlinkSync(target, dbPath);

        assert.throws(() => new ApplicationDatabase(dbPath), /symbolic|regular single-link|sensitive file/i);
        assert.equal(fs.readFileSync(target, "utf8"), "application-database-canary");
        assert.equal(mode(target), 0o644);
    });
});
