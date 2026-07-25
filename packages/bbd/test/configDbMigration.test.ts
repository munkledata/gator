import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";

test("an incompatible legacy config table is backed up, not dropped (no data loss)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-"));
    const dbPath = path.join(dir, "config.db");
    try {
        // Simulate a legacy-server `config` table that has no `key` column.
        const legacy = new Database(dbPath);
        legacy.exec("CREATE TABLE config (name TEXT, value TEXT)");
        legacy.prepare("INSERT INTO config (name, value) VALUES (?, ?)").run("server_port", "1234");
        legacy.close();

        // Booting the new store must preserve the legacy rows in a backup table.
        const store = new DrizzleConfigStore(dbPath);
        assert.equal(store.getConfig().socketPort, 1234, "fresh config table works (defaults)");
        assert.equal((await store.setConfig({ socketPort: 9000 })).socketPort, 9000, "new config table is writable");

        const check = new Database(dbPath);
        const backup = check
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='config_legacy_backup'")
            .get();
        assert.ok(backup, "legacy table preserved as config_legacy_backup");
        const row = check.prepare("SELECT value FROM config_legacy_backup WHERE name='server_port'").get() as {
            value: string;
        };
        assert.equal(row.value, "1234", "legacy data preserved for manual recovery");
        check.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a newer incompatible config table is dropped, not re-backed-up, when a backup already exists", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg2-"));
    const dbPath = path.join(dir, "config.db");
    try {
        // Simulate a second boot: the original legacy rows were already preserved in
        // config_legacy_backup on a prior boot, and a NEW incompatible `config` table
        // (still missing the `key` column) has since reappeared.
        const seed = new Database(dbPath);
        seed.exec("CREATE TABLE config (name TEXT, value TEXT)");
        seed.prepare("INSERT INTO config (name, value) VALUES (?, ?)").run("server_port", "9999");
        seed.exec("CREATE TABLE config_legacy_backup (name TEXT, value TEXT)");
        seed.prepare("INSERT INTO config_legacy_backup (name, value) VALUES (?, ?)").run("server_port", "1234");
        seed.close();

        // Booting must DROP the newer incompatible copy (recreating a clean, writable
        // `config`) while leaving the original preserved backup rows untouched.
        const store = new DrizzleConfigStore(dbPath);
        assert.equal((await store.setConfig({ socketPort: 9000 })).socketPort, 9000, "clean config table is writable");

        const check = new Database(dbPath);
        try {
            // The clean `config` has a `key` column; the discarded incompatible copy did not.
            const cols = check.prepare("PRAGMA table_info(config)").all() as Array<{ name: string }>;
            assert.ok(
                cols.some(c => c.name === "key"),
                "incompatible config table was dropped and recreated with the current schema"
            );
            // The newer copy's sentinel row (9999) must be gone — proving it was DROPped, not renamed.
            const sentinel = check.prepare("SELECT COUNT(*) AS n FROM config WHERE value='9999'").get() as {
                n: number;
            };
            assert.equal(sentinel.n, 0, "the newer incompatible copy's rows were discarded (dropped, not renamed)");

            // The ORIGINAL backup must survive intact (untouched, not clobbered by the new copy).
            const backups = check
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'config_legacy_backup%'")
                .all() as Array<{ name: string }>;
            assert.equal(backups.length, 1, "the original backup is not duplicated or overwritten");
            const preserved = check
                .prepare("SELECT value FROM config_legacy_backup WHERE name='server_port'")
                .get() as { value: string };
            assert.equal(preserved.value, "1234", "original preserved backup rows are unchanged");
        } finally {
            check.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("config.db is created owner-only (0600) (audit S8)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-perm-"));
    const dbPath = path.join(dir, "config.db");
    try {
        new DrizzleConfigStore(dbPath);
        const mode = fs.statSync(dbPath).mode & 0o777;
        assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
