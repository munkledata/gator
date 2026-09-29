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
    type Config,
    CURRENT_CONFIG_SCHEMA_VERSION,
    DEFAULT_CONFIG,
    migrateConfigPayload
} from "../src/config/configSchema";
import { sanitizeConfig } from "../src/config/sanitize";
import {
    CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS,
    CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
} from "../src/config/cloudflareDdnsPolicy";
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

test("retired Zrok token storage strips atomically, schedules purge, and completes only afterward", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-retired-zrok-token-storage-"));
    const database = new TestApplicationDatabase(path.join(dir, "config.db"));
    try {
        const store = new DrizzleConfigStore(database.connection);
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

        await assert.rejects(store.stripRetiredZrokTokenStorage(), /synthetic retired-zrok cleanup failure/);
        assert.equal(readConfigRow(database), configRaw, "the config redaction rolls back");
        assert.equal(readRawConfigStoreRow(database, "secrets"), secretsRaw, "the envelope redaction rolls back");
        assert.equal(
            readRawConfigStoreRow(database, CONFIG_UNKNOWN_QUARANTINE_KEY),
            quarantineRaw,
            "the quarantine redaction rolls back"
        );
        assert.equal(store.isRetiredZrokTokenCleanupComplete(), false);

        database.connection.sqlite.exec("DROP TRIGGER fail_retired_zrok_quarantine_update");
        const stripped = await store.stripRetiredZrokTokenStorage();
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
        assert.deepEqual(await store.stripRetiredZrokTokenStorage(), {
            removedConfigFields: 0,
            removedSecretEnvelopes: 0,
            removedQuarantineFields: 0,
            plaintextPurgePending: true
        });
        await assert.rejects(
            store.markRetiredZrokTokenCleanupComplete(),
            /cannot complete while plaintext purge is pending/
        );

        seedRawConfigStoreRow(
            database,
            "secrets",
            JSON.stringify({ password: SYNTHETIC_SIBLING_SECRET_ENVELOPE })
        );
        await store.markRetiredZrokTokenCleanupComplete();
        assert.equal(store.isRetiredZrokTokenCleanupComplete(), true);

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

        const reopened = new DrizzleConfigStore(database.connection);
        assert.equal(reopened.isRetiredZrokTokenCleanupComplete(), false, "reappearing state resets completion");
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

test("healthy persisted proxy aliases survive while collisions retire to canonical once", () => {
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
                expected: { proxy_service: "Dynamic DNS" }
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

test("healthy persisted start-via-terminal aliases and collisions survive a stable rewrite", () => {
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
            for (const key of ["startViaTerminal", "start_via_terminal"] as const) {
                assert.equal(
                    Object.hasOwn(loaded, key),
                    Object.hasOwn(fixture.patch, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.patch, key)) assert.equal(loaded[key], fixture.patch[key]);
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
                name: "malformed canonical preserves healthy legacy sibling",
                patch: { startViaTerminal: { marker: canary }, start_via_terminal: false },
                expected: { start_via_terminal: false }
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

test("persisted Auto Lock rows preserve healthy values and repair malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-auto-lock-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_AUTO_LOCK_MAC_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expected: Record<string, boolean>;
        }> = [
            {
                name: "healthy canonical-only value",
                patch: { autoLockMac: true },
                expected: { autoLockMac: true }
            },
            {
                name: "healthy legacy-only value",
                patch: { auto_lock_mac: false },
                expected: { auto_lock_mac: false }
            },
            {
                name: "healthy duplicate values",
                patch: { autoLockMac: true, auto_lock_mac: true },
                expected: { autoLockMac: true, auto_lock_mac: true }
            },
            {
                name: "healthy opposing collision",
                patch: { autoLockMac: true, auto_lock_mac: false },
                expected: { autoLockMac: true, auto_lock_mac: false }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { autoLockMac: false, auto_lock_mac: true },
                expected: { autoLockMac: false, auto_lock_mac: true }
            },
            {
                name: "malformed canonical preserves healthy legacy sibling",
                patch: { autoLockMac: { marker: canary }, auto_lock_mac: false },
                expected: { auto_lock_mac: false }
            },
            {
                name: "healthy canonical survives malformed legacy sibling",
                patch: { autoLockMac: true, auto_lock_mac: { marker: canary } },
                expected: { autoLockMac: true }
            },
            {
                name: "malformed canonical-only value",
                patch: { autoLockMac: { marker: canary } },
                expected: {}
            },
            {
                name: "malformed legacy-only value",
                patch: { auto_lock_mac: { marker: canary } },
                expected: {}
            },
            {
                name: "both malformed spellings",
                patch: { autoLockMac: { marker: canary }, auto_lock_mac: [canary] },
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
            for (const key of ["autoLockMac", "auto_lock_mac"] as const) {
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

test("persisted custom-certificate rows preserve healthy values and repair malformed leaves once", () => {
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
                expected: { use_custom_certificate: false }
            },
            {
                name: "healthy duplicate values",
                patch: { useCustomCertificate: true, use_custom_certificate: true },
                expected: { useCustomCertificate: true, use_custom_certificate: true }
            },
            {
                name: "healthy opposing collision",
                patch: { useCustomCertificate: true, use_custom_certificate: false },
                expected: { useCustomCertificate: true, use_custom_certificate: false }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { useCustomCertificate: false, use_custom_certificate: true },
                expected: { useCustomCertificate: false, use_custom_certificate: true }
            },
            {
                name: "malformed canonical preserves healthy legacy sibling",
                patch: { useCustomCertificate: { marker: canary }, use_custom_certificate: false },
                expected: { use_custom_certificate: false }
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

test("persisted Hide Dock rows preserve healthy values and repair malformed leaves once", () => {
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
                expected: { hide_dock_icon: false }
            },
            {
                name: "healthy opposing collision",
                patch: { hideDockIcon: true, hide_dock_icon: false },
                expected: { hideDockIcon: true, hide_dock_icon: false }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { hideDockIcon: false, hide_dock_icon: true },
                expected: { hideDockIcon: false, hide_dock_icon: true }
            },
            {
                name: "malformed canonical preserves healthy legacy sibling",
                patch: { hideDockIcon: { marker: canary }, hide_dock_icon: false },
                expected: { hide_dock_icon: false }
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

test("persisted start-minimized rows preserve healthy values and repair malformed leaves once", () => {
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
                expected: { start_minimized: false }
            },
            {
                name: "healthy opposing collision",
                patch: { startMinimized: true, start_minimized: false },
                expected: { startMinimized: true, start_minimized: false }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { startMinimized: false, start_minimized: true },
                expected: { startMinimized: false, start_minimized: true }
            },
            {
                name: "malformed canonical preserves healthy legacy sibling",
                patch: { startMinimized: { marker: canary }, start_minimized: false },
                expected: { start_minimized: false }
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

test("persisted FaceTime-calling rows preserve healthy values and repair malformed leaves once", () => {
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
                expected: { facetime_calling: false }
            },
            {
                name: "healthy opposing collision",
                patch: { facetimeCalling: true, facetime_calling: false },
                expected: { facetimeCalling: true, facetime_calling: false }
            },
            {
                name: "healthy reverse opposing collision",
                patch: { facetimeCalling: false, facetime_calling: true },
                expected: { facetimeCalling: false, facetime_calling: true }
            },
            {
                name: "malformed canonical preserves healthy legacy sibling",
                patch: { facetimeCalling: { marker: canary }, facetime_calling: false },
                expected: { facetime_calling: false }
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

test("persisted logging aliases preserve healthy collisions and repair malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-logging-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const specs = [
            { label: "persist logs", canonical: "persistLogs", alias: "persist_logs" },
            {
                label: "error-log ingestion",
                canonical: "errorLogIngestionEnabled",
                alias: "error_log_ingestion_enabled"
            }
        ] as const;
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };

        for (const spec of specs) {
            const canary = `PERSISTED_${spec.alias.toUpperCase()}_DB_CANARY`;
            const fixtures: Array<{
                name: string;
                patch: Record<string, unknown>;
                expectedCanonical: boolean;
                expectedAlias?: boolean;
            }> = [
                {
                    name: "healthy alias-only true",
                    patch: { [spec.alias]: true },
                    expectedCanonical: false,
                    expectedAlias: true
                },
                {
                    name: "healthy opposing collision",
                    patch: { [spec.canonical]: true, [spec.alias]: false },
                    expectedCanonical: true,
                    expectedAlias: false
                },
                {
                    name: "healthy reverse collision",
                    patch: { [spec.canonical]: false, [spec.alias]: true },
                    expectedCanonical: false,
                    expectedAlias: true
                },
                {
                    name: "malformed alias-only value",
                    patch: { [spec.alias]: { marker: canary } },
                    expectedCanonical: false
                },
                {
                    name: "healthy canonical survives malformed alias",
                    patch: { [spec.canonical]: true, [spec.alias]: [canary] },
                    expectedCanonical: true
                }
            ];

            for (const fixture of fixtures) {
                const context = `${spec.label}/${fixture.name}`;
                const raw = JSON.stringify({ ...base, ...fixture.patch });
                seedConfigRow(database, raw);
                const beforeRepair = totalChanges(database);

                const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<
                    string,
                    unknown
                >;
                assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, context);
                assert.equal(repaired.configSchemaVersion, 1, `${context}: schema version stays at 1`);
                assert.equal(repaired.setupState, "complete", `${context}: setup state survives`);
                assert.equal(repaired.socketPort, 4321, `${context}: unrelated state survives`);
                assert.equal(repaired[spec.canonical], fixture.expectedCanonical, `${context}: canonical value`);
                assert.equal(
                    Object.hasOwn(repaired, spec.alias),
                    fixture.expectedAlias !== undefined,
                    `${context}: alias presence`
                );
                if (fixture.expectedAlias !== undefined) {
                    assert.equal(repaired[spec.alias], fixture.expectedAlias, `${context}: alias value`);
                }

                const repairedRaw = readConfigRow(database)!;
                assert.notEqual(repairedRaw, raw, `${context}: historical row is canonicalized once`);
                assert.equal(repairedRaw.includes(canary), false, `${context}: poison is not retained`);
                assert.equal(totalChanges(database), beforeRepair + 1, `${context}: first load writes once`);

                const beforeReopen = totalChanges(database);
                const reopened = new DrizzleConfigStore(database.connection).getConfig();
                assert.deepEqual(reopened, repaired, `${context}: restart returns repaired config`);
                assert.equal(readConfigRow(database), repairedRaw, `${context}: restart is byte-stable`);
                assert.equal(totalChanges(database), beforeReopen, `${context}: restart performs no rewrite`);
            }

            const strictRaw = JSON.stringify({
                ...base,
                [spec.canonical]: { marker: canary },
                [spec.alias]: true
            });
            seedConfigRow(database, strictRaw);
            const beforeStrictLoad = totalChanges(database);
            assert.throws(
                () => new DrizzleConfigStore(database.connection),
                new RegExp(spec.canonical),
                `${spec.label}: malformed canonical runtime setting remains a boot error`
            );
            assert.equal(readConfigRow(database), strictRaw, `${spec.label}: recovery row remains exact`);
            assert.equal(totalChanges(database), beforeStrictLoad, `${spec.label}: rejected load does not write`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted auto-caffeinate alias preserves healthy collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-auto-caffeinate-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_AUTO_CAFFEINATE_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only true",
                patch: { auto_caffeinate: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy opposing collision",
                patch: { autoCaffeinate: true, auto_caffeinate: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy reverse collision",
                patch: { autoCaffeinate: false, auto_caffeinate: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only value",
                patch: { auto_caffeinate: { marker: canary } },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { autoCaffeinate: true, auto_caffeinate: [canary] },
                expectedCanonical: true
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
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.autoCaffeinate, fixture.expectedCanonical, `${fixture.name}: canonical`);
            assert.equal(
                Object.hasOwn(repaired, "auto_caffeinate"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.auto_caffeinate, fixture.expectedAlias, `${fixture.name}: alias value`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            autoCaffeinate: { marker: canary },
            auto_caffeinate: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /autoCaffeinate/,
            "malformed canonical runtime setting remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted message-backup enabled alias preserves booleans and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-message-backup-enabled-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_MESSAGE_BACKUP_ENABLED_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        // A historical alias-only row receives the canonical disabled default without promoting
        // the dashboard compatibility value into automatic scheduler admission.
        delete base.messageBackupEnabled;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only enabled",
                patch: { message_backup_enabled: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only disabled",
                patch: { message_backup_enabled: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy opposing collision",
                patch: { messageBackupEnabled: true, message_backup_enabled: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy reverse collision",
                patch: { messageBackupEnabled: false, message_backup_enabled: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only null",
                patch: { message_backup_enabled: null },
                expectedCanonical: false
            },
            {
                name: "malformed alias-only number",
                patch: { message_backup_enabled: 1 },
                expectedCanonical: false
            },
            {
                name: "malformed alias-only string",
                patch: { message_backup_enabled: "true" },
                expectedCanonical: false
            },
            {
                name: "malformed alias-only array",
                patch: { message_backup_enabled: [true] },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: {
                    messageBackupEnabled: true,
                    message_backup_enabled: { marker: canary }
                },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const directlyMigrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.equal(
                directlyMigrated.messageBackupEnabled,
                fixture.expectedCanonical,
                `${fixture.name}: direct migration preserves canonical authority`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.messageBackupEnabled,
                fixture.expectedCanonical,
                `${fixture.name}: canonical enablement`
            );
            assert.equal(
                Object.hasOwn(repaired, "message_backup_enabled"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.message_backup_enabled,
                    fixture.expectedAlias,
                    `${fixture.name}: independent alias enablement`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            messageBackupEnabled: { marker: canary },
            message_backup_enabled: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /messageBackupEnabled/,
            "malformed canonical enablement remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted message-backup destination alias preserves modes and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-message-backup-destination-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_MESSAGE_BACKUP_DESTINATION_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        // A historical alias-only row must receive the canonical default without promoting
        // the dashboard's independent compatibility value into runtime destination selection.
        delete base.messageBackupDestinationType;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: "folder" | "smb";
            expectedAlias?: "folder" | "smb";
        }> = [
            {
                name: "healthy alias-only folder",
                patch: { message_backup_destination_type: "folder" },
                expectedCanonical: "folder",
                expectedAlias: "folder"
            },
            {
                name: "healthy alias-only SMB",
                patch: { message_backup_destination_type: "smb" },
                expectedCanonical: "folder",
                expectedAlias: "smb"
            },
            {
                name: "healthy opposing collision",
                patch: {
                    messageBackupDestinationType: "folder",
                    message_backup_destination_type: "smb"
                },
                expectedCanonical: "folder",
                expectedAlias: "smb"
            },
            {
                name: "healthy reverse collision",
                patch: {
                    messageBackupDestinationType: "smb",
                    message_backup_destination_type: "folder"
                },
                expectedCanonical: "smb",
                expectedAlias: "folder"
            },
            {
                name: "malformed alias-only removed value",
                patch: { message_backup_destination_type: "ftp" },
                expectedCanonical: "folder"
            },
            {
                name: "malformed alias-only empty string",
                patch: { message_backup_destination_type: "" },
                expectedCanonical: "folder"
            },
            {
                name: "malformed alias-only wrong case",
                patch: { message_backup_destination_type: "SMB" },
                expectedCanonical: "folder"
            },
            {
                name: "malformed alias-only null",
                patch: { message_backup_destination_type: null },
                expectedCanonical: "folder"
            },
            {
                name: "malformed alias-only array",
                patch: { message_backup_destination_type: ["smb"] },
                expectedCanonical: "folder"
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: {
                    messageBackupDestinationType: "smb",
                    message_backup_destination_type: { marker: canary }
                },
                expectedCanonical: "smb"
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
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.messageBackupDestinationType,
                fixture.expectedCanonical,
                `${fixture.name}: canonical destination`
            );
            assert.equal(
                Object.hasOwn(repaired, "message_backup_destination_type"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.message_backup_destination_type,
                    fixture.expectedAlias,
                    `${fixture.name}: alias destination`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            messageBackupDestinationType: "ftp",
            message_backup_destination_type: "smb"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /messageBackupDestinationType/,
            "malformed canonical destination remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted message-backup folder-path alias preserves exact strings and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-message-backup-folder-path-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_MESSAGE_BACKUP_FOLDER_PATH_DB_CANARY";
        const hugePath = `/legacy/${"segment/".repeat(700)}`;
        assert.ok(hugePath.length > 4096, "the healthy fixture exercises the exact unbounded string contract");
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        // Model a genuinely alias-only historical row. The runtime canonical receives its own
        // empty default; a healthy compatibility path is never promoted into mount selection.
        delete base.messageBackupFolderPath;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: string;
            expectedAlias?: string;
        }> = [
            {
                name: "healthy alias-only empty path",
                patch: { message_backup_folder_path: "" },
                expectedCanonical: "",
                expectedAlias: ""
            },
            {
                name: "healthy alias-only exact relative whitespace and NUL path",
                patch: { message_backup_folder_path: "  ../legacy//folder\u0000  " },
                expectedCanonical: "",
                expectedAlias: "  ../legacy//folder\u0000  "
            },
            {
                name: "healthy alias-only path beyond 4,096 characters",
                patch: { message_backup_folder_path: hugePath },
                expectedCanonical: "",
                expectedAlias: hugePath
            },
            {
                name: "healthy opposing collision remains independent",
                patch: {
                    messageBackupFolderPath: "/canonical/../folder  ",
                    message_backup_folder_path: "  /legacy//folder"
                },
                expectedCanonical: "/canonical/../folder  ",
                expectedAlias: "  /legacy//folder"
            },
            {
                name: "malformed alias-only null",
                patch: { message_backup_folder_path: null },
                expectedCanonical: ""
            },
            {
                name: "malformed alias-only number",
                patch: { message_backup_folder_path: 42 },
                expectedCanonical: ""
            },
            {
                name: "malformed alias-only array",
                patch: { message_backup_folder_path: ["/legacy/folder"] },
                expectedCanonical: ""
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: {
                    messageBackupFolderPath: "/canonical/folder",
                    message_backup_folder_path: { marker: canary }
                },
                expectedCanonical: "/canonical/folder"
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const directlyMigrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.equal(
                directlyMigrated.messageBackupFolderPath,
                fixture.expectedCanonical,
                `${fixture.name}: direct migration applies only the canonical default`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.messageBackupFolderPath,
                fixture.expectedCanonical,
                `${fixture.name}: canonical folder path`
            );
            assert.equal(
                Object.hasOwn(repaired, "message_backup_folder_path"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.message_backup_folder_path,
                    fixture.expectedAlias,
                    `${fixture.name}: exact alias folder path`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            messageBackupFolderPath: { marker: canary },
            message_backup_folder_path: "/legacy/folder"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /messageBackupFolderPath/,
            "malformed canonical folder path remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the private recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted message-backup SMB URL alias preserves strings and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-message-backup-smb-url-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const malformedCanary = "PERSISTED_MESSAGE_BACKUP_SMB_URL_MALFORMED_DB_CANARY";
        const unsafeCanonical =
            "smb://canonical-user:SMB_URL_CANONICAL_RAW_PASSWORD_CANARY@canonical-nas/private-share";
        const unsafeAlias =
            "smb://legacy-user:SMB_URL_ALIAS_RAW_PASSWORD_CANARY@legacy-nas/private-share?token=private";
        const hugeUrl = `smb://nas/${"segment/".repeat(700)}`;
        assert.ok(hugeUrl.length > 4096, "the healthy fixture exercises the exact unbounded string contract");
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        // Model a genuinely alias-only historical row. The canonical runtime URL receives its own
        // empty default; neither a healthy nor an unsafe compatibility string is promoted to mounting.
        delete base.messageBackupSmbUrl;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: string;
            expectedAlias?: string;
            expectSanitizedUnsafeStrings?: boolean;
        }> = [
            {
                name: "healthy alias-only exact UNC spelling",
                patch: { message_backup_smb_url: "  \\\\Legacy-NAS\\Backup Folder\\  " },
                expectedCanonical: "",
                expectedAlias: "  \\\\Legacy-NAS\\Backup Folder\\  "
            },
            {
                name: "healthy alias-only URL beyond 4,096 characters",
                patch: { message_backup_smb_url: hugeUrl },
                expectedCanonical: "",
                expectedAlias: hugeUrl
            },
            {
                name: "healthy opposing spellings remain independent",
                patch: {
                    messageBackupSmbUrl: "SMB://Canonical-NAS:445/Backup Folder/Nightly/",
                    message_backup_smb_url: "//legacy-nas/backups/"
                },
                expectedCanonical: "SMB://Canonical-NAS:445/Backup Folder/Nightly/",
                expectedAlias: "//legacy-nas/backups/"
            },
            {
                name: "unsafe strings remain exact at rest but are suppressed from public config",
                patch: {
                    messageBackupSmbUrl: unsafeCanonical,
                    message_backup_smb_url: unsafeAlias
                },
                expectedCanonical: unsafeCanonical,
                expectedAlias: unsafeAlias,
                expectSanitizedUnsafeStrings: true
            },
            {
                name: "malformed alias-only null",
                patch: { message_backup_smb_url: null },
                expectedCanonical: ""
            },
            {
                name: "malformed alias-only number",
                patch: { message_backup_smb_url: 42 },
                expectedCanonical: ""
            },
            {
                name: "malformed alias-only array",
                patch: { message_backup_smb_url: ["//legacy-nas/backups"] },
                expectedCanonical: ""
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: {
                    messageBackupSmbUrl: "smb://canonical-nas/backups",
                    message_backup_smb_url: { marker: malformedCanary }
                },
                expectedCanonical: "smb://canonical-nas/backups"
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const directlyMigrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.equal(
                directlyMigrated.messageBackupSmbUrl,
                fixture.expectedCanonical,
                `${fixture.name}: direct migration preserves canonical authority`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.messageBackupSmbUrl,
                fixture.expectedCanonical,
                `${fixture.name}: exact canonical URL spelling`
            );
            assert.equal(
                Object.hasOwn(repaired, "message_backup_smb_url"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.message_backup_smb_url,
                    fixture.expectedAlias,
                    `${fixture.name}: exact alias URL spelling`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(
                repairedRaw.includes(malformedCanary),
                false,
                `${fixture.name}: malformed marker is not retained`
            );
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            if (fixture.expectSanitizedUnsafeStrings) {
                const durable = JSON.parse(repairedRaw) as Record<string, unknown>;
                assert.equal(durable.messageBackupSmbUrl, unsafeCanonical, "unsafe canonical bytes stay recoverable");
                assert.equal(durable.message_backup_smb_url, unsafeAlias, "unsafe alias bytes stay recoverable");
                assert.equal(repairedRaw.includes(unsafeCanonical), true, "canonical private URL remains exact in raw JSON");
                assert.equal(repairedRaw.includes(unsafeAlias), true, "alias private URL remains exact in raw JSON");
                const sanitized = sanitizeConfig(repaired as unknown as Config);
                assert.equal(sanitized.messageBackupSmbUrl, "", "unsafe canonical URL fails closed to unset");
                assert.equal(
                    Object.hasOwn(sanitized, "message_backup_smb_url"),
                    false,
                    "unsafe alias URL is omitted"
                );
                const publicJson = JSON.stringify(sanitized);
                assert.equal(publicJson.includes(unsafeCanonical), false);
                assert.equal(publicJson.includes(unsafeAlias), false);
            }

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            messageBackupSmbUrl: { marker: malformedCanary },
            message_backup_smb_url: "//legacy-nas/backups"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /messageBackupSmbUrl/,
            "malformed canonical SMB URL remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the private recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted message-backup SMB username alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-message-backup-smb-username-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_MESSAGE_BACKUP_SMB_USERNAME_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: string;
            expectedAlias?: string;
        }> = [
            {
                name: "healthy alias-only username",
                patch: { message_backup_smb_username: "  legacy user  " },
                expectedCanonical: "",
                expectedAlias: "  legacy user  "
            },
            {
                name: "healthy opposing collision",
                patch: {
                    messageBackupSmbUsername: "canonical-user",
                    message_backup_smb_username: "legacy-user"
                },
                expectedCanonical: "canonical-user",
                expectedAlias: "legacy-user"
            },
            {
                name: "healthy reverse collision",
                patch: {
                    messageBackupSmbUsername: "other-canonical-user",
                    message_backup_smb_username: "other-legacy-user"
                },
                expectedCanonical: "other-canonical-user",
                expectedAlias: "other-legacy-user"
            },
            {
                name: "malformed alias-only value",
                patch: { message_backup_smb_username: { marker: canary } },
                expectedCanonical: ""
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: {
                    messageBackupSmbUsername: "canonical-user",
                    message_backup_smb_username: { marker: canary }
                },
                expectedCanonical: "canonical-user"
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
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.messageBackupSmbUsername,
                fixture.expectedCanonical,
                `${fixture.name}: canonical username`
            );
            assert.equal(
                Object.hasOwn(repaired, "message_backup_smb_username"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.message_backup_smb_username,
                    fixture.expectedAlias,
                    `${fixture.name}: alias username`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            messageBackupSmbUsername: { username: "malformed" },
            message_backup_smb_username: "legacy-user"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /messageBackupSmbUsername/,
            "malformed canonical username remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted message-backup interval alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-message-backup-interval-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_MESSAGE_BACKUP_INTERVAL_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: "hourly" | "daily" | "weekly";
            expectedAlias?: "hourly" | "daily" | "weekly";
        }> = [
            {
                name: "healthy alias-only hourly",
                patch: { message_backup_interval: "hourly" },
                expectedCanonical: "daily",
                expectedAlias: "hourly"
            },
            {
                name: "healthy opposing collision",
                patch: { messageBackupInterval: "weekly", message_backup_interval: "hourly" },
                expectedCanonical: "weekly",
                expectedAlias: "hourly"
            },
            {
                name: "healthy reverse collision",
                patch: { messageBackupInterval: "hourly", message_backup_interval: "weekly" },
                expectedCanonical: "hourly",
                expectedAlias: "weekly"
            },
            {
                name: "malformed alias-only value",
                patch: { message_backup_interval: canary },
                expectedCanonical: "daily"
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { messageBackupInterval: "weekly", message_backup_interval: { marker: canary } },
                expectedCanonical: "weekly"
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
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.messageBackupInterval,
                fixture.expectedCanonical,
                `${fixture.name}: canonical cadence`
            );
            assert.equal(
                Object.hasOwn(repaired, "message_backup_interval"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.message_backup_interval,
                    fixture.expectedAlias,
                    `${fixture.name}: alias cadence`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            messageBackupInterval: "monthly",
            message_backup_interval: "hourly"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /messageBackupInterval/,
            "malformed canonical cadence remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted message-backup retention alias preserves valid integers and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-message-backup-retention-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        // Model a historical alias-only row instead of letting DEFAULT_CONFIG add the canonical
        // retention leaf to every fixture before the old passthrough spelling is applied.
        delete base.messageBackupRetainSnapshots;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: number;
            expectedAlias?: number;
        }> = [
            {
                name: "healthy alias-only lower boundary",
                patch: { message_backup_retain_snapshots: 1 },
                expectedCanonical: 7,
                expectedAlias: 1
            },
            {
                name: "healthy alias-only huge integer",
                patch: { message_backup_retain_snapshots: 1e100 },
                expectedCanonical: 7,
                expectedAlias: 1e100
            },
            {
                name: "healthy opposing collision",
                patch: {
                    messageBackupRetainSnapshots: 3,
                    message_backup_retain_snapshots: 1
                },
                expectedCanonical: 3,
                expectedAlias: 1
            },
            {
                name: "healthy reverse collision with huge alias",
                patch: {
                    messageBackupRetainSnapshots: 1,
                    message_backup_retain_snapshots: 1e100
                },
                expectedCanonical: 1,
                expectedAlias: 1e100
            },
            {
                name: "malformed alias-only zero",
                patch: { message_backup_retain_snapshots: 0 },
                expectedCanonical: 7
            },
            {
                name: "malformed alias-only negative integer",
                patch: { message_backup_retain_snapshots: -1 },
                expectedCanonical: 7
            },
            {
                name: "malformed alias-only fraction",
                patch: { message_backup_retain_snapshots: 1.5 },
                expectedCanonical: 7
            },
            {
                name: "malformed alias-only numeric string",
                patch: { message_backup_retain_snapshots: "7" },
                expectedCanonical: 7
            },
            {
                name: "malformed alias-only null",
                patch: { message_backup_retain_snapshots: null },
                expectedCanonical: 7
            },
            {
                name: "malformed alias-only array",
                patch: { message_backup_retain_snapshots: [7] },
                expectedCanonical: 7
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: {
                    messageBackupRetainSnapshots: 5,
                    message_backup_retain_snapshots: { retain: 2 }
                },
                expectedCanonical: 5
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
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.messageBackupRetainSnapshots,
                fixture.expectedCanonical,
                `${fixture.name}: canonical retention`
            );
            assert.equal(
                Object.hasOwn(repaired, "message_backup_retain_snapshots"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.message_backup_retain_snapshots,
                    fixture.expectedAlias,
                    `${fixture.name}: alias retention`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            messageBackupRetainSnapshots: 0,
            message_backup_retain_snapshots: 1
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /messageBackupRetainSnapshots/,
            "malformed canonical retention remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted ACME email alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-acme-email-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_ACME_EMAIL_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: string;
            expectedAlias?: string;
        }> = [
            {
                name: "healthy alias-only email",
                patch: { acme_email: "  legacy@example.com  " },
                expectedCanonical: "",
                expectedAlias: "  legacy@example.com  "
            },
            {
                name: "healthy opposing collision",
                patch: { acmeEmail: "canonical@example.com", acme_email: "legacy@example.com" },
                expectedCanonical: "canonical@example.com",
                expectedAlias: "legacy@example.com"
            },
            {
                name: "healthy reverse collision",
                patch: { acmeEmail: "other-canonical", acme_email: "other-legacy" },
                expectedCanonical: "other-canonical",
                expectedAlias: "other-legacy"
            },
            {
                name: "malformed alias-only value",
                patch: { acme_email: { marker: canary } },
                expectedCanonical: ""
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { acmeEmail: "canonical@example.com", acme_email: { marker: canary } },
                expectedCanonical: "canonical@example.com"
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.acmeEmail, fixture.expectedCanonical, `${fixture.name}: canonical email`);
            assert.equal(
                Object.hasOwn(repaired, "acme_email"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.acme_email, fixture.expectedAlias, `${fixture.name}: alias email`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            acmeEmail: { email: "malformed" },
            acme_email: "legacy@example.com"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /acmeEmail/,
            "malformed canonical email remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted ACME staging alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-acme-staging-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_ACME_STAGING_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only true",
                patch: { acme_staging: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only false",
                patch: { acme_staging: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy opposing collision",
                patch: { acmeStaging: true, acme_staging: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy reverse collision",
                patch: { acmeStaging: false, acme_staging: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only value",
                patch: { acme_staging: { marker: canary } },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { acmeStaging: true, acme_staging: { marker: canary } },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.acmeStaging, fixture.expectedCanonical, `${fixture.name}: canonical selection`);
            assert.equal(
                Object.hasOwn(repaired, "acme_staging"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.acme_staging, fixture.expectedAlias, `${fixture.name}: alias selection`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            acmeStaging: "true",
            acme_staging: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /acmeStaging/,
            "malformed canonical directory selection remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Cloudflare DDNS enabled alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-cloudflare-ddns-enabled-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_CLOUDFLARE_DDNS_ENABLED_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only true",
                patch: { cloudflare_ddns_enabled: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only false",
                patch: { cloudflare_ddns_enabled: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy opposing collision",
                patch: { cloudflareDdnsEnabled: true, cloudflare_ddns_enabled: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy reverse collision",
                patch: { cloudflareDdnsEnabled: false, cloudflare_ddns_enabled: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only value",
                patch: { cloudflare_ddns_enabled: { marker: canary } },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { cloudflareDdnsEnabled: true, cloudflare_ddns_enabled: { marker: canary } },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.cloudflareDdnsEnabled, fixture.expectedCanonical, `${fixture.name}: canonical state`);
            assert.equal(
                Object.hasOwn(repaired, "cloudflare_ddns_enabled"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.cloudflare_ddns_enabled, fixture.expectedAlias, `${fixture.name}: alias state`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            cloudflareDdnsEnabled: "false",
            cloudflare_ddns_enabled: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /cloudflareDdnsEnabled/,
            "malformed canonical enablement remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Cloudflare DDNS record alias preserves open strings and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-cloudflare-ddns-record-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_CLOUDFLARE_DDNS_RECORD_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: string;
            expectedAlias?: string;
        }> = [
            {
                name: "healthy alias-only empty string",
                patch: { cloudflare_ddns_record: "" },
                expectedCanonical: "",
                expectedAlias: ""
            },
            {
                name: "healthy alias-only unnormalized string",
                patch: { cloudflare_ddns_record: "  BB.Example.COM.  " },
                expectedCanonical: "",
                expectedAlias: "  BB.Example.COM.  "
            },
            {
                name: "healthy opposing collision",
                patch: {
                    cloudflareDdnsRecord: "canonical.example.test",
                    cloudflare_ddns_record: "  Legacy.Example.TEST.  "
                },
                expectedCanonical: "canonical.example.test",
                expectedAlias: "  Legacy.Example.TEST.  "
            },
            {
                name: "healthy reverse collision",
                patch: {
                    cloudflareDdnsRecord: "",
                    cloudflare_ddns_record: "legacy.example.test"
                },
                expectedCanonical: "",
                expectedAlias: "legacy.example.test"
            },
            {
                name: "malformed alias-only value",
                patch: { cloudflare_ddns_record: { marker: canary } },
                expectedCanonical: ""
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: {
                    cloudflareDdnsRecord: "  Canonical.Example.TEST.  ",
                    cloudflare_ddns_record: { marker: canary }
                },
                expectedCanonical: "  Canonical.Example.TEST.  "
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.cloudflareDdnsRecord,
                fixture.expectedCanonical,
                `${fixture.name}: canonical record`
            );
            assert.equal(
                Object.hasOwn(repaired, "cloudflare_ddns_record"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.cloudflare_ddns_record,
                    fixture.expectedAlias,
                    `${fixture.name}: alias record`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            cloudflareDdnsRecord: { marker: canary },
            cloudflare_ddns_record: "legacy.example.test"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /cloudflareDdnsRecord/,
            "malformed canonical record remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Cloudflare DDNS zone alias preserves open strings and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-cloudflare-ddns-zone-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_CLOUDFLARE_DDNS_ZONE_DB_CANARY";
        const hugeZone = `${"Label.".repeat(900)}Example.`;
        assert.ok(hugeZone.length > 4096, "the healthy fixture exercises the unbounded string contract");
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        // Model a genuinely alias-only row. Restoring the canonical empty default must not
        // promote a healthy compatibility zone into DDNS or ACME runtime state.
        delete base.cloudflareDdnsZone;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: string;
            expectedAlias?: string;
        }> = [
            {
                name: "healthy alias-only empty string",
                patch: { cloudflare_ddns_zone: "" },
                expectedCanonical: "",
                expectedAlias: ""
            },
            {
                name: "healthy alias-only exact unnormalized string",
                patch: { cloudflare_ddns_zone: "  MiXeD.Example.COM.  " },
                expectedCanonical: "",
                expectedAlias: "  MiXeD.Example.COM.  "
            },
            {
                name: "healthy alias-only control and Unicode string",
                patch: { cloudflare_ddns_zone: "Unicode-界.example.\u0000\n" },
                expectedCanonical: "",
                expectedAlias: "Unicode-界.example.\u0000\n"
            },
            {
                name: "healthy alias-only string beyond 4,096 characters",
                patch: { cloudflare_ddns_zone: hugeZone },
                expectedCanonical: "",
                expectedAlias: hugeZone
            },
            {
                name: "healthy canonical-first collision",
                patch: {
                    cloudflareDdnsZone: "canonical.example.test",
                    cloudflare_ddns_zone: "  Legacy.Example.TEST.  "
                },
                expectedCanonical: "canonical.example.test",
                expectedAlias: "  Legacy.Example.TEST.  "
            },
            {
                name: "healthy alias-first collision",
                patch: {
                    cloudflare_ddns_zone: "other-legacy.example.test",
                    cloudflareDdnsZone: "other-canonical.example.test"
                },
                expectedCanonical: "other-canonical.example.test",
                expectedAlias: "other-legacy.example.test"
            },
            {
                name: "malformed alias-only null",
                patch: { cloudflare_ddns_zone: null },
                expectedCanonical: ""
            },
            {
                name: "malformed alias-only number",
                patch: { cloudflare_ddns_zone: 42 },
                expectedCanonical: ""
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: {
                    cloudflareDdnsZone: "canonical.example.test",
                    cloudflare_ddns_zone: { marker: canary }
                },
                expectedCanonical: "canonical.example.test"
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const directlyMigrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.equal(
                directlyMigrated.cloudflareDdnsZone,
                fixture.expectedCanonical,
                `${fixture.name}: direct migration preserves canonical authority`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.cloudflareDdnsZone, fixture.expectedCanonical, `${fixture.name}: canonical zone`);
            assert.equal(
                Object.hasOwn(repaired, "cloudflare_ddns_zone"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.cloudflare_ddns_zone,
                    fixture.expectedAlias,
                    `${fixture.name}: exact alias zone`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            cloudflareDdnsZone: { marker: canary },
            cloudflare_ddns_zone: "legacy.example.test"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /cloudflareDdnsZone/,
            "malformed canonical zone remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Cloudflare DDNS proxied alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-cloudflare-ddns-proxied-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_CLOUDFLARE_DDNS_PROXIED_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only true",
                patch: { cloudflare_ddns_proxied: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only false",
                patch: { cloudflare_ddns_proxied: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy opposing collision",
                patch: { cloudflareDdnsProxied: true, cloudflare_ddns_proxied: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy reverse collision",
                patch: { cloudflareDdnsProxied: false, cloudflare_ddns_proxied: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only value",
                patch: { cloudflare_ddns_proxied: { marker: canary } },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { cloudflareDdnsProxied: true, cloudflare_ddns_proxied: { marker: canary } },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.cloudflareDdnsProxied, fixture.expectedCanonical, `${fixture.name}: canonical mode`);
            assert.equal(
                Object.hasOwn(repaired, "cloudflare_ddns_proxied"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.cloudflare_ddns_proxied, fixture.expectedAlias, `${fixture.name}: alias mode`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            cloudflareDdnsProxied: "false",
            cloudflare_ddns_proxied: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /cloudflareDdnsProxied/,
            "malformed canonical proxy mode remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Cloudflare DDNS interval alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-cloudflare-ddns-interval-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_CLOUDFLARE_DDNS_INTERVAL_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: number;
            expectedAlias?: number;
        }> = [
            {
                name: "healthy alias-only minimum",
                patch: { cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS },
                expectedCanonical: CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS,
                expectedAlias: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
            },
            {
                name: "healthy opposing collision",
                patch: { cloudflareDdnsIntervalSeconds: 600, cloudflare_ddns_interval_seconds: 60 },
                expectedCanonical: 600,
                expectedAlias: 60
            },
            {
                name: "healthy reverse collision",
                patch: {
                    cloudflareDdnsIntervalSeconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
                    cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS
                },
                expectedCanonical: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS,
                expectedAlias: CLOUDFLARE_DDNS_MAX_INTERVAL_SECONDS
            },
            {
                name: "malformed alias-only object",
                patch: { cloudflare_ddns_interval_seconds: { marker: canary } },
                expectedCanonical: CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS
            },
            {
                name: "malformed alias-only historical low value",
                patch: { cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS - 1 },
                expectedCanonical: CLOUDFLARE_DDNS_DEFAULT_INTERVAL_SECONDS
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { cloudflareDdnsIntervalSeconds: 600, cloudflare_ddns_interval_seconds: 60.5 },
                expectedCanonical: 600
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.cloudflareDdnsIntervalSeconds,
                fixture.expectedCanonical,
                `${fixture.name}: canonical cadence`
            );
            assert.equal(
                Object.hasOwn(repaired, "cloudflare_ddns_interval_seconds"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.cloudflare_ddns_interval_seconds,
                    fixture.expectedAlias,
                    `${fixture.name}: alias cadence`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            cloudflareDdnsIntervalSeconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS - 1,
            cloudflare_ddns_interval_seconds: CLOUDFLARE_DDNS_MIN_INTERVAL_SECONDS
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /cloudflareDdnsIntervalSeconds/,
            "malformed canonical cadence remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted RCS discovery alias preserves positive integers and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-rcs-discovery-minutes-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_RCS_DISCOVERY_MINUTES_DB_CANARY";
        const veryLargeMinutes = Number.MAX_SAFE_INTEGER;
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        // Model genuinely alias-only rows: loading restores the canonical default but must not
        // promote a compatibility cadence or enable reconciliation.
        delete base.rcsDiscoveryMinutes;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: number;
            expectedAlias?: number;
        }> = [
            {
                name: "healthy alias-only minimum",
                patch: { rcs_discovery_minutes: 1 },
                expectedCanonical: 5,
                expectedAlias: 1
            },
            {
                name: "healthy alias-only very large integer",
                patch: { rcs_discovery_minutes: veryLargeMinutes },
                expectedCanonical: 5,
                expectedAlias: veryLargeMinutes
            },
            {
                name: "healthy canonical-first collision",
                patch: { rcsDiscoveryMinutes: 7, rcs_discovery_minutes: 1 },
                expectedCanonical: 7,
                expectedAlias: 1
            },
            {
                name: "healthy alias-first collision",
                patch: { rcs_discovery_minutes: veryLargeMinutes, rcsDiscoveryMinutes: 9 },
                expectedCanonical: 9,
                expectedAlias: veryLargeMinutes
            },
            {
                name: "malformed alias-only zero",
                patch: { rcs_discovery_minutes: 0 },
                expectedCanonical: 5
            },
            {
                name: "malformed alias-only numeric string",
                patch: { rcs_discovery_minutes: "5" },
                expectedCanonical: 5
            },
            {
                name: "malformed alias-only object",
                patch: { rcs_discovery_minutes: { marker: canary } },
                expectedCanonical: 5
            },
            {
                name: "healthy canonical survives malformed alias fraction",
                patch: { rcsDiscoveryMinutes: 11, rcs_discovery_minutes: 1.5 },
                expectedCanonical: 11
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const directlyMigrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.equal(
                directlyMigrated.rcsDiscoveryMinutes,
                fixture.expectedCanonical,
                `${fixture.name}: direct migration preserves canonical authority`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.rcsReconcileEnabled, false, `${fixture.name}: repair does not wake reconciliation`);
            assert.equal(repaired.rcsDiscoveryMinutes, fixture.expectedCanonical, `${fixture.name}: canonical cadence`);
            assert.equal(
                Object.hasOwn(repaired, "rcs_discovery_minutes"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.rcs_discovery_minutes, fixture.expectedAlias, `${fixture.name}: alias cadence`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            rcsDiscoveryMinutes: 0,
            rcs_discovery_minutes: 1
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /rcsDiscoveryMinutes/,
            "malformed canonical cadence remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted RCS reconciliation alias preserves booleans and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-rcs-reconcile-enabled-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_RCS_RECONCILE_ENABLED_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321,
            rcsDiscoveryMinutes: 17
        } as Record<string, unknown>;
        // Model genuinely alias-only rows: loading restores the canonical disabled default but
        // must not promote a compatibility flag and begin recovered-history writes.
        delete base.rcsReconcileEnabled;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only enabled",
                patch: { rcs_reconcile_enabled: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only disabled",
                patch: { rcs_reconcile_enabled: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy canonical-first collision",
                patch: { rcsReconcileEnabled: true, rcs_reconcile_enabled: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy alias-first collision",
                patch: { rcs_reconcile_enabled: true, rcsReconcileEnabled: false },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only string",
                patch: { rcs_reconcile_enabled: "true" },
                expectedCanonical: false
            },
            {
                name: "malformed alias-only number",
                patch: { rcs_reconcile_enabled: 1 },
                expectedCanonical: false
            },
            {
                name: "malformed alias-only object",
                patch: { rcs_reconcile_enabled: { marker: canary } },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias array",
                patch: { rcsReconcileEnabled: true, rcs_reconcile_enabled: [true] },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const directlyMigrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.equal(
                directlyMigrated.rcsReconcileEnabled,
                fixture.expectedCanonical,
                `${fixture.name}: direct migration preserves canonical authority`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(repaired.rcsDiscoveryMinutes, 17, `${fixture.name}: discovery cadence survives`);
            assert.equal(repaired.rcsReconcileEnabled, fixture.expectedCanonical, `${fixture.name}: canonical gate`);
            assert.equal(
                Object.hasOwn(repaired, "rcs_reconcile_enabled"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.rcs_reconcile_enabled, fixture.expectedAlias, `${fixture.name}: alias gate`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            rcsReconcileEnabled: "true",
            rcs_reconcile_enabled: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /rcsReconcileEnabled/,
            "malformed canonical gate remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted socket port alias preserves exact integers and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-socket-port-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_SOCKET_PORT_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete",
            serverAddress: "https://unrelated.example.test"
        };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: number;
            expectedAlias?: number;
        }> = [
            {
                name: "healthy alias-only minimum",
                patch: { socket_port: 1 },
                expectedCanonical: 1234,
                expectedAlias: 1
            },
            {
                name: "healthy alias-only ordinary port",
                patch: { socket_port: 4321 },
                expectedCanonical: 1234,
                expectedAlias: 4321
            },
            {
                name: "healthy alias-only maximum",
                patch: { socket_port: 65_535 },
                expectedCanonical: 1234,
                expectedAlias: 65_535
            },
            {
                name: "healthy opposing collision",
                patch: { socketPort: 4321, socket_port: 5432 },
                expectedCanonical: 4321,
                expectedAlias: 5432
            },
            {
                name: "healthy reverse-order boundary collision",
                patch: { socket_port: 65_535, socketPort: 1 },
                expectedCanonical: 1,
                expectedAlias: 65_535
            },
            {
                name: "malformed alias-only zero",
                patch: { socket_port: 0 },
                expectedCanonical: 1234
            },
            {
                name: "malformed alias-only historical overflow",
                patch: { socket_port: 65_536 },
                expectedCanonical: 1234
            },
            {
                name: "malformed alias-only fraction",
                patch: { socket_port: 4321.5 },
                expectedCanonical: 1234
            },
            {
                name: "malformed alias-only numeric string",
                patch: { socket_port: "4321" },
                expectedCanonical: 1234
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: { socketPort: 4321, socket_port: { marker: canary } },
                expectedCanonical: 4321
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(
                repaired.serverAddress,
                "https://unrelated.example.test",
                `${fixture.name}: unrelated state survives`
            );
            assert.equal(repaired.socketPort, fixture.expectedCanonical, `${fixture.name}: canonical port`);
            assert.equal(
                Object.hasOwn(repaired, "socket_port"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.socket_port, fixture.expectedAlias, `${fixture.name}: exact alias port`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.socketPort, fixture.expectedCanonical, `${fixture.name}: raw canonical port`);
            assert.equal(
                Object.hasOwn(repairedRow, "socket_port"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.socket_port, fixture.expectedAlias, `${fixture.name}: raw alias port`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            socketPort: "4321",
            socket_port: 4321
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /socketPort/,
            "malformed canonical port remains a boot error even beside a valid alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Open Find My startup alias preserves collisions and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-open-findmy-startup-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_OPEN_FINDMY_STARTUP_DB_CANARY";
        const base = { ...DEFAULT_CONFIG, setupState: "complete", socketPort: 4321 };
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only true",
                patch: { open_findmy_on_startup: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only false",
                patch: { open_findmy_on_startup: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy opposing collision",
                patch: { openFindmyOnStartup: true, open_findmy_on_startup: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy reverse collision",
                patch: { openFindmyOnStartup: false, open_findmy_on_startup: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only value",
                patch: { open_findmy_on_startup: { marker: canary } },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: { openFindmyOnStartup: true, open_findmy_on_startup: { marker: canary } },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated state survives`);
            assert.equal(
                repaired.openFindmyOnStartup,
                fixture.expectedCanonical,
                `${fixture.name}: canonical startup setting`
            );
            assert.equal(
                Object.hasOwn(repaired, "open_findmy_on_startup"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.open_findmy_on_startup,
                    fixture.expectedAlias,
                    `${fixture.name}: alias startup setting`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: poison is not retained`);
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            openFindmyOnStartup: "true",
            open_findmy_on_startup: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /openFindmyOnStartup/,
            "malformed canonical startup setting remains a boot error"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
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

test("persisted final compatibility fields retire Zrok tokens without changing enablement authority", () => {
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
                expectedMetadata: {} as Record<string, unknown>,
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
                expectedMetadata: { config_schema_version: 1, setup_state: "required" },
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
            for (const key of ["config_schema_version", "setup_state"] as const) {
                assert.equal(
                    Object.hasOwn(loaded, key),
                    Object.hasOwn(fixture.expectedMetadata, key),
                    `${fixture.name}: ${key} presence`
                );
                if (Object.hasOwn(fixture.expectedMetadata, key)) {
                    assert.equal(loaded[key], fixture.expectedMetadata[key], `${fixture.name}: ${key} value`);
                }
            }
            assert.equal(Object.hasOwn(loaded, "cloudflare_ddns_api_token"), false, fixture.name);
            assert.equal(Object.hasOwn(loaded, "message_backup_smb_password"), false, fixture.name);
            assert.equal(loaded.enableZrok, fixture.source.enableZrok, `${fixture.name}: canonical Zrok enablement`);
            assert.equal(loaded.enable_zrok, fixture.source.enable_zrok, `${fixture.name}: legacy Zrok enablement`);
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

test("malformed persisted Zrok enablement fails while malformed retired tokens are erased", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-active-zrok-invalid-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const enablementFixtures: ReadonlyArray<readonly [string, unknown]> = [
            ["enableZrok", "true"],
            ["enable_zrok", 1]
        ];

        for (const [key, value] of enablementFixtures) {
            const raw = JSON.stringify({ ...DEFAULT_CONFIG, setupState: "complete", [key]: value });
            seedConfigRow(database, raw);
            const beforeLoad = totalChanges(database);

            assert.throws(
                () => new DrizzleConfigStore(database.connection),
                new RegExp(key),
                `${key}: malformed active state fails closed`
            );
            assert.equal(readConfigRow(database), raw, `${key}: the exact recovery row remains available`);
            assert.equal(totalChanges(database), beforeLoad, `${key}: rejected load performs no write`);
        }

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

test("persisted server-address alias preserves historical strings and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-server-address-alias-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_SERVER_ADDRESS_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.serverAddress;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: string;
            expectedAlias?: string;
        }> = [
            {
                name: "healthy alias-only empty string",
                patch: { server_address: "" },
                expectedCanonical: "",
                expectedAlias: ""
            },
            {
                name: "healthy alias-only whitespace",
                patch: { server_address: "   " },
                expectedCanonical: "",
                expectedAlias: "   "
            },
            {
                name: "healthy alias-only userinfo URL",
                patch: { server_address: "https://user:password@legacy.example.test/private" },
                expectedCanonical: "",
                expectedAlias: "https://user:password@legacy.example.test/private"
            },
            {
                name: "healthy alias-only FTP URL",
                patch: { server_address: "ftp://legacy.example.test/archive" },
                expectedCanonical: "",
                expectedAlias: "ftp://legacy.example.test/archive"
            },
            {
                name: "healthy alias-only control string",
                patch: { server_address: "control\u0000\naddress" },
                expectedCanonical: "",
                expectedAlias: "control\u0000\naddress"
            },
            {
                name: "healthy canonical-first collision",
                patch: {
                    serverAddress: "https://canonical.example.test",
                    server_address: "ftp://legacy.example.test/archive"
                },
                expectedCanonical: "https://canonical.example.test",
                expectedAlias: "ftp://legacy.example.test/archive"
            },
            {
                name: "healthy alias-first collision",
                patch: {
                    server_address: "https://user:password@legacy.example.test/private",
                    serverAddress: "https://other-canonical.example.test"
                },
                expectedCanonical: "https://other-canonical.example.test",
                expectedAlias: "https://user:password@legacy.example.test/private"
            },
            {
                name: "malformed alias-only object",
                patch: { server_address: { marker: canary } },
                expectedCanonical: ""
            },
            {
                name: "healthy canonical survives malformed alias",
                patch: {
                    serverAddress: "https://canonical.example.test",
                    server_address: { marker: canary }
                },
                expectedCanonical: "https://canonical.example.test"
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const directlyMigrated = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.equal(
                directlyMigrated.serverAddress,
                fixture.expectedCanonical,
                `${fixture.name}: direct migration preserves canonical authority`
            );
            assert.deepEqual(
                migrateConfigPayload(directlyMigrated, "persisted"),
                directlyMigrated,
                `${fixture.name}: direct repair is idempotent`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.serverAddress, fixture.expectedCanonical, `${fixture.name}: canonical address`);
            assert.equal(
                Object.hasOwn(repaired, "server_address"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.server_address, fixture.expectedAlias, `${fixture.name}: exact historical alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed alias marker is not retained`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.serverAddress, fixture.expectedCanonical, `${fixture.name}: raw canonical address`);
            assert.equal(
                Object.hasOwn(repairedRow, "server_address"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.server_address, fixture.expectedAlias, `${fixture.name}: raw exact alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            serverAddress: { marker: canary },
            server_address: "ftp://legacy.example.test/archive"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /serverAddress/,
            "malformed canonical authority remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted auto-start alias preserves method authority and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-auto-start-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_AUTO_START_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.autoStart;
        delete base.autoStartMethod;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedMethod: "unset" | "login-item";
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only enabled",
                patch: { auto_start: true },
                expectedCanonical: false,
                expectedMethod: "unset",
                expectedAlias: true
            },
            {
                name: "healthy canonical migration with alias collision",
                patch: { autoStart: true, auto_start: false },
                expectedCanonical: true,
                expectedMethod: "login-item",
                expectedAlias: false
            },
            {
                name: "malformed alias beside explicit method",
                patch: { autoStartMethod: "login-item", auto_start: { marker: canary } },
                expectedCanonical: false,
                expectedMethod: "login-item"
            },
            {
                name: "canonical migration survives malformed alias",
                patch: { autoStart: true, auto_start: { marker: canary } },
                expectedCanonical: true,
                expectedMethod: "login-item"
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.autoStart, fixture.expectedCanonical, `${fixture.name}: canonical toggle`);
            assert.equal(repaired.autoStartMethod, fixture.expectedMethod, `${fixture.name}: host method`);
            assert.equal(
                Object.hasOwn(repaired, "auto_start"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.auto_start, fixture.expectedAlias, `${fixture.name}: exact alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.autoStart, fixture.expectedCanonical, `${fixture.name}: raw canonical toggle`);
            assert.equal(repairedRow.autoStartMethod, fixture.expectedMethod, `${fixture.name}: raw host method`);
            assert.equal(
                Object.hasOwn(repairedRow, "auto_start"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.auto_start, fixture.expectedAlias, `${fixture.name}: raw exact alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns the repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({ ...base, autoStart: "true", auto_start: true });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /autoStart/,
            "a malformed canonical toggle remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted auto-start method aliases preserve shipped values and repair malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-auto-start-method-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_AUTO_START_METHOD_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.autoStartMethod;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedMethod: "unset" | "login-item";
            expectedAlias?: "unset" | "login-item" | "none" | "launch-agent";
        }> = [
            ...(["unset", "login-item", "none", "launch-agent"] as const).map(value => ({
                name: `healthy alias ${value}`,
                patch: { auto_start_method: value },
                expectedMethod: "unset" as const,
                expectedAlias: value
            })),
            {
                name: "healthy canonical and alias collision",
                patch: { autoStartMethod: "login-item", auto_start_method: "launch-agent" },
                expectedMethod: "login-item",
                expectedAlias: "launch-agent"
            },
            {
                name: "canonical removed value migrates beside healthy alias",
                patch: { autoStartMethod: "launch-agent", auto_start_method: "none" },
                expectedMethod: "login-item",
                expectedAlias: "none"
            },
            {
                name: "unshipped alias string is repaired",
                patch: { auto_start_method: "launchd" },
                expectedMethod: "unset"
            },
            {
                name: "malformed alias object is repaired",
                patch: { auto_start_method: { marker: canary } },
                expectedMethod: "unset"
            },
            {
                name: "unknown canonical keeps existing fail-safe coercion",
                patch: { autoStartMethod: { marker: canary }, auto_start_method: "login-item" },
                expectedMethod: "unset",
                expectedAlias: "login-item"
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: typed sibling survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.autoStartMethod, fixture.expectedMethod, `${fixture.name}: canonical host method`);
            assert.equal(
                Object.hasOwn(repaired, "auto_start_method"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.auto_start_method, fixture.expectedAlias, `${fixture.name}: exact alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.autoStartMethod, fixture.expectedMethod, `${fixture.name}: raw host method`);
            assert.equal(
                Object.hasOwn(repairedRow, "auto_start_method"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.auto_start_method, fixture.expectedAlias, `${fixture.name}: raw exact alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted FCM encryption alias preserves healthy booleans and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-encrypt-coms-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_ENCRYPT_COMS_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.encryptComs;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only enabled",
                patch: { encrypt_coms: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy canonical and alias collision",
                patch: { encryptComs: true, encrypt_coms: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "malformed alias beside the canonical default",
                patch: { encrypt_coms: { marker: canary } },
                expectedCanonical: false
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.encryptComs, fixture.expectedCanonical, `${fixture.name}: canonical gate`);
            assert.equal(
                Object.hasOwn(repaired, "encrypt_coms"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.encrypt_coms, fixture.expectedAlias, `${fixture.name}: alias gate`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed alias marker is not retained`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.encryptComs, fixture.expectedCanonical, `${fixture.name}: raw canonical gate`);
            assert.equal(
                Object.hasOwn(repairedRow, "encrypt_coms"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.encrypt_coms, fixture.expectedAlias, `${fixture.name}: raw alias gate`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns the repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            encryptComs: "true",
            encrypt_coms: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /encryptComs/,
            "a malformed canonical gate remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted Messages Private API alias preserves authority and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-enable-private-api-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_ENABLE_PRIVATE_API_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.enablePrivateApi;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only enabled",
                patch: { enable_private_api: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only disabled",
                patch: { enable_private_api: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy canonical-first collision",
                patch: { enablePrivateApi: true, enable_private_api: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy alias-first collision",
                patch: { enable_private_api: true, enablePrivateApi: false },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only string",
                patch: { enable_private_api: "true" },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: { enablePrivateApi: true, enable_private_api: { marker: canary } },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(
                repaired.enablePrivateApi,
                fixture.expectedCanonical,
                `${fixture.name}: canonical helper authority`
            );
            assert.equal(
                Object.hasOwn(repaired, "enable_private_api"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.enable_private_api,
                    fixture.expectedAlias,
                    `${fixture.name}: exact historical alias`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(
                repairedRow.enablePrivateApi,
                fixture.expectedCanonical,
                `${fixture.name}: raw canonical helper authority`
            );
            assert.equal(
                Object.hasOwn(repairedRow, "enable_private_api"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repairedRow.enable_private_api,
                    fixture.expectedAlias,
                    `${fixture.name}: raw exact historical alias`
                );
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            enablePrivateApi: "true",
            enable_private_api: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /enablePrivateApi/,
            "a malformed canonical helper gate remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted FaceTime Private API alias preserves authority and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-enable-ft-private-api-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_ENABLE_FT_PRIVATE_API_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.enableFtPrivateApi;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "healthy alias-only enabled",
                patch: { enable_ft_private_api: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy alias-only disabled",
                patch: { enable_ft_private_api: false },
                expectedCanonical: false,
                expectedAlias: false
            },
            {
                name: "healthy canonical-first collision",
                patch: { enableFtPrivateApi: true, enable_ft_private_api: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "healthy alias-first collision",
                patch: { enable_ft_private_api: true, enableFtPrivateApi: false },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "malformed alias-only string",
                patch: { enable_ft_private_api: "true" },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: { enableFtPrivateApi: true, enable_ft_private_api: { marker: canary } },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const raw = JSON.stringify({ ...base, ...fixture.patch });
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(
                repaired.enableFtPrivateApi,
                fixture.expectedCanonical,
                `${fixture.name}: canonical helper authority`
            );
            assert.equal(
                Object.hasOwn(repaired, "enable_ft_private_api"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repaired.enable_ft_private_api,
                    fixture.expectedAlias,
                    `${fixture.name}: exact historical alias`
                );
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(
                repairedRow.enableFtPrivateApi,
                fixture.expectedCanonical,
                `${fixture.name}: raw canonical helper authority`
            );
            assert.equal(
                Object.hasOwn(repairedRow, "enable_ft_private_api"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(
                    repairedRow.enable_ft_private_api,
                    fixture.expectedAlias,
                    `${fixture.name}: raw exact historical alias`
                );
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            enableFtPrivateApi: "true",
            enable_ft_private_api: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /enableFtPrivateApi/,
            "a malformed canonical helper gate remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted TLS-enable alias stays projection-only and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-tls-enabled-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_TLS_ENABLED_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.tlsEnabled;
        assert.equal(Object.hasOwn(base, "tlsEnabled"), false, "the alias-only fixture base omits canonical state");
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: boolean;
            expectedAlias?: boolean;
        }> = [
            {
                name: "genuine healthy alias-only enabled",
                patch: { tls_enabled: true },
                expectedCanonical: false,
                expectedAlias: true
            },
            {
                name: "healthy canonical and alias collision",
                patch: { tlsEnabled: true, tls_enabled: false },
                expectedCanonical: true,
                expectedAlias: false
            },
            {
                name: "malformed alias-only string",
                patch: { tls_enabled: "true" },
                expectedCanonical: false
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: { tlsEnabled: true, tls_enabled: { marker: canary } },
                expectedCanonical: true
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const direct = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.deepEqual(
                migrateConfigPayload(direct, "persisted"),
                direct,
                `${fixture.name}: direct repair is idempotent`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.deepEqual(repaired, direct, `${fixture.name}: storage returns the pure migration result`);
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.tlsEnabled, fixture.expectedCanonical, `${fixture.name}: canonical listener authority`);
            assert.equal(
                Object.hasOwn(repaired, "tls_enabled"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.tls_enabled, fixture.expectedAlias, `${fixture.name}: exact alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(
                repairedRow.tlsEnabled,
                fixture.expectedCanonical,
                `${fixture.name}: raw canonical listener authority`
            );
            assert.equal(
                Object.hasOwn(repairedRow, "tls_enabled"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.tls_enabled, fixture.expectedAlias, `${fixture.name}: raw exact alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            tlsEnabled: "true",
            tls_enabled: true
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /tlsEnabled/,
            "a malformed canonical listener gate remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the rejected recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted TLS-port alias stays projection-only and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-tls-port-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_TLS_PORT_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.tlsPort;
        assert.equal(Object.hasOwn(base, "tlsPort"), false, "the alias-only fixture base omits canonical state");
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: number;
            expectedAlias?: number;
        }> = [
            {
                name: "genuine healthy alias-only port",
                patch: { tls_port: 8443 },
                expectedCanonical: 1235,
                expectedAlias: 8443
            },
            {
                name: "healthy canonical and alias collision",
                patch: { tlsPort: 9443, tls_port: 10443 },
                expectedCanonical: 9443,
                expectedAlias: 10443
            },
            {
                name: "malformed alias-only string",
                patch: { tls_port: "8443" },
                expectedCanonical: 1235
            },
            {
                name: "malformed alias-only low port",
                patch: { tls_port: 0 },
                expectedCanonical: 1235
            },
            {
                name: "malformed alias-only high port",
                patch: { tls_port: 65536 },
                expectedCanonical: 1235
            },
            {
                name: "malformed alias-only fractional port",
                patch: { tls_port: 8443.5 },
                expectedCanonical: 1235
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: { tlsPort: 9443, tls_port: { marker: canary } },
                expectedCanonical: 9443
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const direct = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.deepEqual(
                migrateConfigPayload(direct, "persisted"),
                direct,
                `${fixture.name}: direct repair is idempotent`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.deepEqual(repaired, direct, `${fixture.name}: storage returns the pure migration result`);
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.tlsPort, fixture.expectedCanonical, `${fixture.name}: canonical listener port`);
            assert.equal(
                Object.hasOwn(repaired, "tls_port"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.tls_port, fixture.expectedAlias, `${fixture.name}: exact alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.tlsPort, fixture.expectedCanonical, `${fixture.name}: raw canonical listener port`);
            assert.equal(
                Object.hasOwn(repairedRow, "tls_port"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.tls_port, fixture.expectedAlias, `${fixture.name}: raw exact alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            tlsPort: "8443",
            tls_port: 8443
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /tlsPort/,
            "a malformed canonical listener port remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the rejected recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted TLS-mode alias stays projection-only and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-tls-mode-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_TLS_MODE_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.tlsMode;
        assert.equal(Object.hasOwn(base, "tlsMode"), false, "the alias-only fixture base omits canonical state");
        type TlsMode = "self-signed" | "letsencrypt" | "custom";
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: TlsMode;
            expectedAlias?: TlsMode;
        }> = [
            ...(["self-signed", "letsencrypt", "custom"] as const).map(value => ({
                name: `genuine healthy alias-only ${value}`,
                patch: { tls_mode: value },
                expectedCanonical: "self-signed" as const,
                expectedAlias: value
            })),
            {
                name: "healthy canonical and alias collision",
                patch: { tlsMode: "custom", tls_mode: "letsencrypt" },
                expectedCanonical: "custom",
                expectedAlias: "letsencrypt"
            },
            {
                name: "unknown alias-only string",
                patch: { tls_mode: "unsupported" },
                expectedCanonical: "self-signed"
            },
            {
                name: "malformed alias-only object",
                patch: { tls_mode: { marker: canary } },
                expectedCanonical: "self-signed"
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: { tlsMode: "letsencrypt", tls_mode: { marker: canary } },
                expectedCanonical: "letsencrypt"
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const direct = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.deepEqual(
                migrateConfigPayload(direct, "persisted"),
                direct,
                `${fixture.name}: direct repair is idempotent`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.deepEqual(repaired, direct, `${fixture.name}: storage returns the pure migration result`);
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.tlsMode, fixture.expectedCanonical, `${fixture.name}: canonical certificate mode`);
            assert.equal(
                Object.hasOwn(repaired, "tls_mode"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.tls_mode, fixture.expectedAlias, `${fixture.name}: exact alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(
                repairedRow.tlsMode,
                fixture.expectedCanonical,
                `${fixture.name}: raw canonical certificate mode`
            );
            assert.equal(
                Object.hasOwn(repairedRow, "tls_mode"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.tls_mode, fixture.expectedAlias, `${fixture.name}: raw exact alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            tlsMode: "unsupported",
            tls_mode: "custom"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /tlsMode/,
            "a malformed canonical certificate mode remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the rejected recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted TLS certificate-path aliases remain independent exact leaves and repair once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-tls-certificate-path-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_TLS_CERTIFICATE_PATH_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.tlsCertPath;
        delete base.tlsKeyPath;
        assert.equal(Object.hasOwn(base, "tlsCertPath"), false, "the alias-only fixture omits canonical cert state");
        assert.equal(Object.hasOwn(base, "tlsKeyPath"), false, "the alias-only fixture omits canonical key state");

        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCertCanonical: string;
            expectedKeyCanonical: string;
            expectedCertAlias?: string;
            expectedKeyAlias?: string;
        }> = [
            {
                name: "genuine exact certificate alias without a key alias",
                patch: { tls_cert_path: "  ../Certificates/Legacy Cert.pem  " },
                expectedCertCanonical: "",
                expectedKeyCanonical: "",
                expectedCertAlias: "  ../Certificates/Legacy Cert.pem  "
            },
            {
                name: "genuine empty key alias without a certificate alias",
                patch: { tls_key_path: "" },
                expectedCertCanonical: "",
                expectedKeyCanonical: "",
                expectedKeyAlias: ""
            },
            {
                name: "healthy canonical and alias leaves remain independently exact",
                patch: {
                    tlsCertPath: "/canonical/cert.pem",
                    tls_cert_path: "/legacy/cert.pem\n",
                    tlsKeyPath: "  /canonical/key.pem  ",
                    tls_key_path: "relative/legacy-key.pem"
                },
                expectedCertCanonical: "/canonical/cert.pem",
                expectedKeyCanonical: "  /canonical/key.pem  ",
                expectedCertAlias: "/legacy/cert.pem\n",
                expectedKeyAlias: "relative/legacy-key.pem"
            },
            {
                name: "malformed certificate alias is removed without inspecting the healthy key alias",
                patch: {
                    tls_cert_path: { marker: canary },
                    tls_key_path: "  key-only.pem  "
                },
                expectedCertCanonical: "",
                expectedKeyCanonical: "",
                expectedKeyAlias: "  key-only.pem  "
            },
            {
                name: "malformed key alias is removed without inspecting the healthy certificate alias",
                patch: {
                    tls_cert_path: "",
                    tls_key_path: 42
                },
                expectedCertCanonical: "",
                expectedKeyCanonical: "",
                expectedCertAlias: ""
            },
            {
                name: "healthy canonical leaves survive malformed aliases",
                patch: {
                    tlsCertPath: "canonical-cert-only.pem",
                    tls_cert_path: { marker: canary },
                    tlsKeyPath: "canonical-key-only.pem",
                    tls_key_path: { marker: canary }
                },
                expectedCertCanonical: "canonical-cert-only.pem",
                expectedKeyCanonical: "canonical-key-only.pem"
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const direct = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: repair clones before deleting aliases`);
            assert.deepEqual(
                migrateConfigPayload(direct, "persisted"),
                direct,
                `${fixture.name}: direct repair is idempotent`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.deepEqual(repaired, direct, `${fixture.name}: storage returns the pure migration result`);
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.tlsCertPath, fixture.expectedCertCanonical, `${fixture.name}: canonical cert path`);
            assert.equal(repaired.tlsKeyPath, fixture.expectedKeyCanonical, `${fixture.name}: canonical key path`);
            assert.equal(
                Object.hasOwn(repaired, "tls_cert_path"),
                fixture.expectedCertAlias !== undefined,
                `${fixture.name}: certificate alias presence`
            );
            assert.equal(
                Object.hasOwn(repaired, "tls_key_path"),
                fixture.expectedKeyAlias !== undefined,
                `${fixture.name}: key alias presence`
            );
            if (fixture.expectedCertAlias !== undefined) {
                assert.equal(repaired.tls_cert_path, fixture.expectedCertAlias, `${fixture.name}: exact cert alias`);
            }
            if (fixture.expectedKeyAlias !== undefined) {
                assert.equal(repaired.tls_key_path, fixture.expectedKeyAlias, `${fixture.name}: exact key alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed markers are discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.tlsCertPath, fixture.expectedCertCanonical, `${fixture.name}: raw cert path`);
            assert.equal(repairedRow.tlsKeyPath, fixture.expectedKeyCanonical, `${fixture.name}: raw key path`);
            assert.equal(
                Object.hasOwn(repairedRow, "tls_cert_path"),
                fixture.expectedCertAlias !== undefined,
                `${fixture.name}: raw certificate alias presence`
            );
            assert.equal(
                Object.hasOwn(repairedRow, "tls_key_path"),
                fixture.expectedKeyAlias !== undefined,
                `${fixture.name}: raw key alias presence`
            );
            if (fixture.expectedCertAlias !== undefined) {
                assert.equal(repairedRow.tls_cert_path, fixture.expectedCertAlias, `${fixture.name}: raw exact cert alias`);
            }
            if (fixture.expectedKeyAlias !== undefined) {
                assert.equal(repairedRow.tls_key_path, fixture.expectedKeyAlias, `${fixture.name}: raw exact key alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        for (const strictFixture of [
            {
                name: "malformed canonical certificate path",
                canonicalKey: "tlsCertPath",
                aliasKey: "tls_cert_path",
                malformed: { marker: canary },
                healthyAlias: "/healthy/cert.pem"
            },
            {
                name: "malformed canonical key path",
                canonicalKey: "tlsKeyPath",
                aliasKey: "tls_key_path",
                malformed: false,
                healthyAlias: "/healthy/key.pem"
            }
        ] as const) {
            const strictRaw = JSON.stringify({
                ...base,
                [strictFixture.canonicalKey]: strictFixture.malformed,
                [strictFixture.aliasKey]: strictFixture.healthyAlias
            });
            seedConfigRow(database, strictRaw);
            const beforeStrictLoad = totalChanges(database);
            assert.throws(
                () => new DrizzleConfigStore(database.connection),
                new RegExp(strictFixture.canonicalKey),
                `${strictFixture.name} remains a boot error beside its healthy alias`
            );
            assert.equal(readConfigRow(database), strictRaw, `${strictFixture.name}: rejected row remains byte-exact`);
            assert.equal(totalChanges(database), beforeStrictLoad, `${strictFixture.name}: rejected load performs no write`);
        }
    } finally {
        database.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("persisted tunnel-provider alias preserves exact labels and repairs malformed leaves once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cfg-tunnel-provider-repair-"));
    const dbPath = path.join(dir, "config.db");
    const database = new TestApplicationDatabase(dbPath);
    try {
        const canary = "PERSISTED_TUNNEL_PROVIDER_DB_CANARY";
        const base = {
            ...DEFAULT_CONFIG,
            setupState: "complete" as const,
            socketPort: 4321
        } as Record<string, unknown>;
        delete base.tunnelProvider;
        const fixtures: Array<{
            name: string;
            patch: Record<string, unknown>;
            expectedCanonical: "zrok" | "lan" | "none";
            expectedAlias?: "cloudflare" | "zrok" | "lan" | "none";
        }> = [
            ...(["cloudflare", "zrok", "lan", "none"] as const).map(value => ({
                name: `healthy alias-only ${value}`,
                patch: { tunnel_provider: value },
                expectedCanonical: "none" as const,
                expectedAlias: value
            })),
            {
                name: "healthy canonical-first collision",
                patch: { tunnelProvider: "zrok", tunnel_provider: "cloudflare" },
                expectedCanonical: "zrok",
                expectedAlias: "cloudflare"
            },
            {
                name: "healthy alias-first collision",
                patch: { tunnel_provider: "lan", tunnelProvider: "none" },
                expectedCanonical: "none",
                expectedAlias: "lan"
            },
            {
                name: "retired canonical cloudflare is coerced to none",
                patch: { tunnelProvider: "cloudflare" },
                expectedCanonical: "none"
            },
            {
                name: "retired canonical cloudflare does not normalize its alias sibling",
                patch: { tunnelProvider: "cloudflare", tunnel_provider: "zrok" },
                expectedCanonical: "none",
                expectedAlias: "zrok"
            },
            {
                name: "unshipped alias string is repaired",
                patch: { tunnel_provider: "ngrok" },
                expectedCanonical: "none"
            },
            {
                name: "healthy canonical survives malformed alias object",
                patch: { tunnelProvider: "lan", tunnel_provider: { marker: canary } },
                expectedCanonical: "lan"
            }
        ];

        for (const fixture of fixtures) {
            const source = { ...base, ...fixture.patch };
            const sourceBeforeMigration = structuredClone(source);
            const direct = migrateConfigPayload(source, "persisted") as Record<string, unknown>;
            assert.deepEqual(source, sourceBeforeMigration, `${fixture.name}: persisted repair clones before deletion`);
            assert.deepEqual(
                migrateConfigPayload(direct, "persisted"),
                direct,
                `${fixture.name}: direct repair is idempotent`
            );

            const raw = JSON.stringify(source);
            seedConfigRow(database, raw);
            const beforeRepair = totalChanges(database);

            const repaired = new DrizzleConfigStore(database.connection).getConfig() as Record<string, unknown>;
            assert.deepEqual(repaired, direct, `${fixture.name}: storage returns the pure migration result`);
            assert.equal(repaired.configSchemaVersion, CURRENT_CONFIG_SCHEMA_VERSION, fixture.name);
            assert.equal(repaired.configSchemaVersion, 1, `${fixture.name}: schema version stays at 1`);
            assert.equal(repaired.setupState, "complete", `${fixture.name}: setup state survives`);
            assert.equal(repaired.socketPort, 4321, `${fixture.name}: unrelated typed state survives`);
            assert.equal(Object.hasOwn(repaired, "unrelated_passthrough"), false, `${fixture.name}: unknown is isolated`);
            assert.equal(repaired.tunnelProvider, fixture.expectedCanonical, `${fixture.name}: canonical provider`);
            assert.equal(
                Object.hasOwn(repaired, "tunnel_provider"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repaired.tunnel_provider, fixture.expectedAlias, `${fixture.name}: exact alias`);
            }

            const repairedRaw = readConfigRow(database)!;
            assert.notEqual(repairedRaw, raw, `${fixture.name}: historical row is canonicalized once`);
            assert.equal(repairedRaw.includes(canary), false, `${fixture.name}: malformed marker is discarded`);
            const repairedRow = JSON.parse(repairedRaw) as Record<string, unknown>;
            assert.equal(repairedRow.tunnelProvider, fixture.expectedCanonical, `${fixture.name}: raw canonical`);
            assert.equal(
                Object.hasOwn(repairedRow, "tunnel_provider"),
                fixture.expectedAlias !== undefined,
                `${fixture.name}: raw alias presence`
            );
            if (fixture.expectedAlias !== undefined) {
                assert.equal(repairedRow.tunnel_provider, fixture.expectedAlias, `${fixture.name}: raw exact alias`);
            }
            assert.equal(totalChanges(database), beforeRepair + 1, `${fixture.name}: first load writes once`);

            const beforeReopen = totalChanges(database);
            const reopened = new DrizzleConfigStore(database.connection).getConfig();
            assert.deepEqual(reopened, repaired, `${fixture.name}: restart returns repaired config`);
            assert.equal(readConfigRow(database), repairedRaw, `${fixture.name}: restart is byte-stable`);
            assert.equal(totalChanges(database), beforeReopen, `${fixture.name}: restart performs no rewrite`);
        }

        const strictRaw = JSON.stringify({
            ...base,
            tunnelProvider: "wireguard",
            tunnel_provider: "zrok"
        });
        seedConfigRow(database, strictRaw);
        const beforeStrictLoad = totalChanges(database);
        assert.throws(
            () => new DrizzleConfigStore(database.connection),
            /tunnelProvider/,
            "a malformed canonical provider remains a boot error beside a healthy alias"
        );
        assert.equal(readConfigRow(database), strictRaw, "the recovery row remains byte-exact");
        assert.equal(totalChanges(database), beforeStrictLoad, "the rejected load performs no write");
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
