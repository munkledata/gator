import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { isWebhookDeletionId } from "@bluebubbles/admin-contract";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { ApplicationDatabase } from "../src/data/config-db/ApplicationDatabase";
import {
    APPLICATION_DATABASE_MIGRATION_TABLE,
    CONFIG_PLAINTEXT_PURGE_PENDING_KEY,
    LEGACY_BACKUP_PURGE_PENDING_KEY,
    RETIRED_ZROK_TOKEN_CLEANUP_PENDING_VALUE,
    RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY,
    migrateApplicationDatabase
} from "../src/data/config-db/applicationDatabaseMigrations";
import { configTable } from "../src/data/config-db/tables";
import { Supervisor } from "../src/core/lifecycle";
import { createConsoleLogger } from "../src/core/logger";

const APPLICATION_DATABASE_WORKER_SOURCE = [
    `import { ApplicationDatabase } from ${JSON.stringify(
        new URL("../src/data/config-db/ApplicationDatabase.ts", import.meta.url).href
    )};`,
    "process.stdout.write('ready\\n');",
    "await new Promise(resolve => process.stdin.once('data', resolve));",
    "const database = new ApplicationDatabase(process.argv[1]);",
    "database.verify();",
    "database.close();"
].join("\n");

const WAL_SETUP_MAX_ATTEMPTS = 20;
const WAL_SETUP_BUSY_TIMEOUT_MS = 100;
const WEBHOOK_IDENTIFIER_MIGRATION_FAILURE = "application database webhook identifier migration failed";
const CANONICAL_RANDOM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_BACKUP_REVISION = /^[0-9a-f]{32}$/;
const SYNTHETIC_SIBLING_SECRET_ENVELOPE = ["v1", "SIBLING_IV", "SIBLING_CIPHERTEXT", "SIBLING_TAG"].join(".");
const EXPECTED_APPLICATION_MIGRATIONS = [
    { version: 1, name: "config-and-devices" },
    { version: 2, name: "scheduled-messages" },
    { version: 3, name: "webhooks" },
    { version: 4, name: "client-backups" },
    { version: 5, name: "message-backup-runs" },
    { version: 6, name: "webhook-safe-identifiers" },
    { version: 7, name: "webhook-secret-envelope-column" },
    { version: 8, name: "device-push-encryption-key-envelope-column" },
    { version: 9, name: "scoped-device-credentials" },
    { version: 10, name: "webhook-last-used" },
    { version: 11, name: "deletion-observation-ledger" },
    { version: 12, name: "client-backup-revisions" },
    { version: 13, name: "legacy-backup-purge" },
    { version: 14, name: "retired-zrok-token-cleanup" },
    { version: 15, name: "versioned-message-state" }
] as const;

interface NativeDatabasePrototype {
    pragma(this: Database.Database, source: string, options?: Database.PragmaOptions): unknown;
    close(this: Database.Database): void;
}

interface PreparedApplicationDatabaseChild {
    ready: Promise<void>;
    release(): Promise<void>;
    terminate(): Promise<void>;
}

function withTempDirectory(run: (directory: string) => void): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-application-db-"));
    try {
        run(directory);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

function tableColumns(sqlite: Database.Database, table: string): string[] {
    return (sqlite.prepare("PRAGMA table_info(" + table + ")").all() as Array<{ name: string }>).map(row => row.name);
}

interface TableColumnSnapshot {
    cid: number;
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
}

interface BackupRevisionRow {
    kind: string;
    name: string;
    data: string;
    createdAt: number;
    updatedAt: number;
    revision: string;
}

function tableColumnSnapshot(sqlite: Database.Database, table: string): TableColumnSnapshot[] {
    return sqlite.prepare("PRAGMA table_info(" + table + ")").all() as TableColumnSnapshot[];
}

function backupRevisionRows(sqlite: Database.Database): BackupRevisionRow[] {
    return sqlite
        .prepare(
            "SELECT kind, name, data, created_at AS createdAt, updated_at AS updatedAt, revision" +
                " FROM backups ORDER BY kind, name"
        )
        .all() as BackupRevisionRow[];
}

function nativeDatabasePrototype(): NativeDatabasePrototype {
    const probe = new Database(":memory:");
    try {
        return Object.getPrototypeOf(probe) as NativeDatabasePrototype;
    } finally {
        probe.close();
    }
}

function canonicalDatabasePath(dbPath: string): string {
    return path.join(fs.realpathSync(path.dirname(dbPath)), path.basename(dbPath));
}

function databaseFilesContain(dbPath: string, value: string): boolean {
    const needle = Buffer.from(value);
    return [dbPath, dbPath + "-wal", dbPath + "-shm"].some(
        filePath => fs.existsSync(filePath) && fs.readFileSync(filePath).includes(needle)
    );
}

interface WebhookInventoryRow {
    rowid: bigint;
    id: unknown;
    url: string;
    events: string;
    secret: string | null;
    created_at: bigint;
}

function webhookInventory(sqlite: Database.Database): WebhookInventoryRow[] {
    return sqlite
        .prepare("SELECT rowid, id, url, events, secret, created_at FROM webhooks ORDER BY rowid")
        .safeIntegers()
        .all() as WebhookInventoryRow[];
}

function openPendingWebhookIdentifierMigration(dbPath: string): Database.Database {
    const initialized = new ApplicationDatabase(dbPath);
    initialized.close();
    const sqlite = new Database(dbPath);
    sqlite
        .prepare("DELETE FROM " + APPLICATION_DATABASE_MIGRATION_TABLE + " WHERE version >= 6")
        .run();
    sqlite.prepare("DELETE FROM webhooks").run();
    return sqlite;
}

function prepareApplicationDatabaseChild(dbPath: string): PreparedApplicationDatabaseChild {
    const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", APPLICATION_DATABASE_WORKER_SOURCE, dbPath],
        { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] }
    );
    let stderr = "";
    let stdout = "";
    let released = false;
    let readySettled = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let resolveCompletion!: () => void;
    let rejectCompletion!: (error: Error) => void;
    let actionTimer: NodeJS.Timeout | undefined;
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    const completion = new Promise<void>((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
    });
    // The parent awaits completion after all workers are ready. Attach a handler immediately so an
    // early child failure cannot become an unhandled rejection while the other children initialize.
    void completion.catch(() => undefined);

    const startupTimer = setTimeout(() => {
        child.kill("SIGKILL");
        if (!readySettled) {
            readySettled = true;
            rejectReady(new Error("concurrent application database worker did not become ready"));
        }
    }, 10_000);

    child.stdout.on("data", chunk => {
        if (stdout.length < 128) stdout += String(chunk).slice(0, 128 - stdout.length);
        if (!readySettled && stdout.includes("ready\n")) {
            readySettled = true;
            clearTimeout(startupTimer);
            resolveReady();
        }
    });
    child.stderr.on("data", chunk => {
        if (stderr.length < 4_096) stderr += String(chunk).slice(0, 4_096 - stderr.length);
    });
    child.once("error", error => {
        clearTimeout(startupTimer);
        if (actionTimer) clearTimeout(actionTimer);
        if (!readySettled) {
            readySettled = true;
            rejectReady(error);
        }
        rejectCompletion(error);
    });
    child.once("exit", (code, signal) => {
        clearTimeout(startupTimer);
        if (actionTimer) clearTimeout(actionTimer);
        const failure = new Error(
            `concurrent application database worker exited code=${String(code)} signal=${String(signal)}: ${stderr}`
        );
        if (!readySettled) {
            readySettled = true;
            rejectReady(failure);
        }
        if (code === 0) resolveCompletion();
        else rejectCompletion(failure);
    });

    return {
        ready,
        release: () => {
            if (!released) {
                released = true;
                actionTimer = setTimeout(() => {
                    child.kill("SIGKILL");
                    rejectCompletion(new Error("concurrent application database worker action timed out"));
                }, 10_000);
                child.stdin.end("go\n");
            }
            return completion;
        },
        terminate: async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await closed;
        }
    };
}

function seedLegacyAndCurrentTables(dbPath: string): void {
    const sqlite = new Database(dbPath);
    try {
        sqlite.exec(
            [
                "CREATE TABLE config (name TEXT, value TEXT);",
                "INSERT INTO config VALUES ('server_port', '4321');",
                "CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL);",
                "INSERT INTO devices VALUES ('legacy-device', 'Legacy phone', 'token-canary');",
                "CREATE TABLE scheduled_messages (",
                "id TEXT PRIMARY KEY, chat_guid TEXT NOT NULL, text TEXT NOT NULL,",
                "scheduled_for INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, error TEXT",
                ");",
                "INSERT INTO scheduled_messages VALUES",
                "('scheduled-canary', 'chat-guid', 'hello', 10, 'pending', 1, NULL);",
                "CREATE TABLE webhooks (",
                "id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL,",
                "secret TEXT, created_at INTEGER NOT NULL",
                ");",
                "INSERT INTO webhooks VALUES",
                "('webhook-canary', 'https://example.invalid', '[\"*\"]', NULL, 2);",
                "CREATE TABLE backups (",
                "kind TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL,",
                "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,",
                "PRIMARY KEY (kind, name)",
                ");",
                "INSERT INTO backups VALUES",
                "('settings', 'settings-canary', 'settings-ciphertext', 7, 8),",
                "('theme', 'theme-canary', '{}', 3, 4),",
                "('theme', 'theme-second', 'theme-ciphertext', 5, 6);",
                "CREATE TABLE message_backup_runs (",
                "id TEXT PRIMARY KEY, trigger TEXT NOT NULL, status TEXT NOT NULL,",
                "started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT,",
                "chats_exported INTEGER, attachments_copied INTEGER, bytes_copied INTEGER,",
                "snapshot_name TEXT",
                ");",
                "INSERT INTO message_backup_runs VALUES (",
                "'run-canary', 'manual', 'success', 5, 6, NULL, 1, 2, 3, 'snapshot-canary'",
                ");"
            ].join("\n")
        );
    } finally {
        sqlite.close();
    }
}

test("ApplicationDatabase upgrades current tables once and retires legacy recovery tables", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        seedLegacyAndCurrentTables(dbPath);

        const applicationDatabase = new ApplicationDatabase(dbPath);
        try {
            const migrations = applicationDatabase.sqlite
                .prepare(
                    "SELECT version, name FROM " + APPLICATION_DATABASE_MIGRATION_TABLE + " ORDER BY version"
                )
                .all();
            assert.deepEqual(migrations, EXPECTED_APPLICATION_MIGRATIONS);

            assert.deepEqual(
                applicationDatabase.sqlite
                    .prepare(
                        "SELECT name FROM main.sqlite_schema WHERE type = 'table' " +
                            "AND name IN ('config_legacy_backup', 'devices_legacy_backup') ORDER BY name"
                    )
                    .all(),
                [],
                "legacy recovery tables are retired after the current schema is established"
            );
            assert.deepEqual(
                applicationDatabase.sqlite
                    .prepare("SELECT id, text FROM scheduled_messages WHERE id = 'scheduled-canary'")
                    .get(),
                { id: "scheduled-canary", text: "hello" }
            );
            assert.deepEqual(tableColumns(applicationDatabase.sqlite, "scheduled_messages"), [
                "id",
                "chat_guid",
                "text",
                "scheduled_for",
                "status",
                "created_at",
                "error",
                "schedule",
                "subject",
                "method",
                "effect_id",
                "selected_message_guid",
                "part_index",
                "sent_at",
                "attachment_name",
                "attachment_data"
            ]);
            assert.deepEqual(tableColumns(applicationDatabase.sqlite, "deletion_observation_state"), [
                "singleton",
                "epoch"
            ]);
            assert.deepEqual(tableColumns(applicationDatabase.sqlite, "deletion_observations"), [
                "sequence",
                "identity",
                "message_guid",
                "chat_guid",
                "delete_date",
                "observed_at"
            ]);
            assert.match(
                (
                    applicationDatabase.sqlite
                        .prepare("SELECT epoch FROM deletion_observation_state WHERE singleton = 1")
                        .get() as { epoch: string }
                ).epoch,
                CANONICAL_RANDOM_UUID
            );

            for (const [table, id] of [
                ["webhooks", "webhook-canary"],
                ["message_backup_runs", "run-canary"]
            ] as const) {
                assert.equal(
                    (applicationDatabase.sqlite.prepare("SELECT id FROM " + table).get() as { id: string }).id,
                    id
                );
            }
            assert.equal(
                (
                    applicationDatabase.sqlite
                        .prepare("SELECT name FROM backups WHERE kind = 'theme' AND name = 'theme-canary'")
                        .get() as { name: string }
                ).name,
                "theme-canary"
            );

            applicationDatabase.sqlite.prepare("INSERT INTO config (key, value) VALUES ('config', '{}')").run();
            assert.equal(
                applicationDatabase.drizzle
                    .select({ value: configTable.value })
                    .from(configTable)
                    .where(eq(configTable.key, "config"))
                    .get()?.value,
                "{}",
                "the owner exposes one working Drizzle handle over the same SQLite connection"
            );
        } finally {
            applicationDatabase.close();
        }

        const reopened = new ApplicationDatabase(dbPath);
        try {
            assert.equal(
                (
                    reopened.sqlite
                        .prepare("SELECT COUNT(*) AS count FROM " + APPLICATION_DATABASE_MIGRATION_TABLE)
                        .get() as { count: number }
                ).count,
                EXPECTED_APPLICATION_MIGRATIONS.length,
                "reopening is idempotent and does not duplicate migration records"
            );
            assert.equal(
                (
                    reopened.sqlite
                        .prepare("SELECT COUNT(*) AS count FROM scheduled_messages WHERE id = 'scheduled-canary'")
                        .get() as { count: number }
                ).count,
                1,
                "reopening preserves migrated data"
            );
        } finally {
            reopened.close();
        }
    });
});

test("v14 retires every database Zrok-token representation and leaves completion pending", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const initialized = new ApplicationDatabase(dbPath);
        initialized.close();

        const seed = new Database(dbPath);
        try {
            seed.prepare("DELETE FROM " + APPLICATION_DATABASE_MIGRATION_TABLE + " WHERE version >= 14").run();
            seed.prepare("DELETE FROM config WHERE key = ?").run(RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY);
            const upsert = seed.prepare(
                "INSERT INTO config (key, value) VALUES (?, ?) " +
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            );
            upsert.run(
                "config",
                JSON.stringify({ socketPort: 4321, zrokToken: "canonical-plaintext", zrok_token: "alias-plaintext" })
            );
            upsert.run(
                "secrets",
                JSON.stringify({
                    password: SYNTHETIC_SIBLING_SECRET_ENVELOPE,
                    zrokToken: "v1.CANONICAL_IV.CANONICAL_CIPHERTEXT.CANONICAL_TAG",
                    zrok_token: "v1.ALIAS_IV.ALIAS_CIPHERTEXT.ALIAS_TAG"
                })
            );
            upsert.run(
                "config_unknown_quarantine_v1",
                JSON.stringify({
                    formatVersion: 1,
                    fields: {
                        retainedFutureField: { exact: ["sibling", null] },
                        zrokToken: "quarantined-canonical",
                        zrok_token: "quarantined-alias"
                    }
                })
            );
        } finally {
            seed.close();
        }

        const migrated = new ApplicationDatabase(dbPath);
        try {
            const read = (key: string): string =>
                (migrated.sqlite.prepare("SELECT value FROM config WHERE key = ?").get(key) as { value: string }).value;
            assert.deepEqual(JSON.parse(read("config")), { socketPort: 4321 });
            assert.deepEqual(JSON.parse(read("secrets")), {
                password: SYNTHETIC_SIBLING_SECRET_ENVELOPE,
                [CONFIG_PLAINTEXT_PURGE_PENDING_KEY]: "1"
            });
            assert.deepEqual(JSON.parse(read("config_unknown_quarantine_v1")), {
                formatVersion: 1,
                fields: { retainedFutureField: { exact: ["sibling", null] } }
            });
            assert.equal(read(RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY), RETIRED_ZROK_TOKEN_CLEANUP_PENDING_VALUE);
            assert.deepEqual(
                migrated.sqlite
                    .prepare(
                        "SELECT version, name FROM " + APPLICATION_DATABASE_MIGRATION_TABLE + " WHERE version = 14"
                    )
                    .get(),
                { version: 14, name: "retired-zrok-token-cleanup" }
            );
        } finally {
            migrated.close();
        }
    });
});

test("legacy backup purge retries interrupted compaction and removes old secret bytes", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const physicalCanary = "LEGACY_BACKUP_PHYSICAL_SECRET_CANARY_" + "x".repeat(512);
        seedLegacyAndCurrentTables(dbPath);
        const seeded = new Database(dbPath);
        seeded.prepare("UPDATE devices SET token = ? WHERE id = 'legacy-device'").run(physicalCanary);
        seeded.close();
        assert.equal(databaseFilesContain(dbPath, physicalCanary), true, "the seed really wrote the canary");

        const nativePrototype = nativeDatabasePrototype();
        const originalPragma = nativePrototype.pragma;
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        let makeNextPurgeCheckpointBusy = true;
        nativePrototype.pragma = function (
            this: Database.Database,
            source: string,
            options?: Database.PragmaOptions
        ): unknown {
            if (
                this.name === canonicalDbPath &&
                source === "wal_checkpoint(TRUNCATE)" &&
                makeNextPurgeCheckpointBusy
            ) {
                makeNextPurgeCheckpointBusy = false;
                return [{ busy: 1, log: 1, checkpointed: 0 }];
            }
            return originalPragma.call(this, source, options);
        };

        try {
            assert.throws(
                () => new ApplicationDatabase(dbPath),
                /WAL checkpoint did not complete without contention/,
                "a busy physical-purge checkpoint fails startup"
            );
        } finally {
            nativePrototype.pragma = originalPragma;
        }

        const interrupted = new Database(dbPath);
        try {
            assert.deepEqual(
                interrupted
                    .prepare(
                        "SELECT version, name FROM " +
                            APPLICATION_DATABASE_MIGRATION_TABLE +
                            " WHERE version = 13"
                    )
                    .get(),
                { version: 13, name: "legacy-backup-purge" },
                "the table drops and ledger record commit together before compaction"
            );
            assert.deepEqual(
                interrupted
                    .prepare(
                        "SELECT name FROM main.sqlite_schema WHERE type = 'table' " +
                            "AND name IN ('config_legacy_backup', 'devices_legacy_backup')"
                    )
                    .all(),
                []
            );
            assert.equal(
                (
                    interrupted.prepare("SELECT value FROM config WHERE key = ?").get(
                        LEGACY_BACKUP_PURGE_PENDING_KEY
                    ) as { value: string }
                ).value,
                "1",
                "the durable marker makes the next startup retry compaction"
            );
        } finally {
            interrupted.close();
        }

        const recovered = new ApplicationDatabase(dbPath);
        try {
            assert.equal(
                recovered.sqlite.prepare("SELECT 1 FROM config WHERE key = ?").get(
                    LEGACY_BACKUP_PURGE_PENDING_KEY
                ),
                undefined,
                "the marker is deleted only after the retry succeeds"
            );
            recovered.verify();
        } finally {
            recovered.close();
        }
        assert.equal(
            databaseFilesContain(dbPath, physicalCanary),
            false,
            "checkpoint, VACUUM, and the final checkpoint remove the retired secret bytes"
        );

        const reopened = new ApplicationDatabase(dbPath);
        try {
            reopened.sqlite.exec("CREATE TABLE config_legacy_backup (secret TEXT)");
            assert.throws(
                () => reopened.verify(),
                /retains forbidden legacy backup table config_legacy_backup/,
                "schema verification rejects a reintroduced exact backup table"
            );
            reopened.sqlite.exec("DROP TABLE config_legacy_backup");
        } finally {
            reopened.close();
        }
    });
});

test("backup revision migration preserves rows, enforces canonical tokens, and safely reruns", () => {
    withTempDirectory(directory => {
        const upgradedPath = path.join(directory, "upgraded.db");
        seedLegacyAndCurrentTables(upgradedPath);

        const upgraded = new ApplicationDatabase(upgradedPath);
        let firstRows: BackupRevisionRow[];
        let upgradedColumns: TableColumnSnapshot[];
        try {
            firstRows = backupRevisionRows(upgraded.sqlite);
            assert.deepEqual(
                firstRows.map(({ revision: _revision, ...row }) => row),
                [
                    {
                        kind: "settings",
                        name: "settings-canary",
                        data: "settings-ciphertext",
                        createdAt: 7,
                        updatedAt: 8
                    },
                    {
                        kind: "theme",
                        name: "theme-canary",
                        data: "{}",
                        createdAt: 3,
                        updatedAt: 4
                    },
                    {
                        kind: "theme",
                        name: "theme-second",
                        data: "theme-ciphertext",
                        createdAt: 5,
                        updatedAt: 6
                    }
                ],
                "the table rebuild changes no established backup field or row"
            );
            assert.equal(
                firstRows.every(row => CANONICAL_BACKUP_REVISION.test(row.revision)),
                true
            );
            assert.equal(
                new Set(firstRows.map(row => row.revision)).size,
                firstRows.length,
                "each established row receives a non-reused 128-bit revision"
            );

            upgradedColumns = tableColumnSnapshot(upgraded.sqlite, "backups");
            assert.deepEqual(upgradedColumns, [
                { cid: 0, name: "kind", type: "TEXT", notnull: 1, dflt_value: null, pk: 1 },
                { cid: 1, name: "name", type: "TEXT", notnull: 1, dflt_value: null, pk: 2 },
                { cid: 2, name: "data", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 },
                { cid: 3, name: "created_at", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 },
                { cid: 4, name: "updated_at", type: "INTEGER", notnull: 1, dflt_value: null, pk: 0 },
                { cid: 5, name: "revision", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 }
            ]);
            const insertInvalid = upgraded.sqlite.prepare(
                "INSERT INTO backups (kind, name, data, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?)"
            );
            assert.throws(
                () =>
                    insertInvalid.run(
                        "theme",
                        "nul-revision",
                        "x",
                        1,
                        1,
                        "0".repeat(16) + "\0" + "0".repeat(15)
                    ),
                /CHECK constraint failed/,
                "the database rejects a 32-byte token whose text is truncated by a hidden NUL"
            );
            assert.throws(
                () => insertInvalid.run("theme", "blob-revision", "x", 1, 1, Buffer.from("0".repeat(32))),
                /CHECK constraint failed/,
                "the database rejects a binary value that only looks like text"
            );
            assert.throws(
                () => insertInvalid.run("theme", "uppercase-revision", "x", 1, 1, "A".repeat(32)),
                /CHECK constraint failed/,
                "the database rejects non-lowercase hexadecimal text"
            );
        } finally {
            upgraded.close();
        }

        const rewind = new Database(upgradedPath);
        rewind.prepare("DELETE FROM " + APPLICATION_DATABASE_MIGRATION_TABLE + " WHERE version >= 12").run();
        rewind.close();

        const reopened = new ApplicationDatabase(upgradedPath);
        try {
            assert.deepEqual(
                backupRevisionRows(reopened.sqlite),
                firstRows,
                "reopening neither regenerates revisions nor changes migrated rows"
            );
            assert.deepEqual(
                reopened.sqlite
                    .prepare("SELECT version, name FROM " + APPLICATION_DATABASE_MIGRATION_TABLE + " ORDER BY version")
                    .all(),
                EXPECTED_APPLICATION_MIGRATIONS,
                "rerunning v12 restores the exact ordered ledger"
            );
        } finally {
            reopened.close();
        }
    });
});

test("webhook identifier migration preserves safe rows and rekeys every unsafe SQLite value", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const sqlite = openPendingWebhookIdentifierMigration(dbPath);
        const safeIds = [
            "842b9cf8-4278-4ed1-98d8-c085bdb7874e",
            "legacy.webhook_~-42",
            "x".repeat(256)
        ];
        const unsafeIds: unknown[] = [
            null,
            Buffer.from([0xde, 0xad, 0xbe, 0xef]),
            "",
            ".",
            "..",
            "legacy/webhook",
            "legacy webhook",
            "café",
            "x".repeat(257)
        ];
        const insert = sqlite.prepare(
            "INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)"
        );
        for (const [index, id] of [...safeIds, ...unsafeIds].entries()) {
            insert.run(
                id,
                `https://hooks.example.invalid/${String(index)}`,
                JSON.stringify([`event-${String(index)}`]),
                `synthetic-secret-${String(index)}`,
                1_800_000_000_000 + index
            );
        }
        const before = webhookInventory(sqlite);
        sqlite.close();

        const migrated = new ApplicationDatabase(dbPath);
        const after = webhookInventory(migrated.sqlite);
        try {
            assert.equal(after.length, before.length, "migration preserves the webhook row count");
            const afterByRowid = new Map(after.map(row => [row.rowid, row]));
            for (const original of before) {
                const current = afterByRowid.get(original.rowid);
                assert.ok(current, "migration preserves every webhook rowid");
                assert.deepEqual(
                    {
                        url: current.url,
                        events: current.events,
                        secret: current.secret,
                        created_at: current.created_at
                    },
                    {
                        url: original.url,
                        events: original.events,
                        secret: original.secret,
                        created_at: original.created_at
                    },
                    "migration changes no non-identifier field"
                );
                if (isWebhookDeletionId(original.id)) {
                    assert.equal(current.id, original.id, "an already-safe identifier remains byte-for-byte stable");
                } else {
                    assert.equal(typeof current.id, "string");
                    assert.match(current.id as string, CANONICAL_RANDOM_UUID);
                    assert.equal(isWebhookDeletionId(current.id), true);
                }
            }
            const migratedIds = after.map(row => row.id);
            assert.equal(new Set(migratedIds).size, migratedIds.length, "every migrated identifier is unique");
            assert.deepEqual(
                migrated.sqlite
                    .prepare(
                        "SELECT version, name FROM " +
                            APPLICATION_DATABASE_MIGRATION_TABLE +
                            " WHERE version = 6"
                    )
                    .all(),
                [{ version: 6, name: "webhook-safe-identifiers" }]
            );
        } finally {
            migrated.close();
        }

        const reopened = new ApplicationDatabase(dbPath);
        try {
            assert.deepEqual(
                webhookInventory(reopened.sqlite).map(row => ({ rowid: row.rowid, id: row.id })),
                after.map(row => ({ rowid: row.rowid, id: row.id })),
                "reopening does not rekey identifiers a second time"
            );
        } finally {
            reopened.close();
        }
    });
});

test("webhook identifier migration targets the exact signed-64-bit rowid above MAX_SAFE_INTEGER", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const sqlite = openPendingWebhookIdentifierMigration(dbPath);
        const safeRowid = 9_007_199_254_740_992n;
        const unsafeRowid = 9_007_199_254_740_993n;
        const insert = sqlite.prepare(
            "INSERT INTO webhooks (rowid, id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        );
        insert.run(
            safeRowid,
            "safe-neighbor",
            "https://hooks.example.invalid/safe-neighbor",
            "[\"safe\"]",
            "safe-secret",
            1
        );
        insert.run(
            unsafeRowid,
            "unsafe/source",
            "https://hooks.example.invalid/unsafe-source",
            "[\"unsafe\"]",
            "unsafe-secret",
            2
        );
        const before = webhookInventory(sqlite);
        sqlite.close();

        const migrated = new ApplicationDatabase(dbPath);
        try {
            const after = webhookInventory(migrated.sqlite);
            assert.deepEqual(
                after.map(row => row.rowid),
                [safeRowid, unsafeRowid],
                "migration preserves both adjacent signed-64-bit rowids"
            );
            const safeNeighbor = after.find(row => row.rowid === safeRowid);
            const unsafeSource = after.find(row => row.rowid === unsafeRowid);
            assert.ok(safeNeighbor);
            assert.ok(unsafeSource);
            assert.equal(safeNeighbor.id, "safe-neighbor", "the rounded rowid must not update the safe neighbor");
            assert.equal(isWebhookDeletionId(unsafeSource.id), true, "the exact unsafe source row is rekeyed");
            assert.match(unsafeSource.id as string, CANONICAL_RANDOM_UUID);
            assert.deepEqual(
                after.map(({ rowid, url, events, secret, created_at }) => ({
                    rowid,
                    url,
                    events,
                    secret,
                    created_at
                })),
                before.map(({ rowid, url, events, secret, created_at }) => ({
                    rowid,
                    url,
                    events,
                    secret,
                    created_at
                })),
                "migration preserves the non-identifier inventory of both adjacent rows"
            );
        } finally {
            migrated.close();
        }
    });
});

test("webhook identifier migration retries generated-id collisions and bounds exhaustion", () => {
    withTempDirectory(directory => {
        const retryPath = path.join(directory, "retry.db");
        const retryDatabase = openPendingWebhookIdentifierMigration(retryPath);
        let retryTriggerCalls = 0;
        retryDatabase.function("force_webhook_id_collision", () => {
            retryTriggerCalls += 1;
            return retryTriggerCalls <= 2 ? 1 : 0;
        });
        retryDatabase
            .prepare(
                "INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)"
            )
            .run("collision/source", "https://hooks.example.invalid/retry", "[]", null, 1);
        retryDatabase.exec(
            [
                "CREATE TRIGGER force_generated_webhook_id_collision",
                "BEFORE UPDATE OF id ON webhooks",
                "WHEN OLD.id = 'collision/source' AND force_webhook_id_collision() = 1",
                "BEGIN",
                "INSERT INTO webhooks (id, url, events, secret, created_at)",
                "VALUES (NEW.id, 'https://collision.example.invalid', '[]', NULL, 0);",
                "END;"
            ].join("\n")
        );

        migrateApplicationDatabase(retryDatabase);
        const retriedId = (retryDatabase.prepare("SELECT id FROM webhooks").get() as { id: unknown }).id;
        assert.equal(retryTriggerCalls, 3, "two deterministic collisions are retried before success");
        assert.equal(typeof retriedId, "string");
        assert.match(retriedId as string, CANONICAL_RANDOM_UUID);
        assert.equal(isWebhookDeletionId(retriedId), true);
        retryDatabase.close();

        const exhaustedPath = path.join(directory, "exhausted.db");
        const exhaustedDatabase = openPendingWebhookIdentifierMigration(exhaustedPath);
        let exhaustedTriggerCalls = 0;
        exhaustedDatabase.function("force_webhook_id_collision", () => {
            exhaustedTriggerCalls += 1;
            return 1;
        });
        exhaustedDatabase
            .prepare(
                "INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)"
            )
            .run("collision/exhausted", "https://hooks.example.invalid/exhausted", "[]", null, 2);
        exhaustedDatabase.exec(
            [
                "CREATE TRIGGER exhaust_generated_webhook_id_collisions",
                "BEFORE UPDATE OF id ON webhooks",
                "WHEN OLD.id = 'collision/exhausted' AND force_webhook_id_collision() = 1",
                "BEGIN",
                "INSERT INTO webhooks (id, url, events, secret, created_at)",
                "VALUES (NEW.id, 'https://collision.example.invalid', '[]', NULL, 0);",
                "END;"
            ].join("\n")
        );

        assert.throws(
            () => migrateApplicationDatabase(exhaustedDatabase),
            error => error instanceof Error && error.message === WEBHOOK_IDENTIFIER_MIGRATION_FAILURE
        );
        assert.equal(exhaustedTriggerCalls, 8, "generated-id collision retries have a fixed upper bound");
        assert.equal(
            (exhaustedDatabase.prepare("SELECT id FROM webhooks").get() as { id: unknown }).id,
            "collision/exhausted",
            "collision exhaustion rolls back the attempted identifier updates"
        );
        assert.equal(
            (
                exhaustedDatabase
                    .prepare(
                        "SELECT COUNT(*) AS count FROM " +
                            APPLICATION_DATABASE_MIGRATION_TABLE +
                            " WHERE version = 6"
                    )
                    .get() as { count: number }
            ).count,
            0,
            "collision exhaustion does not record migration 6"
        );
        exhaustedDatabase.exec("DROP TRIGGER exhaust_generated_webhook_id_collisions");
        migrateApplicationDatabase(exhaustedDatabase);
        const recoveredId = (exhaustedDatabase.prepare("SELECT id FROM webhooks").get() as { id: unknown }).id;
        assert.equal(isWebhookDeletionId(recoveredId), true, "a later clean retry completes the migration");
        exhaustedDatabase.close();
    });
});

test("webhook identifier migration rolls back a deterministic mid-migration failure and retries", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const sqlite = openPendingWebhookIdentifierMigration(dbPath);
        const insert = sqlite.prepare(
            "INSERT INTO webhooks (id, url, events, secret, created_at) VALUES (?, ?, ?, ?, ?)"
        );
        insert.run("first/unsafe", "https://hooks.example.invalid/first", "[\"first\"]", "first-secret", 1);
        insert.run("second/unsafe", "https://hooks.example.invalid/second", "[\"second\"]", "second-secret", 2);
        const before = webhookInventory(sqlite);
        sqlite.exec(
            [
                "CREATE TRIGGER reject_second_webhook_identifier_update",
                "BEFORE UPDATE OF id ON webhooks",
                "WHEN OLD.id = 'second/unsafe'",
                "BEGIN",
                "SELECT RAISE(IGNORE);",
                "END;"
            ].join("\n")
        );
        sqlite.close();

        assert.throws(
            () => new ApplicationDatabase(dbPath),
            error => error instanceof Error && error.message === WEBHOOK_IDENTIFIER_MIGRATION_FAILURE,
            "migration errors expose only fixed, value-free guidance"
        );

        const inspected = new Database(dbPath);
        try {
            assert.deepEqual(webhookInventory(inspected), before, "the first update rolls back with the second failure");
            assert.equal(
                (
                    inspected
                        .prepare(
                            "SELECT COUNT(*) AS count FROM " +
                                APPLICATION_DATABASE_MIGRATION_TABLE +
                                " WHERE version = 6"
                        )
                        .get() as { count: number }
                ).count,
                0,
                "the failed migration has no ledger row"
            );
            inspected.exec("DROP TRIGGER reject_second_webhook_identifier_update");
        } finally {
            inspected.close();
        }

        const recovered = new ApplicationDatabase(dbPath);
        try {
            const recoveredRows = webhookInventory(recovered.sqlite);
            assert.deepEqual(
                recoveredRows.map(row => row.rowid),
                before.map(row => row.rowid),
                "retry preserves the original rowids"
            );
            assert.ok(recoveredRows.every(row => isWebhookDeletionId(row.id)));
            assert.ok(recoveredRows.every(row => typeof row.id === "string" && CANONICAL_RANDOM_UUID.test(row.id)));
        } finally {
            recovered.close();
        }
    });
});

test("each migration and its ledger row roll back together", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const seed = new Database(dbPath);
        seed.exec(
            [
                "CREATE TABLE " + APPLICATION_DATABASE_MIGRATION_TABLE + " (",
                "version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL",
                ");",
                "CREATE TRIGGER reject_second_migration",
                "BEFORE INSERT ON " + APPLICATION_DATABASE_MIGRATION_TABLE,
                "WHEN NEW.version = 2",
                "BEGIN",
                "SELECT RAISE(ABORT, 'forced migration ledger failure');",
                "END;",
                "CREATE TABLE scheduled_messages (",
                "id TEXT PRIMARY KEY, chat_guid TEXT NOT NULL, text TEXT NOT NULL,",
                "scheduled_for INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, error TEXT",
                ");",
                "INSERT INTO scheduled_messages VALUES",
                "('legacy-row', 'chat', 'preserve-me', 1, 'pending', 1, NULL);"
            ].join("\n")
        );
        seed.close();

        assert.throws(() => new ApplicationDatabase(dbPath), /forced migration ledger failure/);

        const inspected = new Database(dbPath);
        try {
            assert.deepEqual(
                inspected
                    .prepare(
                        "SELECT version, name FROM " +
                            APPLICATION_DATABASE_MIGRATION_TABLE +
                            " ORDER BY version"
                    )
                    .all(),
                [{ version: 1, name: "config-and-devices" }],
                "the first migration committed independently"
            );
            assert.deepEqual(
                tableColumns(inspected, "scheduled_messages"),
                ["id", "chat_guid", "text", "scheduled_for", "status", "created_at", "error"],
                "the second migration's ALTER statements rolled back with its rejected ledger row"
            );
            assert.equal(
                (
                    inspected
                        .prepare("SELECT text FROM scheduled_messages WHERE id = 'legacy-row'")
                        .get() as { text: string }
                ).text,
                "preserve-me"
            );
            inspected.exec("DROP TRIGGER reject_second_migration");
        } finally {
            inspected.close();
        }

        const recovered = new ApplicationDatabase(dbPath);
        try {
            assert.equal(tableColumns(recovered.sqlite, "scheduled_messages").includes("attachment_data"), true);
            assert.equal(
                (
                    recovered.sqlite
                        .prepare("SELECT COUNT(*) AS count FROM " + APPLICATION_DATABASE_MIGRATION_TABLE)
                        .get() as { count: number }
                ).count,
                EXPECTED_APPLICATION_MIGRATIONS.length
            );
        } finally {
            recovered.close();
        }
    });
});

test("ApplicationDatabase retries transient WAL setup contention and restores the normal busy timeout", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        const nativePrototype = nativeDatabasePrototype();
        const originalPragma = nativePrototype.pragma;
        let applicationDatabase: ApplicationDatabase | undefined;
        let walAttempts = 0;
        const observedBusyTimeouts: unknown[] = [];
        nativePrototype.pragma = function (
            this: Database.Database,
            source: string,
            options?: Database.PragmaOptions
        ): unknown {
            if (this.name === canonicalDbPath && source === "journal_mode = WAL") {
                walAttempts += 1;
                observedBusyTimeouts.push(originalPragma.call(this, "busy_timeout", { simple: true }));
                if (walAttempts === 1) {
                    throw new Database.SqliteError("database is locked", "SQLITE_BUSY");
                }
                if (walAttempts === 2) {
                    throw new Database.SqliteError("database is locked", "SQLITE_BUSY_RECOVERY");
                }
            }
            return originalPragma.call(this, source, options);
        };

        try {
            applicationDatabase = new ApplicationDatabase(dbPath);
            assert.equal(walAttempts, 3);
            assert.deepEqual(observedBusyTimeouts, [
                WAL_SETUP_BUSY_TIMEOUT_MS,
                WAL_SETUP_BUSY_TIMEOUT_MS,
                WAL_SETUP_BUSY_TIMEOUT_MS
            ]);
            assert.equal(applicationDatabase.sqlite.pragma("journal_mode", { simple: true }), "wal");
            assert.equal(applicationDatabase.sqlite.pragma("busy_timeout", { simple: true }), 5_000);
            assert.equal(
                (
                    applicationDatabase.sqlite
                        .prepare("SELECT COUNT(*) AS count FROM " + APPLICATION_DATABASE_MIGRATION_TABLE)
                        .get() as { count: number }
                ).count,
                EXPECTED_APPLICATION_MIGRATIONS.length
            );
        } finally {
            nativePrototype.pragma = originalPragma;
            applicationDatabase?.close();
        }
    });
});

test("ApplicationDatabase bounds persistent WAL setup contention and closes the failed connection", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        const nativePrototype = nativeDatabasePrototype();
        const originalPragma = nativePrototype.pragma;
        const originalClose = nativePrototype.close;
        const busyError = new Database.SqliteError("database is locked", "SQLITE_BUSY");
        let walAttempts = 0;
        let closeCalls = 0;
        nativePrototype.pragma = function (
            this: Database.Database,
            source: string,
            options?: Database.PragmaOptions
        ): unknown {
            if (this.name === canonicalDbPath && source === "journal_mode = WAL") {
                walAttempts += 1;
                throw busyError;
            }
            return originalPragma.call(this, source, options);
        };
        nativePrototype.close = function (this: Database.Database): void {
            if (this.name === canonicalDbPath) closeCalls += 1;
            originalClose.call(this);
        };

        try {
            assert.throws(
                () => new ApplicationDatabase(dbPath),
                error => error === busyError,
                "the original SQLite BUSY error remains actionable after the bounded retry window"
            );
            assert.equal(walAttempts, WAL_SETUP_MAX_ATTEMPTS);
            assert.equal(closeCalls, 1);
        } finally {
            nativePrototype.pragma = originalPragma;
            nativePrototype.close = originalClose;
        }
    });
});

test("ApplicationDatabase preserves a non-BUSY WAL setup error without retrying and closes once", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        const nativePrototype = nativeDatabasePrototype();
        const originalPragma = nativePrototype.pragma;
        const originalClose = nativePrototype.close;
        const ioError = new Database.SqliteError("disk input/output error", "SQLITE_IOERR");
        let walAttempts = 0;
        let closeCalls = 0;
        nativePrototype.pragma = function (
            this: Database.Database,
            source: string,
            options?: Database.PragmaOptions
        ): unknown {
            if (this.name === canonicalDbPath && source === "journal_mode = WAL") {
                walAttempts += 1;
                throw ioError;
            }
            return originalPragma.call(this, source, options);
        };
        nativePrototype.close = function (this: Database.Database): void {
            if (this.name === canonicalDbPath) closeCalls += 1;
            originalClose.call(this);
        };

        try {
            assert.throws(
                () => new ApplicationDatabase(dbPath),
                error => error === ioError,
                "non-lock SQLite failures must retain their original classification"
            );
            assert.equal(walAttempts, 1);
            assert.equal(closeCalls, 1);
        } finally {
            nativePrototype.pragma = originalPragma;
            nativePrototype.close = originalClose;
        }
    });
});

test("ApplicationDatabase fails closed when SQLite does not enter WAL mode", () => {
    withTempDirectory(directory => {
        const dbPath = path.join(directory, "config.db");
        const canonicalDbPath = canonicalDatabasePath(dbPath);
        const nativePrototype = nativeDatabasePrototype();
        const originalPragma = nativePrototype.pragma;
        const originalClose = nativePrototype.close;
        let closeCalls = 0;
        nativePrototype.pragma = function (
            this: Database.Database,
            source: string,
            options?: Database.PragmaOptions
        ): unknown {
            if (this.name === canonicalDbPath && source === "journal_mode = WAL") return "delete";
            return originalPragma.call(this, source, options);
        };
        nativePrototype.close = function (this: Database.Database): void {
            if (this.name === canonicalDbPath) closeCalls += 1;
            originalClose.call(this);
        };

        try {
            assert.throws(() => new ApplicationDatabase(dbPath), /did not enter WAL mode/);
            assert.equal(closeCalls, 1);
        } finally {
            nativePrototype.pragma = originalPragma;
            nativePrototype.close = originalClose;
        }
    });
});

test("concurrent process starts serialize the versioned migration ledger", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-application-db-concurrent-"));
    const dbPath = path.join(directory, "config.db");
    const seed = new Database(dbPath);
    seed.exec(
        [
            "CREATE TABLE webhooks (",
            "id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL,",
            "secret TEXT, created_at INTEGER NOT NULL",
            ");",
            "INSERT INTO webhooks VALUES",
            "('concurrent/unsafe', 'https://example.invalid', '[\"*\"]', NULL, 2);"
        ].join("\n")
    );
    seed.close();
    const workers = Array.from({ length: 8 }, () => prepareApplicationDatabaseChild(dbPath));
    try {
        await Promise.all(workers.map(worker => worker.ready));
        await Promise.all(workers.map(worker => worker.release()));

        const inspected = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
            assert.deepEqual(
                inspected
                    .prepare(
                        "SELECT version, name FROM " +
                            APPLICATION_DATABASE_MIGRATION_TABLE +
                            " ORDER BY version"
                    )
                    .all(),
                EXPECTED_APPLICATION_MIGRATIONS,
                "every migration is recorded exactly once despite overlapping starts"
            );
            assert.equal(
                isWebhookDeletionId((inspected.prepare("SELECT id FROM webhooks").get() as { id: unknown }).id),
                true,
                "the concurrently applied identifier migration completes once"
            );
            assert.equal(inspected.pragma("integrity_check", { simple: true }), "ok");
            assert.equal(inspected.pragma("journal_mode", { simple: true }), "wal");
        } finally {
            inspected.close();
        }
    } finally {
        await Promise.all(workers.map(worker => worker.terminate()));
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("startup rollback and outer cleanup close the application connection only once", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-application-db-rollback-"));
    const applicationDatabase = new ApplicationDatabase(path.join(directory, "config.db"));
    const canonicalDbPath = applicationDatabase.sqlite.name;
    const nativePrototype = Object.getPrototypeOf(applicationDatabase.sqlite) as {
        close(this: Database.Database): void;
    };
    const originalClose = nativePrototype.close;
    let configCloseCalls = 0;
    nativePrototype.close = function (this: Database.Database): void {
        if (this.name === canonicalDbPath) configCloseCalls += 1;
        originalClose.call(this);
    };

    try {
        const supervisor = new Supervisor(
            [
                applicationDatabase,
                {
                    name: "forced-startup-failure",
                    start: () => {
                        throw new Error("forced startup failure");
                    }
                }
            ],
            createConsoleLogger("application-database-test", { level: "fatal" })
        );

        const result = await supervisor.start();
        assert.equal(result.ok, false);
        // Mirrors startBbdBackend's outer catch after Supervisor already rolled back.
        applicationDatabase.close();
        assert.equal(configCloseCalls, 1);
        assert.equal(applicationDatabase.sqlite.open, false);
    } finally {
        nativePrototype.close = originalClose;
        applicationDatabase.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("ApplicationDatabase rejects ambiguous schemas and unsupported migration history", () => {
    withTempDirectory(directory => {
        const malformedPath = path.join(directory, "malformed.db");
        const malformed = new Database(malformedPath);
        malformed.exec("CREATE TABLE scheduled_messages (id TEXT PRIMARY KEY, mystery TEXT)");
        malformed.close();
        assert.throws(
            () => new ApplicationDatabase(malformedPath),
            /scheduled_messages has unexpected column mystery|scheduled_messages is missing required column/
        );

        const futurePath = path.join(directory, "future.db");
        const future = new Database(futurePath);
        future.exec(
            [
                "CREATE TABLE " + APPLICATION_DATABASE_MIGRATION_TABLE + " (",
                "version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL",
                ");",
                "INSERT INTO " +
                    APPLICATION_DATABASE_MIGRATION_TABLE +
                    " VALUES (99, 'future-canary', 1);"
            ].join("\n")
        );
        future.close();
        assert.throws(() => new ApplicationDatabase(futurePath), /migration history is unsupported at 99\/future-canary/);

        const ledgerExtraPath = path.join(directory, "ledger-extra.db");
        new ApplicationDatabase(ledgerExtraPath).close();
        const ledgerExtra = new Database(ledgerExtraPath);
        ledgerExtra.exec("ALTER TABLE deletion_observations ADD COLUMN unexpected TEXT");
        ledgerExtra.close();
        assert.throws(
            () => new ApplicationDatabase(ledgerExtraPath),
            /deletion_observations has unexpected column unexpected/
        );
    });
});

test("ApplicationDatabase close is idempotent and rejects verification afterwards", () => {
    withTempDirectory(directory => {
        const applicationDatabase = new ApplicationDatabase(path.join(directory, "config.db"));
        assert.equal(applicationDatabase.sqlite.open, true);
        applicationDatabase.verify();
        applicationDatabase.close();
        applicationDatabase.close();
        assert.equal(applicationDatabase.sqlite.open, false);
        assert.throws(() => applicationDatabase.verify(), /application database is closed/);
        assert.throws(() => applicationDatabase.sqlite.prepare("SELECT 1"), /not open|closed/i);
    });
});

test("ApplicationDatabase enforces owner-only paths and refuses a symlink target", () => {
    withTempDirectory(directory => {
        fs.chmodSync(directory, 0o755);
        const dbPath = path.join(directory, "config.db");
        const applicationDatabase = new ApplicationDatabase(dbPath);
        const databaseFamily = [dbPath, dbPath + "-wal", dbPath + "-shm"];
        try {
            assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
            for (const filePath of databaseFamily) {
                assert.equal(fs.statSync(filePath).mode & 0o777, 0o600, path.basename(filePath));
                fs.chmodSync(filePath, 0o644);
            }
            assert.throws(() => applicationDatabase.verify(), /owner-only mode 0600/);
            for (const filePath of databaseFamily) assert.equal(fs.statSync(filePath).mode & 0o777, 0o644);
        } finally {
            applicationDatabase.close();
        }

        const reopened = new ApplicationDatabase(dbPath);
        try {
            reopened.verify();
            for (const filePath of databaseFamily) {
                assert.equal(fs.statSync(filePath).mode & 0o777, 0o600, path.basename(filePath) + " repaired");
            }
        } finally {
            reopened.close();
        }
    });

    withTempDirectory(directory => {
        const targetPath = path.join(directory, "target.db");
        const linkedPath = path.join(directory, "config.db");
        fs.writeFileSync(targetPath, "application-db-target-canary", { mode: 0o644 });
        fs.symlinkSync(targetPath, linkedPath);

        assert.throws(() => new ApplicationDatabase(linkedPath), /symbolic|regular single-link|sensitive file/i);
        assert.equal(fs.readFileSync(targetPath, "utf8"), "application-db-target-canary");
        assert.equal(fs.statSync(targetPath).mode & 0o777, 0o644);
    });
});
