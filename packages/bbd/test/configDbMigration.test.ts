import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
    CONFIG_UNKNOWN_QUARANTINE_KEY,
    DrizzleConfigStore
} from "../src/data/config-db/DrizzleConfigStore";
import {
    RETIRED_ZROK_TOKEN_CLEANUP_PENDING_VALUE,
    RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY,
    stripRetiredZrokTokenStorage
} from "../src/data/config-db/applicationDatabaseMigrations";
import {
    type Config,
    CURRENT_CONFIG_SCHEMA_VERSION,
    DEFAULT_CONFIG,
    migrateConfigPayload
} from "../src/config/configSchema";
import { sanitizeConfig } from "../src/config/sanitize";
import { CONFIG_ALIAS_FIXTURES, productionShapedConfigRow } from "./fixtures/configSpellings";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";

const CONFIG_KEY = "config";
const SYNTHETIC_SIBLING_SECRET_ENVELOPE = ["v1", "SIBLING_IV", "SIBLING_CIPHERTEXT", "SIBLING_TAG"].join(".");

function seedConfigRow(database: TestApplicationDatabase, value: string): void {
    database.connection.sqlite
        .prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(CONFIG_KEY, value);
}

function readConfigRow(database: TestApplicationDatabase): string | undefined {
    return (
        database.connection.sqlite.prepare("SELECT value FROM config WHERE key=?").get(CONFIG_KEY) as
            | { value: string }
            | undefined
    )?.value;
}

function seedRawConfigStoreRow(database: TestApplicationDatabase, key: string, value: string): void {
    database.connection.sqlite
        .prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(key, value);
}

function readRawConfigStoreRow(database: TestApplicationDatabase, key: string): string | undefined {
    return (
        database.connection.sqlite.prepare("SELECT value FROM config WHERE key=?").get(key) as
            | { value: string }
            | undefined
    )?.value;
}

function totalChanges(database: TestApplicationDatabase): number {
    return (database.connection.sqlite.prepare("SELECT total_changes() AS value").get() as { value: number }).value;
}

test("an incompatible legacy config table is replaced and its recovery copy is retired", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        // Simulate a legacy-server `config` table that has no `key` column.
        const legacy = new Database(dbPath);
        legacy.exec("CREATE TABLE config (name TEXT, value TEXT)");
        legacy.prepare("INSERT INTO config (name, value) VALUES (?, ?)").run("server_port", "1234");
        legacy.close();

        // Booting the new store replaces the old shape before retiring its temporary recovery copy.
        const store = new DrizzleConfigStore(database.connection);
        assert.equal(store.getConfig().socketPort, 1234, "fresh config table works (defaults)");
        assert.equal((await store.setConfig({ socketPort: 9000 })).socketPort, 9000, "new config table is writable");

        const check = new Database(dbPath);
        const backup = check
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='config_legacy_backup'")
            .get();
        assert.equal(backup, undefined, "the temporary legacy recovery table is retired");
        check.close();
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("an incompatible config table and a prior recovery copy are both retired", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg2-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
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

        // Booting drops the newer incompatible copy, recreates a writable `config`, and retires
        // the obsolete recovery copy.
        const store = new DrizzleConfigStore(database.connection);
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

            const backup = check
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='config_legacy_backup'")
                .get();
            assert.equal(backup, undefined, "the prior recovery copy is retired too");
        } finally {
            check.close();
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("config.db and its live companions are created owner-only under a 0700 directory (audit S8)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-perm-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        fs.chmodSync(dir, 0o755);
        new DrizzleConfigStore(database.connection);
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
        for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
            const fileMode = fs.statSync(filePath).mode & 0o777;
            assert.equal(fileMode, 0o600, `${path.basename(filePath)} expected 0600, got ${fileMode.toString(8)}`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("an absent config row becomes a durable versioned setup-required payload", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-fresh-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    let reopened: TestApplicationDatabase | undefined;
    try {
        assert.equal(readConfigRow(database), undefined);

        const first = new DrizzleConfigStore(database.connection).getConfig();
        assert.equal(first.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
        assert.equal(first.setupState, "required");
        const persisted = readConfigRow(database);
        assert.ok(persisted, "fresh state is written before any later config mutation");
        assert.deepEqual(JSON.parse(persisted), first);

        database.close();
        reopened = new TestApplicationDatabase(dbPath);
        const second = new DrizzleConfigStore(reopened.connection).getConfig();
        assert.equal(second.setupState, "required");
        assert.equal(readConfigRow(reopened), persisted, "reopening a canonical row does not rewrite it");
    } finally {
        reopened?.close();
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted unknown fields move atomically into storage-private recovery and stay isolated", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-unknown-quarantine-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const unknownKey = "FUTURE_UNKNOWN_FIELD_CANARY";
        const unknownValue = { nested: [1, null, { private: "UNKNOWN_PRIVATE_VALUE_CANARY" }] };
        const secondUnknownKey = "SECOND_FUTURE_UNKNOWN_FIELD_CANARY";
        const secondUnknownValue = [false, "SECOND_UNKNOWN_PRIVATE_VALUE_CANARY"];
        const seededRaw = JSON.stringify({
            ...DEFAULT_CONFIG,
            setupState: "complete",
            socketPort: 4321,
            [unknownKey]: unknownValue,
            [secondUnknownKey]: secondUnknownValue
        });
        seedConfigRow(database, seededRaw);
        const beforeLoad = totalChanges(database);
        const reports: number[] = [];

        const store = new DrizzleConfigStore(database.connection, fieldCount => reports.push(fieldCount));
        const loaded = store.getConfig() as Record<string, unknown>;
        assert.equal(loaded.socketPort, 4321);
        assert.equal(Object.hasOwn(loaded, unknownKey), false, "unknown state has no runtime authority");
        assert.equal(Object.hasOwn(loaded, secondUnknownKey), false);
        assert.equal(
            Object.hasOwn(sanitizeConfig(loaded as unknown as Config), unknownKey),
            false,
            "unknown state cannot enter authenticated public config"
        );
        assert.equal(readConfigRow(database)!.includes(unknownKey), false, "the active row is strict");

        const quarantineRaw = readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY);
        assert.ok(quarantineRaw);
        assert.deepEqual(JSON.parse(quarantineRaw), {
            formatVersion: 1,
            fields: {
                [unknownKey]: unknownValue,
                [secondUnknownKey]: secondUnknownValue
            }
        });
        assert.equal(totalChanges(database), beforeLoad + 2, "one transaction changes both rows");
        assert.deepEqual(reports, [2], "reporting exposes only the exact moved-field count after commit");

        await store.setConfig({ socketPort: 5678 });
        assert.equal(
            readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
            quarantineRaw,
            "ordinary known writes leave recovery bytes untouched"
        );
        await store.setConfigAndSecrets({ tlsEnabled: true }, { password: "opaque-envelope-canary" });
        assert.equal(
            readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
            quarantineRaw,
            "atomic config/secret writes leave recovery bytes untouched"
        );

        const beforeReopen = totalChanges(database);
        const reopened = new DrizzleConfigStore(
            database.connection,
            fieldCount => reports.push(fieldCount)
        ).getConfig() as Record<string, unknown>;
        assert.equal(reopened.socketPort, 5678);
        assert.equal(Object.hasOwn(reopened, unknownKey), false);
        assert.equal(totalChanges(database), beforeReopen, "a stable reopen performs no write");
        assert.equal(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY), quarantineRaw);
        assert.deepEqual(reports, [2], "a stable reopen does not repeat the report");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("an unversioned setup decision migrates while its unknown field moves to recovery", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-v0-unknown-quarantine-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const unknownKey = "V0_UNKNOWN_FIELD_CANARY";
        const unknownValue = { preserved: ["V0_UNKNOWN_VALUE_CANARY", null] };
        seedConfigRow(
            database,
            JSON.stringify({ tutorial_is_done: false, socketPort: 4321, [unknownKey]: unknownValue })
        );
        const reports: number[] = [];

        const loaded = new DrizzleConfigStore(
            database.connection,
            fieldCount => reports.push(fieldCount)
        ).getConfig() as Record<string, unknown>;
        assert.equal(loaded.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
        assert.equal(loaded.setupState, "required", "the legacy tutorial decision still migrates normally");
        assert.equal(loaded.socketPort, 4321);
        assert.equal(Object.hasOwn(loaded, "tutorial_is_done"), false);
        assert.equal(Object.hasOwn(loaded, unknownKey), false);
        assert.deepEqual(JSON.parse(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY)!), {
            formatVersion: 1,
            fields: { [unknownKey]: unknownValue }
        });
        assert.deepEqual(reports, [1]);
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a throwing quarantine reporter cannot fail an already-durable migration", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-unknown-report-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const unknownKey = "UNKNOWN_THROWING_REPORTER_KEY_CANARY";
        seedConfigRow(
            database,
            JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", [unknownKey]: "private-value" })
        );

        const store = new DrizzleConfigStore(database.connection, () => {
            throw new Error("synthetic reporter failure");
        });

        assert.equal(Object.hasOwn(store.getConfig(), unknownKey), false);
        assert.equal(Object.hasOwn(JSON.parse(readConfigRow(database)!), unknownKey), false);
        assert.deepEqual(JSON.parse(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY)!), {
            formatVersion: 1,
            fields: { [unknownKey]: "private-value" }
        });
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("existing recovery data merges safely while current unknown values remain recovery-only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-unknown-merge-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const main = JSON.parse(`{
            "configSchemaVersion": 1,
            "setupState": "complete",
            "collision": {"source":"current"},
            "__proto__": {"safe":"current"}
        }`) as Record<string, unknown>;
        seedConfigRow(database, JSON.stringify(main));
        seedRawConfigStoreRow(
            database,
            CONFIG_UNKNOWN_QUARANTINE_KEY,
            JSON.stringify({
                formatVersion: 1,
                fields: {
                    collision: { source: "older-recovery" },
                    retained: ["older", null],
                    socketPort: 9999
                }
            })
        );

        const loaded = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
        assert.equal(loaded.socketPort, 1234, "an accepted key in recovery is never auto-reactivated");
        assert.equal(Object.hasOwn(loaded, "collision"), false);
        assert.equal(Object.hasOwn(loaded, "__proto__"), false);
        const quarantine = JSON.parse(
            readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY)!
        ) as Record<string, unknown>;
        assert.deepEqual(quarantine, {
            formatVersion: 1,
            fields: {
                collision: { source: "current" },
                retained: ["older", null],
                socketPort: 9999,
                ["__proto__"]: { safe: "current" }
            }
        });
        assert.equal(({} as Record<string, unknown>).safe, undefined, "prototype state was not changed");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("malformed recovery metadata fails closed without rewriting either row", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-unknown-invalid-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const privateKey = "UNKNOWN_INVALID_QUARANTINE_KEY_CANARY";
        const privateValue = "UNKNOWN_INVALID_QUARANTINE_VALUE_CANARY";
        const configRaw = JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", [privateKey]: privateValue });
        const quarantineRaw = `{"formatVersion":1,"fields":["${privateValue}"]}`;
        seedConfigRow(database, configRaw);
        seedRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY, quarantineRaw);
        const reports: number[] = [];

        assert.throws(
            () => new DrizzleConfigStore(database.connection, fieldCount => reports.push(fieldCount)),
            error => {
                assert.ok(error instanceof Error);
                assert.equal((error as NodeJS.ErrnoException).code, "EINVAL");
                assert.equal(error.message, "Saved configuration recovery metadata is invalid.");
                const rendered = `${String(error)} ${JSON.stringify(error)}`;
                assert.equal(rendered.includes(privateKey), false);
                assert.equal(rendered.includes(privateValue), false);
                return true;
            }
        );
        assert.equal(readConfigRow(database), configRaw);
        assert.equal(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY), quarantineRaw);
        assert.deepEqual(reports, [], "failed metadata validation is never reported as a successful move");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a failed quarantine insert rolls back the active-config cleanup", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-unknown-rollback-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const configRaw = JSON.stringify({
            ...DEFAULT_CONFIG,
            setupState: "complete",
            socketPort: 4321,
            unknownRollbackCanary: { remains: "recoverable" }
        });
        seedConfigRow(database, configRaw);
        database.connection.sqlite.exec(`
            CREATE TRIGGER fail_unknown_quarantine_insert
            BEFORE INSERT ON config
            WHEN NEW.key = '${CONFIG_UNKNOWN_QUARANTINE_KEY}'
            BEGIN
                SELECT RAISE(ABORT, 'synthetic quarantine failure');
            END
        `);
        const reports: number[] = [];

        assert.throws(
            () => new DrizzleConfigStore(database.connection, fieldCount => reports.push(fieldCount)),
            /synthetic quarantine failure/
        );
        assert.equal(readConfigRow(database), configRaw, "the original recovery source remains byte-exact");
        assert.equal(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY), undefined);
        assert.deepEqual(reports, [], "a rolled-back move produces no success report");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("retired Zrok token storage strips atomically and schedules the purge, also for a restored token", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-retired-zrok-token-storage-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const configRaw = JSON.stringify({
            ...DEFAULT_CONFIG,
            setupState: "complete",
            socketPort: 4321,
            zrokToken: "CONFIG_CANONICAL_TOKEN_CANARY",
            zrok_token: "CONFIG_ALIAS_TOKEN_CANARY"
        });
        const secretsRaw = JSON.stringify({
            password: SYNTHETIC_SIBLING_SECRET_ENVELOPE,
            zrokToken: "v1.CANONICAL_IV.CANONICAL_CIPHERTEXT.CANONICAL_TAG",
            zrok_token: "v1.ALIAS_IV.ALIAS_CIPHERTEXT.ALIAS_TAG"
        });
        const quarantineRaw = JSON.stringify({
            formatVersion: 1,
            fields: {
                retainedFutureField: { exact: ["sibling", null] },
                zrokToken: "QUARANTINE_CANONICAL_TOKEN_CANARY",
                zrok_token: "QUARANTINE_ALIAS_TOKEN_CANARY"
            }
        });
        seedConfigRow(database, configRaw);
        seedRawConfigStoreRow(database, "secrets", secretsRaw);
        seedRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY, quarantineRaw);
        database.connection.sqlite.exec(`
            CREATE TRIGGER fail_retired_zrok_quarantine_update
            BEFORE UPDATE ON config
            WHEN NEW.key = '${CONFIG_UNKNOWN_QUARANTINE_KEY}'
            BEGIN
                SELECT RAISE(ABORT, 'synthetic retired-zrok cleanup failure');
            END
        `);

        assert.throws(
            () => stripRetiredZrokTokenStorage(database.connection.sqlite, { deferUnreadableSecrets: true }),
            /synthetic retired-zrok cleanup failure/
        );
        assert.equal(readConfigRow(database), configRaw, "the config redaction rolls back");
        assert.equal(readRawConfigStoreRow(database, "secrets"), secretsRaw, "the envelope redaction rolls back");
        assert.equal(
            readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
            quarantineRaw,
            "the quarantine redaction rolls back"
        );

        database.connection.sqlite.exec("DROP TRIGGER fail_retired_zrok_quarantine_update");
        const stripped = stripRetiredZrokTokenStorage(database.connection.sqlite, { deferUnreadableSecrets: true });
        assert.deepEqual(stripped, {
            removedConfigFields: 2,
            removedSecretEnvelopes: 2,
            removedQuarantineFields: 2,
            plaintextPurgePending: true
        });
        const cleanedConfig = JSON.parse(readConfigRow(database)!) as Record<string, unknown>;
        assert.equal(cleanedConfig.socketPort, 4321);
        assert.equal(Object.hasOwn(cleanedConfig, "zrokToken"), false);
        assert.equal(Object.hasOwn(cleanedConfig, "zrok_token"), false);
        assert.deepEqual(JSON.parse(readRawConfigStoreRow(database, "secrets")!), {
            password: SYNTHETIC_SIBLING_SECRET_ENVELOPE,
            __bbd_plaintext_purge_pending_v1__: "1"
        });
        assert.deepEqual(JSON.parse(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY)!), {
            formatVersion: 1,
            fields: { retainedFutureField: { exact: ["sibling", null] } }
        });
        assert.deepEqual(stripRetiredZrokTokenStorage(database.connection.sqlite, { deferUnreadableSecrets: true }), {
            removedConfigFields: 0,
            removedSecretEnvelopes: 0,
            removedQuarantineFields: 0,
            plaintextPurgePending: true
        });

        // An older release records completion after its purge; a row restored later brings a token back.
        seedRawConfigStoreRow(database, RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY, "complete");
        const restoredConfig = JSON.parse(readConfigRow(database)!) as Record<string, unknown>;
        restoredConfig.zrokToken = "RESTORED_CONFIG_TOKEN_CANARY";
        seedConfigRow(database, JSON.stringify(restoredConfig));
        seedRawConfigStoreRow(
            database,
            "secrets",
            JSON.stringify({
                password: SYNTHETIC_SIBLING_SECRET_ENVELOPE,
                zrok_token: "v1.RESTORED_IV.RESTORED_CIPHERTEXT.RESTORED_TAG"
            })
        );
        seedRawConfigStoreRow(
            database,
            CONFIG_UNKNOWN_QUARANTINE_KEY,
            JSON.stringify({ formatVersion: 1, fields: { zrokToken: "RESTORED_QUARANTINE_TOKEN_CANARY" } })
        );

        new DrizzleConfigStore(database.connection);
        assert.equal(
            readRawConfigStoreRow(database, RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY),
            RETIRED_ZROK_TOKEN_CLEANUP_PENDING_VALUE,
            "an older release after a rollback sees the cleanup as pending again"
        );
        assert.equal(readConfigRow(database)!.includes("RESTORED_CONFIG_TOKEN_CANARY"), false);
        assert.equal(readRawConfigStoreRow(database, "secrets")!.includes("RESTORED_CIPHERTEXT"), false);
        assert.equal(
            readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
            undefined,
            "an emptied quarantine row is removed"
        );
        assert.equal(
            (JSON.parse(readRawConfigStoreRow(database, "secrets")!) as Record<string, unknown>)
                .__bbd_plaintext_purge_pending_v1__,
            "1",
            "raw inspection reschedules physical purge before schema migration"
        );
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("non-lossless unknown numbers fail closed before either recovery row changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-unknown-number-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const reports: number[] = [];
        const configRaw =
            '{"configSchemaVersion":1,"setupState":"complete","UNKNOWN_NUMBER_CANARY":{"nested":1e400}}';
        seedConfigRow(database, configRaw);

        assert.throws(
            () => new DrizzleConfigStore(database.connection, fieldCount => reports.push(fieldCount)),
            error => {
                assert.ok(error instanceof Error);
                assert.equal((error as NodeJS.ErrnoException).code, "EINVAL");
                assert.equal(error.message, "Saved configuration recovery metadata is invalid.");
                assert.equal(String(error).includes("UNKNOWN_NUMBER_CANARY"), false);
                return true;
            }
        );
        assert.equal(readConfigRow(database), configRaw, "the source with decoded Infinity remains byte-exact");
        assert.equal(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY), undefined);
        assert.equal(reports.length, 0);

        const canonicalRaw = JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete" });
        const quarantineRaw =
            '{"formatVersion":1,"fields":{"UNKNOWN_NEGATIVE_ZERO_CANARY":{"nested":[-0]}}}';
        seedConfigRow(database, canonicalRaw);
        seedRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY, quarantineRaw);

        assert.throws(
            () => new DrizzleConfigStore(database.connection, fieldCount => reports.push(fieldCount)),
            error => {
                assert.ok(error instanceof Error);
                assert.equal((error as NodeJS.ErrnoException).code, "EINVAL");
                assert.equal(error.message, "Saved configuration recovery metadata is invalid.");
                assert.equal(String(error).includes("UNKNOWN_NEGATIVE_ZERO_CANARY"), false);
                return true;
            }
        );
        assert.equal(readConfigRow(database), canonicalRaw);
        assert.equal(readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY), quarantineRaw);
        assert.deepEqual(reports, []);
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("future versions and malformed known fields abort before unknown recovery writes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-unknown-preflight-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const reports: number[] = [];
        const unknownKey = "UNKNOWN_PREFLIGHT_KEY_CANARY";
        const unknownValue = "UNKNOWN_PREFLIGHT_VALUE_CANARY";
        const fixtures = [
            {
                name: "future schema version",
                raw: JSON.stringify({
                    ...DEFAULT_CONFIG,
                    configSchemaVersion: CURRENT_CONFIG_SCHEMA_VERSION + 1,
                    [unknownKey]: unknownValue
                })
            },
            {
                name: "malformed known field",
                raw: JSON.stringify({
                    ...DEFAULT_CONFIG,
                    setupState: "complete",
                    socketPort: "4321",
                    [unknownKey]: unknownValue
                })
            }
        ];

        for (const fixture of fixtures) {
            seedConfigRow(database, fixture.raw);
            assert.throws(
                () => new DrizzleConfigStore(database.connection, fieldCount => reports.push(fieldCount)),
                error => {
                    assert.ok(error instanceof Error);
                    const rendered = `${String(error)} ${JSON.stringify(error)}`;
                    assert.equal(rendered.includes(unknownKey), false, `${fixture.name}: unknown key stays private`);
                    assert.equal(rendered.includes(unknownValue), false, `${fixture.name}: unknown value stays private`);
                    return true;
                }
            );
            assert.equal(readConfigRow(database), fixture.raw, `${fixture.name}: main row remains byte-exact`);
            assert.equal(
                readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
                undefined,
                `${fixture.name}: no partial recovery row is created`
            );
            assert.deepEqual(reports, [], `${fixture.name}: a failed preflight is never reported as a move`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted legacy tutorial states migrate once while values survive and aliases are removed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-v0-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const fixtures = [
            [{ tutorialIsDone: true }, "complete"],
            [{ tutorial_is_done: false }, "required"],
            [{}, "complete"]
        ] as const;

        for (const [tutorial, expectedState] of fixtures) {
            const legacy = {
                socketPort: 4321,
                serverAddress: "https://legacy.example.test",
                proxyService: "lan-url",
                ...tutorial
            };
            seedConfigRow(database, JSON.stringify(legacy));

            const migrated = new DrizzleConfigStore(database.connection).getConfig();
            assert.equal(migrated.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
            assert.equal(migrated.setupState, expectedState);
            assert.equal(migrated.socketPort, 4321);
            assert.equal(migrated.serverAddress, "https://legacy.example.test");
            assert.equal(migrated.proxyService, "lan-url");

            const persisted = JSON.parse(readConfigRow(database)!) as Record<string, unknown>;
            assert.equal(persisted.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
            assert.equal(persisted.setupState, expectedState);
            assert.equal(persisted.tutorialIsDone, undefined);
            assert.equal(persisted.tutorial_is_done, undefined);
            assert.equal(persisted.socketPort, 4321);
            assert.equal(persisted.proxyService, "lan-url");
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("loading an already-canonical current payload is byte-stable and performs no write", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-current-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const current = migrateConfigPayload(
            { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 2468, proxyService: "lan-url" },
            "persisted"
        );
        const raw = JSON.stringify(current);
        seedConfigRow(database, raw);
        const beforeChanges = totalChanges(database);

        const loaded = new DrizzleConfigStore(database.connection).getConfig();

        assert.deepEqual(loaded, current);
        assert.equal(readConfigRow(database), raw);
        assert.equal(totalChanges(database), beforeChanges, "canonical load must not issue an update");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted proxy aliases collapse into proxyService once, and an existing proxyService wins", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-proxy-alias-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, unknown>;
        }> = [
            {
                name: "legacy-only value",
                patch: { proxy_service: "Dynamic DNS" },
                expected: { proxyService: "Dynamic DNS" }
            },
            {
                name: "dual-string collision",
                patch: { proxyService: "Zrok", proxy_service: "lan-url" },
                expected: { proxyService: "Zrok" }
            },
            {
                name: "canonical null collision",
                patch: { proxyService: null, proxy_service: "lan-url" },
                expected: { proxyService: null }
            },
            {
                name: "canonical LAN collision",
                patch: { proxyService: "lan-url", proxy_service: "Zrok" },
                expected: { proxyService: "lan-url" }
            }
        ];

        for (const fixture of fixtures) {
            // Before these keys joined the known Zod shape they were passthrough leaves serialized
            // after the typed core. Model that old ordering instead of pre-running the new parser.
            const raw = JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeLoad = totalChanges(database);
            const loaded = new DrizzleConfigStore(database.connection).getConfig();

            for (const [key, expected] of Object.entries(fixture.expected)) {
                assert.equal((loaded as Record<string, unknown>)[key], expected, `${fixture.name}: ${key}`);
            }
            for (const key of ["proxyService", "proxy_service"] as const) {
                assert.equal(
                    Object.hasOwn(loaded, key),
                    Object.hasOwn(fixture.expected, key),
                    `${fixture.name}: ${key} presence`
                );
            }
            const canonicalRaw = readConfigRow(database)!;
            assert.notEqual(canonicalRaw, raw, `${fixture.name}: known-field ordering canonicalizes once`);
            assert.equal(totalChanges(database), beforeLoad + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            assert.deepEqual(new DrizzleConfigStore(database.connection).getConfig(), loaded, fixture.name);
            assert.equal(readConfigRow(database), canonicalRaw, `${fixture.name}: canonical row is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no write`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted start-via-terminal aliases and collisions collapse in one stable rewrite", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-start-terminal-healthy-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const fixtures: Array<{
            name: string;
            patch: Record<string, boolean>;
        }> = [
            {
                name: "legacy-only false",
                patch: { start_via_terminal: false }
            },
            {
                name: "canonical true and legacy false collision",
                patch: { startViaTerminal: true, start_via_terminal: false }
            },
            {
                name: "canonical false and legacy true collision",
                patch: { startViaTerminal: false, start_via_terminal: true }
            }
        ];

        for (const fixture of fixtures) {
            // These keys used to be passthrough leaves serialized after the typed core. Keep that
            // historical ordering in the seed so the first load proves the row canonicalizes once.
            const raw = JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeLoad = totalChanges(database);

            const loaded = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(loaded.configSchemaVersion, 1, fixture.name);
            assert.equal(Object.hasOwn(loaded, "start_via_terminal"), false, `${fixture.name}: the alias is dropped`);
            assert.equal(
                Object.hasOwn(loaded, "startViaTerminal"),
                Object.hasOwn(fixture.patch, "startViaTerminal"),
                `${fixture.name}: startViaTerminal presence`
            );
            if (Object.hasOwn(fixture.patch, "startViaTerminal")) {
                assert.equal(loaded.startViaTerminal, fixture.patch.startViaTerminal, fixture.name);
            }

            const canonicalRaw = readConfigRow(database)!;
            assert.notEqual(canonicalRaw, raw, `${fixture.name}: known-field ordering canonicalizes once`);
            assert.equal(totalChanges(database), beforeLoad + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, loaded, `${fixture.name}: restart returns the same config`);
            assert.equal(readConfigRow(database), canonicalRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted start-via-terminal corruption is repaired per leaf once and restart-stabilizes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-start-terminal-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_START_VIA_TERMINAL_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, boolean>;
        }> = [
            {
                name: "malformed canonical-only value",
                patch: { startViaTerminal: { marker: canary } },
                expected: {}
            },
            {
                name: "malformed legacy-only value",
                patch: { start_via_terminal: { marker: canary } },
                expected: {}
            },
            {
                name: "malformed canonical next to a healthy legacy sibling",
                patch: { startViaTerminal: { marker: canary }, start_via_terminal: false },
                expected: {}
            },
            {
                name: "healthy canonical survives malformed legacy sibling",
                patch: { startViaTerminal: true, start_via_terminal: { marker: canary } },
                expected: { startViaTerminal: true }
            },
            {
                name: "both malformed spellings",
                patch: {
                    startViaTerminal: { marker: canary },
                    start_via_terminal: [canary]
                },
                expected: {}
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", fixture.name);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            for (const key of ["startViaTerminal", "start_via_terminal"] as const) {
                assert.equal(
                    Object.hasOwn(repaired, key),
                    Object.hasOwn(fixture.expected, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.expected, key)) assert.equal(repaired[key], fixture.expected[key]);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: the historical row is rewritten`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: raw poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: repair writes exactly once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns the repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Auto Lock rows are retired on first load", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-auto-lock-retire-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_AUTO_LOCK_MAC_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        // Every shape an older build could have saved. Each one must still boot, with the setting gone.
        const fixtures: Array<{ name: string; patch: Record<string, unknown> }> = [
            { name: "canonical-only value", patch: { autoLockMac: true } },
            { name: "legacy-only value", patch: { auto_lock_mac: false } },
            { name: "duplicate values", patch: { autoLockMac: true, auto_lock_mac: true } },
            { name: "opposing collision", patch: { autoLockMac: true, auto_lock_mac: false } },
            { name: "reverse opposing collision", patch: { autoLockMac: false, auto_lock_mac: true } },
            {
                name: "malformed canonical with legacy sibling",
                patch: { autoLockMac: { marker: canary }, auto_lock_mac: false }
            },
            {
                name: "canonical with malformed legacy sibling",
                patch: { autoLockMac: true, auto_lock_mac: { marker: canary } }
            },
            { name: "malformed canonical-only value", patch: { autoLockMac: { marker: canary } } },
            { name: "malformed legacy-only value", patch: { auto_lock_mac: { marker: canary } } },
            { name: "both malformed spellings", patch: { autoLockMac: { marker: canary }, auto_lock_mac: [canary] } }
        ];

        for (const fixture of fixtures) {
            seedConfigRow(database, JSON.stringify({ ...base, ...fixture.patch }));
            const beforeLoad = totalChanges(database);
            const reports: number[] = [];

            const loaded = new DrizzleConfigStore(
                database.connection,
                fieldCount => reports.push(fieldCount)
            ).getConfig() as Record<string, unknown>;
            assert.equal(loaded.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(loaded.setupState, "complete", fixture.name);
            assert.equal(loaded.socketPort, 4321, `${fixture.name}: unrelated state survives`);

            const loadedRaw = readConfigRow(database)!;
            for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
                assert.equal(Object.hasOwn(loaded, key), false, `${fixture.name}: ${key} is gone from config`);
                assert.equal(loadedRaw.includes(key), false, `${fixture.name}: ${key} is gone from the saved row`);
            }
            assert.equal(loadedRaw.includes(canary), false, `${fixture.name}: the stored value is not kept`);
            assert.equal(
                readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
                undefined,
                `${fixture.name}: nothing is moved to the recovery row`
            );
            assert.deepEqual(reports, [], `${fixture.name}: no recovery-storage warning is reported`);
            assert.equal(totalChanges(database), beforeLoad + 1, `${fixture.name}: first load writes exactly once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, loaded, `${fixture.name}: restart returns the same config`);
            assert.equal(readConfigRow(database), loadedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted custom-certificate rows drop the alias and repair malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-custom-certificate-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_CUSTOM_CERTIFICATE_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, boolean>;
        }> = [
            {
                name: "healthy canonical-only value",
                patch: { useCustomCertificate: true },
                expected: { useCustomCertificate: true }
            },
            {
                name: "healthy legacy-only value",
                patch: { use_custom_certificate: false },
                expected: {}
            },
            {
                name: "healthy duplicate values",
                patch: { useCustomCertificate: true, use_custom_certificate: true },
                expected: { useCustomCertificate: true }
            },
            {
                name: "healthy opposing collision",
                patch: { useCustomCertificate: true, use_custom_certificate: false },
                expected: { useCustomCertificate: true }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { useCustomCertificate: false, use_custom_certificate: true },
                expected: { useCustomCertificate: false }
            },
            {
                name: "malformed canonical next to a healthy legacy sibling",
                patch: { useCustomCertificate: { marker: canary }, use_custom_certificate: false },
                expected: {}
            },
            {
                name: "healthy canonical survives malformed legacy sibling",
                patch: { useCustomCertificate: true, use_custom_certificate: { marker: canary } },
                expected: { useCustomCertificate: true }
            },
            {
                name: "malformed canonical-only value",
                patch: { useCustomCertificate: { marker: canary } },
                expected: {}
            },
            {
                name: "malformed legacy-only value",
                patch: { use_custom_certificate: { marker: canary } },
                expected: {}
            },
            {
                name: "both malformed spellings",
                patch: { useCustomCertificate: { marker: canary }, use_custom_certificate: [canary] },
                expected: {}
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<
                string,
                unknown
            >;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", fixture.name);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            for (const key of ["useCustomCertificate", "use_custom_certificate"] as const) {
                assert.equal(
                    Object.hasOwn(repaired, key),
                    Object.hasOwn(fixture.expected, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.expected, key)) assert.equal(repaired[key], fixture.expected[key]);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: the historical row is rewritten`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: raw poison is not retained`);
            assert.equal(
                totalChanges(database),
                beforeRepair + 1,
                `${fixture.name}: first load writes exactly once`
            );

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns the repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Hide Dock rows drop the alias and repair malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-hide-dock-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_HIDE_DOCK_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, boolean>;
        }> = [
            {
                name: "healthy legacy-only value",
                patch: { hide_dock_icon: false },
                expected: {}
            },
            {
                name: "healthy opposing collision",
                patch: { hideDockIcon: true, hide_dock_icon: false },
                expected: { hideDockIcon: true }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { hideDockIcon: false, hide_dock_icon: true },
                expected: { hideDockIcon: false }
            },
            {
                name: "malformed canonical next to a healthy legacy sibling",
                patch: { hideDockIcon: { marker: canary }, hide_dock_icon: false },
                expected: {}
            },
            {
                name: "healthy canonical survives malformed legacy sibling",
                patch: { hideDockIcon: true, hide_dock_icon: { marker: canary } },
                expected: { hideDockIcon: true }
            },
            {
                name: "malformed canonical-only value",
                patch: { hideDockIcon: { marker: canary } },
                expected: {}
            },
            {
                name: "malformed legacy-only value",
                patch: { hide_dock_icon: { marker: canary } },
                expected: {}
            },
            {
                name: "both malformed spellings",
                patch: { hideDockIcon: { marker: canary }, hide_dock_icon: [canary] },
                expected: {}
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<
                string,
                unknown
            >;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", fixture.name);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            for (const key of ["hideDockIcon", "hide_dock_icon"] as const) {
                assert.equal(
                    Object.hasOwn(repaired, key),
                    Object.hasOwn(fixture.expected, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.expected, key)) assert.equal(repaired[key], fixture.expected[key]);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: the historical row is rewritten`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: raw poison is not retained`);
            assert.equal(
                totalChanges(database),
                beforeRepair + 1,
                `${fixture.name}: first load writes exactly once`
            );

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns the repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted start-minimized rows drop the alias and repair malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-start-minimized-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_START_MINIMIZED_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, boolean>;
        }> = [
            {
                name: "healthy legacy-only value",
                patch: { start_minimized: false },
                expected: {}
            },
            {
                name: "healthy opposing collision",
                patch: { startMinimized: true, start_minimized: false },
                expected: { startMinimized: true }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { startMinimized: false, start_minimized: true },
                expected: { startMinimized: false }
            },
            {
                name: "malformed canonical next to a healthy legacy sibling",
                patch: { startMinimized: { marker: canary }, start_minimized: false },
                expected: {}
            },
            {
                name: "healthy canonical survives malformed legacy sibling",
                patch: { startMinimized: true, start_minimized: { marker: canary } },
                expected: { startMinimized: true }
            },
            {
                name: "malformed canonical-only value",
                patch: { startMinimized: { marker: canary } },
                expected: {}
            },
            {
                name: "malformed legacy-only value",
                patch: { start_minimized: { marker: canary } },
                expected: {}
            },
            {
                name: "both malformed spellings",
                patch: { startMinimized: { marker: canary }, start_minimized: [canary] },
                expected: {}
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<
                string,
                unknown
            >;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", fixture.name);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            for (const key of ["startMinimized", "start_minimized"] as const) {
                assert.equal(
                    Object.hasOwn(repaired, key),
                    Object.hasOwn(fixture.expected, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.expected, key)) assert.equal(repaired[key], fixture.expected[key]);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: the historical row is rewritten`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: raw poison is not retained`);
            assert.equal(
                totalChanges(database),
                beforeRepair + 1,
                `${fixture.name}: first load writes exactly once`
            );

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns the repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted FaceTime-calling rows drop the alias and repair malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-facetime-calling-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_FACETIME_CALLING_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, boolean>;
        }> = [
            {
                name: "healthy legacy-only value",
                patch: { facetime_calling: false },
                expected: {}
            },
            {
                name: "healthy opposing collision",
                patch: { facetimeCalling: true, facetime_calling: false },
                expected: { facetimeCalling: true }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { facetimeCalling: false, facetime_calling: true },
                expected: { facetimeCalling: false }
            },
            {
                name: "malformed canonical next to a healthy legacy sibling",
                patch: { facetimeCalling: { marker: canary }, facetime_calling: false },
                expected: {}
            },
            {
                name: "healthy canonical survives malformed legacy sibling",
                patch: { facetimeCalling: true, facetime_calling: { marker: canary } },
                expected: { facetimeCalling: true }
            },
            {
                name: "malformed canonical-only value",
                patch: { facetimeCalling: { marker: canary } },
                expected: {}
            },
            {
                name: "malformed legacy-only value",
                patch: { facetime_calling: { marker: canary } },
                expected: {}
            },
            {
                name: "both malformed spellings",
                patch: { facetimeCalling: { marker: canary }, facetime_calling: [canary] },
                expected: {}
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<
                string,
                unknown
            >;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", fixture.name);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            for (const key of ["facetimeCalling", "facetime_calling"] as const) {
                assert.equal(
                    Object.hasOwn(repaired, key),
                    Object.hasOwn(fixture.expected, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.expected, key)) assert.equal(repaired[key], fixture.expected[key]);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: the historical row is rewritten`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: raw poison is not retained`);
            assert.equal(
                totalChanges(database),
                beforeRepair + 1,
                `${fixture.name}: first load writes exactly once`
            );

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns the repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted proxy corruption is discarded once and the repaired row is restart-stable", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-proxy-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_PROXY_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, unknown>;
        }> = [
            {
                name: "canonical LAN-shaped array",
                patch: { proxyService: ["lan-url"] },
                expected: {}
            },
            {
                name: "legacy LAN-shaped array",
                patch: { proxy_service: ["lan-url"] },
                expected: {}
            },
            {
                name: "malformed canonical shadows a valid LAN alias",
                patch: { proxyService: { marker: canary }, proxy_service: "lan-url" },
                expected: {}
            },
            {
                name: "valid canonical survives a malformed alias",
                patch: { proxyService: "Zrok", proxy_service: { marker: canary } },
                expected: { proxyService: "Zrok" }
            },
            {
                name: "both malformed spellings",
                patch: { proxyService: true, proxy_service: 42 },
                expected: {}
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const first = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(first.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(first.setupState, "complete", fixture.name);
            assert.equal(first.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            for (const key of ["proxyService", "proxy_service"] as const) {
                assert.equal(
                    Object.hasOwn(first, key),
                    Object.hasOwn(fixture.expected, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.expected, key)) assert.equal(first[key], fixture.expected[key]);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: the historical row is rewritten`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: raw poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: repair writes exactly once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, first, `${fixture.name}: restart returns the same config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const legacyRaw = JSON.stringify({
            socketPort: 7654,
            tutorial_is_done: true,
            proxy_service: ["lan-url"]
        });
        seedConfigRow(database, legacyRaw);
        const legacy = new DrizzleConfigStore(database.connection).getConfig();
        assert.equal(legacy.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION);
        assert.equal(legacy.setupState, "complete");
        assert.equal(legacy.socketPort, 7654);
        assert.equal(Object.hasOwn(legacy, "proxy_service"), false);
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("malformed and future config rows throw without changing their raw bytes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-invalid-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const invalidRows = [
            "{not-json",
            JSON.stringify({ configSchemaVersion: 1 }),
            JSON.stringify({ configSchemaVersion: 1, setupState: "done", socketPort: 5555 }),
            JSON.stringify({ configSchemaVersion: 2, setupState: "complete", socketPort: 6666 })
        ];

        for (const raw of invalidRows) {
            seedConfigRow(database, raw);
            const beforeChanges = totalChanges(database);

            assert.throws(() => new DrizzleConfigStore(database.connection));
            assert.equal(readConfigRow(database), raw, "failed migration must preserve the exact recovery row");
            assert.equal(totalChanges(database), beforeChanges, "failed migration must not write");
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted final compatibility fields retire Zrok tokens and aliases without changing enablement authority", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-final-known-fields-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const fixtures = [
            {
                name: "unversioned row with malformed projection metadata",
                source: {
                    socketPort: 4321,
                    tutorial_is_done: true,
                    config_schema_version: 2,
                    setup_state: "pending",
                    cloudflare_ddns_api_token: "V0_CLOUDFLARE_ALIAS_CANARY",
                    message_backup_smb_password: "V0_SMB_ALIAS_CANARY",
                    enableZrok: true,
                    enable_zrok: false,
                    zrokToken: "v0-canonical-zrok-token",
                    zrok_token: "v0-legacy-zrok-token"
                },
                expectedSetupState: "complete"
            },
            {
                name: "current row with healthy projection metadata",
                source: {
                    ...DEFAULT_CONFIG,
                    setupState: "complete" as const,
                    socketPort: 5678,
                    config_schema_version: 1,
                    setup_state: "required",
                    cloudflare_ddns_api_token: "V1_CLOUDFLARE_ALIAS_CANARY",
                    message_backup_smb_password: "V1_SMB_ALIAS_CANARY",
                    enableZrok: false,
                    enable_zrok: true,
                    zrokToken: "v1-canonical-zrok-token",
                    zrok_token: "v1-legacy-zrok-token"
                },
                expectedSetupState: "complete"
            }
        ] as const;

        for (const fixture of fixtures) {
            const raw = JSON.stringify(fixture.source);
            seedConfigRow(database, raw);
            const beforeLoad = totalChanges(database);

            const loaded = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(loaded.configSchemaVersion, 1, fixture.name);
            assert.equal(loaded.setupState, fixture.expectedSetupState, `${fixture.name}: canonical setup authority`);
            for (const key of [
                "config_schema_version",
                "setup_state",
                "cloudflare_ddns_api_token",
                "message_backup_smb_password",
                "enable_zrok"
            ] as const) {
                assert.equal(Object.hasOwn(loaded, key), false, `${fixture.name}: ${key} is dropped`);
            }
            assert.equal(loaded.enableZrok, fixture.source.enableZrok, `${fixture.name}: canonical Zrok enablement`);
            assert.equal(Object.hasOwn(loaded, "zrokToken"), false, `${fixture.name}: canonical token retired`);
            assert.equal(Object.hasOwn(loaded, "zrok_token"), false, `${fixture.name}: alias token retired`);
            assert.equal(Object.hasOwn(loaded, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: first load rewrites the stale row`);
            assert.equal(repairedRaw.includes("CLOUDFLARE_ALIAS_CANARY"), false, fixture.name);
            assert.equal(repairedRaw.includes("SMB_ALIAS_CANARY"), false, fixture.name);
            assert.equal(repairedRaw.includes(String(fixture.source.zrokToken)), false, fixture.name);
            assert.equal(repairedRaw.includes(String(fixture.source.zrok_token)), false, fixture.name);
            assert.equal(
                (JSON.parse(readRawConfigStoreRow(database, "secrets")!) as Record<string, unknown>)
                    .__bbd_plaintext_purge_pending_v1__,
                "1",
                `${fixture.name}: token retirement schedules physical purge`
            );
            assert.equal(totalChanges(database), beforeLoad + 4, `${fixture.name}: atomic retirement plus repair`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, loaded, `${fixture.name}: reopen returns the same config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: reopen is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: reopen performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("malformed persisted Zrok enablement fails, a malformed alias is dropped, and retired tokens are erased", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-active-zrok-invalid-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const raw = JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", enableZrok: "true" });
        seedConfigRow(database, raw);
        const beforeLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /enableZrok/,
            "enableZrok: malformed active state fails closed"
        );
        assert.equal(readConfigRow(database), raw, "enableZrok: the exact recovery row remains available");
        assert.equal(totalChanges(database), beforeLoad, "enableZrok: rejected load performs no write");

        seedConfigRow(database, JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", enable_zrok: 1 }));
        const aliasLoaded = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
        assert.equal(Object.hasOwn(aliasLoaded, "enableZrok"), false, "enable_zrok: a malformed alias is not copied");
        assert.equal(readConfigRow(database)!.includes("enable_zrok"), false, "enable_zrok: it is durably dropped");

        const tokenFixtures: ReadonlyArray<readonly [string, unknown]> = [
            ["zrokToken", { token: "canonical" }],
            ["zrok_token", ["legacy"]]
        ];
        for (const [key, value] of tokenFixtures) {
            seedConfigRow(database, JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", [key]: value }));
            const loaded = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(Object.hasOwn(loaded, key), false, `${key}: retired value has no runtime authority`);
            assert.equal(readConfigRow(database)!.includes(key), false, `${key}: retired value is durably erased`);
            assert.equal(
                (JSON.parse(readRawConfigStoreRow(database, "secrets")!) as Record<string, unknown>)
                    .__bbd_plaintext_purge_pending_v1__,
                "1",
                `${key}: physical purge is scheduled`
            );
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted identity and retired Zrok cleanup rewrites v0/v1 rows once and is restart-stable", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-retired-fields-cleanup-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const identityKeys = ["computerId", "computer_id", "detectedImessage", "detected_imessage"] as const;
        const retiredZrokKeys = [
            "zrokReserveTunnel",
            "zrok_reserve_tunnel",
            "zrokReservedName",
            "zrok_reserved_name"
        ] as const;
        const fixtures = [
            {
                name: "unversioned safe canonical-false row",
                source: {
                    socketPort: 4321,
                    tutorial_is_done: true,
                    tunnelProvider: "zrok",
                    enableZrok: true,
                    proxyService: "Zrok",
                    zrokReserveTunnel: false,
                    zrok_reserve_tunnel: true,
                    computerId: "canonical-computer-v0",
                    computer_id: "legacy-computer-v0",
                    detectedImessage: "canonical-v0@example.test",
                    detected_imessage: "legacy-v0@example.test"
                },
                expectedTunnelProvider: "zrok",
                expectedEnableZrok: true,
                expectedProxyService: "Zrok"
            },
            {
                name: "current alias-only true row",
                source: {
                    ...DEFAULT_CONFIG,
                    setupState: "complete" as const,
                    socketPort: 4321,
                    tunnelProvider: "zrok" as const,
                    tunnel_provider: "zrok",
                    enableZrok: true,
                    enable_zrok: true,
                    proxyService: "Zrok",
                    proxy_service: "Zrok",
                    zrok_reserve_tunnel: true,
                    zrok_reserved_name: "legacy-reserved-name",
                    computerId: "canonical-computer-v1",
                    computer_id: "legacy-computer-v1",
                    detectedImessage: "canonical-v1@example.test",
                    detected_imessage: "legacy-v1@example.test"
                },
                expectedTunnelProvider: "none",
                expectedEnableZrok: false,
                expectedProxyService: null
            },
            {
                name: "current name-only reserved row",
                source: {
                    ...DEFAULT_CONFIG,
                    setupState: "complete" as const,
                    socketPort: 4321,
                    tunnelProvider: "zrok" as const,
                    tunnel_provider: "zrok",
                    enableZrok: true,
                    enable_zrok: true,
                    proxyService: "Zrok",
                    proxy_service: "Zrok",
                    zrok_reserved_name: "legacy-reserved-name",
                    computerId: "canonical-computer-name-only",
                    computer_id: "legacy-computer-name-only",
                    detectedImessage: "canonical-name-only@example.test",
                    detected_imessage: "legacy-name-only@example.test"
                },
                expectedTunnelProvider: "none",
                expectedEnableZrok: false,
                expectedProxyService: null
            }
        ];

        for (const fixture of fixtures) {
            const sourceBeforeMigration = structuredClone(fixture.source);
            const directlyMigrated = migrateConfigPayload(fixture.source, "persisted") as Record<string, unknown>;
            assert.deepEqual(
                fixture.source,
                sourceBeforeMigration,
                `${fixture.name}: pure migration leaves its v0/v1 input unchanged`
            );
            assert.deepEqual(
                migrateConfigPayload(directlyMigrated, "persisted"),
                directlyMigrated,
                `${fixture.name}: pure migration is idempotent`
            );

            const seededRaw = JSON.stringify(fixture.source);
            seedConfigRow(database, seededRaw);
            const beforeFirstLoad = totalChanges(database);

            const loaded = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.deepEqual(loaded, directlyMigrated, `${fixture.name}: storage returns the pure migration result`);
            assert.equal(loaded.configSchemaVersion, 1, `${fixture.name}: schema remains version 1`);
            for (const key of identityKeys) {
                assert.equal(Object.hasOwn(loaded, key), false, `${fixture.name}: in-memory ${key} is absent`);
            }
            for (const key of retiredZrokKeys) {
                assert.equal(Object.hasOwn(loaded, key), false, `${fixture.name}: in-memory ${key} is absent`);
            }
            assert.equal(loaded.tunnelProvider, fixture.expectedTunnelProvider, `${fixture.name}: provider authority`);
            assert.equal(loaded.enableZrok, fixture.expectedEnableZrok, `${fixture.name}: admission authority`);
            assert.equal(loaded.proxyService, fixture.expectedProxyService, `${fixture.name}: dashboard authority`);
            assert.equal(Object.hasOwn(loaded, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(
                readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
                undefined,
                `${fixture.name}: retired identity/Zrok inputs follow cleanup rather than quarantine`
            );

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, seededRaw, `${fixture.name}: first load rewrites the stale row`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            for (const key of identityKeys) {
                assert.equal(Object.hasOwn(repairedRow, key), false, `${fixture.name}: durable ${key} is absent`);
            }
            for (const key of retiredZrokKeys) {
                assert.equal(Object.hasOwn(repairedRow, key), false, `${fixture.name}: durable ${key} is absent`);
            }
            assert.equal(totalChanges(database), beforeFirstLoad + 1, `${fixture.name}: first load writes exactly once`);

            const beforeSecondLoad = totalChanges(database);
            const restarted = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(restarted, loaded, `${fixture.name}: second load returns the repaired state`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: second load is byte-stable`);
            assert.equal(totalChanges(database), beforeSecondLoad, `${fixture.name}: second load performs no write`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// A persisted load leaves one spelling for every setting (round 7 step B) and rewrites the row only when
// that changes it. fixtures/configSpellings.ts lists every alias and production's stored key names.

function withTemporaryDatabase(prefix: string, body: (database: TestApplicationDatabase) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        body(database);
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function snakeCaseKeys(raw: string): string[] {
    return Object.keys(JSON.parse(raw) as Record<string, unknown>).filter(key => key.includes("_"));
}

test("a production-shaped row of 45 camelCase keys loads byte-identical and is not rewritten", () => {
    withTemporaryDatabase("bbd-cfg-production-shape-", database => {
        const raw = JSON.stringify(productionShapedConfigRow());
        seedConfigRow(database, raw);
        const beforeLoad = totalChanges(database);

        const loaded = new DrizzleConfigStore(database.connection).getConfig();

        assert.equal(JSON.stringify(loaded), raw, "the loaded config is exactly the stored row");
        assert.equal(readConfigRow(database), raw, "the stored row keeps its bytes");
        const quarantine = readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY);
        assert.equal(quarantine, undefined, "nothing is quarantined");
        assert.equal(totalChanges(database), beforeLoad, "the load performs no write");
    });
});

test("a fresh install stores no snake_case key, and the next open performs no write", () => {
    withTemporaryDatabase("bbd-cfg-fresh-spelling-", database => {
        const fresh = new DrizzleConfigStore(database.connection).getConfig();
        const raw = readConfigRow(database)!;
        assert.equal(fresh.setupState, "required", "a fresh install still asks for setup");
        assert.deepEqual(snakeCaseKeys(raw), [], "the first row holds camelCase keys only");

        const beforeReopen = totalChanges(database);
        assert.deepEqual(new DrizzleConfigStore(database.connection).getConfig(), fresh);
        assert.equal(readConfigRow(database), raw, "the row keeps its bytes");
        assert.equal(totalChanges(database), beforeReopen, "the second open performs no write");
    });
});

test("every stored alias is collapsed by one rewrite that later opens leave byte-stable", () => {
    withTemporaryDatabase("bbd-cfg-alias-collapse-", database => {
        const canary = "PERSISTED_ALIAS_DB_CANARY";
        const base: Record<string, unknown> = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 2345 };
        for (const fixture of CONFIG_ALIAS_FIXTURES) {
            const withoutCanonical = { ...base };
            // A version-1 row must hold setupState, so that alias is only tested next to it.
            if (fixture.canonical !== "setupState") delete withoutCanonical[fixture.canonical];
            const withCanonical = { ...base, [fixture.canonical]: fixture.canonicalValue };
            const rows: Array<readonly [string, Record<string, unknown>]> = [
                ["alias only", { ...withoutCanonical, [fixture.alias]: fixture.aliasValue }],
                ["both spellings", { ...withCanonical, [fixture.alias]: fixture.aliasValue }],
                ["malformed alias", { ...withCanonical, [fixture.alias]: { marker: canary } }]
            ];
            for (const [name, row] of rows) {
                const label = `${fixture.alias} (${name})`;
                seedConfigRow(database, JSON.stringify(row));
                const beforeLoad = totalChanges(database);

                const loaded = new DrizzleConfigStore(database.connection).getConfig();
                assert.deepEqual(loaded, migrateConfigPayload(row, "persisted"), `${label}: same as the pure load`);
                const rewritten = readConfigRow(database)!;
                assert.deepEqual(snakeCaseKeys(rewritten), [], `${label}: no alias is stored`);
                assert.equal(rewritten.includes(canary), false, `${label}: the malformed value is not kept`);
                assert.equal(totalChanges(database), beforeLoad + 1, `${label}: the first load writes once`);

                const beforeReopen = totalChanges(database);
                assert.deepEqual(new DrizzleConfigStore(database.connection).getConfig(), loaded, `${label}: restart`);
                assert.equal(readConfigRow(database), rewritten, `${label}: restart is byte-stable`);
                assert.equal(totalChanges(database), beforeReopen, `${label}: restart performs no write`);
            }
        }
    });
});

test("a malformed stored camelCase value next to a valid alias stops the open and keeps the row exact", () => {
    withTemporaryDatabase("bbd-cfg-alias-strict-", database => {
        const base: Record<string, unknown> = { ...DEFAULT_CONFIG, setupState: "complete" };
        // Settings without a default are optional and repaired instead; coerceLegacy resets an unknown
        // autoStartMethod to "unset".
        const fixtures = CONFIG_ALIAS_FIXTURES.filter(
            fixture => Object.hasOwn(DEFAULT_CONFIG, fixture.canonical) && fixture.canonical !== "autoStartMethod"
        );
        assert.equal(fixtures.length, 41);
        for (const fixture of fixtures) {
            const row = { ...base, [fixture.canonical]: { malformed: true }, [fixture.alias]: fixture.aliasValue };
            const raw = JSON.stringify(row);
            seedConfigRow(database, raw);
            const beforeLoad = totalChanges(database);
            assert.throws(
                () => new DrizzleConfigStore(database.connection),
                fixture.canonical === "configSchemaVersion" ? Error : new RegExp(fixture.canonical),
                `${fixture.canonical}: the open fails`
            );
            assert.equal(readConfigRow(database), raw, `${fixture.canonical}: the recovery row stays exact`);
            assert.equal(totalChanges(database), beforeLoad, `${fixture.canonical}: the failed open performs no write`);
        }
    });
});

test("the retired-Zrok cleanup of an alias-only row stores camelCase keys only", () => {
    withTemporaryDatabase("bbd-cfg-alias-zrok-", database => {
        seedConfigRow(
            database,
            JSON.stringify({
                ...DEFAULT_CONFIG,
                setupState: "complete",
                tunnel_provider: "zrok",
                enable_zrok: true,
                proxy_service: "Zrok",
                zrok_reserve_tunnel: true
            })
        );
        const loaded = new DrizzleConfigStore(database.connection).getConfig();
        assert.equal(loaded.tunnelProvider, "none", "Zrok is no longer the tunnel");
        assert.equal(loaded.enableZrok, false, "Zrok admission is off");
        assert.equal(loaded.proxyService, null, "the Zrok label is cleared");
        const rewritten = readConfigRow(database)!;
        assert.deepEqual(snakeCaseKeys(rewritten), [], "no alias or retired key is written back");

        const beforeReopen = totalChanges(database);
        new DrizzleConfigStore(database.connection);
        assert.equal(readConfigRow(database), rewritten, "restart is byte-stable");
        assert.equal(totalChanges(database), beforeReopen, "restart performs no write");
    });
});
