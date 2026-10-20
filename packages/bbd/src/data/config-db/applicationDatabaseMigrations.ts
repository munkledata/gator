import { randomBytes, randomUUID } from "node:crypto";
import { isWebhookDeletionId } from "@bluebubbles/admin-contract";
import Database from "better-sqlite3";
import { migrateMessageState, verifyMessageStateSchema } from "./messageStateSchema";

export const APPLICATION_DATABASE_MIGRATION_TABLE = "bbd_schema_migrations";
export const LEGACY_BACKUP_PURGE_PENDING_KEY = "__bbd_internal_legacy_backup_purge_pending_v1__";
/**
 * Storage-private Zrok cleanup state. This build writes only `pending` (v14 and the strip) and never
 * reads it. Older releases read it and write `complete` after the purge, so keep writing it in case
 * of a rollback.
 */
export const RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY = "__bbd_internal_retired_zrok_token_cleanup_v1__";
export const RETIRED_ZROK_TOKEN_CLEANUP_PENDING_VALUE = "pending";
/** Shared with VaultedConfigStore's existing crash-safe physical-purge recovery path. */
export const CONFIG_PLAINTEXT_PURGE_PENDING_KEY = "__bbd_plaintext_purge_pending_v1__";
export const CONFIG_PLAINTEXT_PURGE_PENDING_VALUE = "1";
export const DELETION_OBSERVATION_STATE_TABLE = "deletion_observation_state";
export const DELETION_OBSERVATIONS_TABLE = "deletion_observations";
export const DELETION_OBSERVATIONS_IDENTITY_INDEX = "deletion_observations_identity_unique";

interface ColumnDefinition {
    name: string;
    type: "INTEGER" | "TEXT";
    notNull: boolean;
    primaryKey: number;
}

interface ColumnInfo {
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
}

interface ApplicationMigration {
    version: number;
    name: string;
    up(sqlite: Database.Database): void;
}

const CONFIG_COLUMNS: readonly ColumnDefinition[] = [
    { name: "key", type: "TEXT", notNull: false, primaryKey: 1 },
    { name: "value", type: "TEXT", notNull: true, primaryKey: 0 }
];

const DEVICE_BASE_COLUMNS: readonly ColumnDefinition[] = [
    { name: "id", type: "TEXT", notNull: false, primaryKey: 1 },
    { name: "name", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "provider", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "registration", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "created_at", type: "INTEGER", notNull: true, primaryKey: 0 },
    { name: "last_active_at", type: "INTEGER", notNull: false, primaryKey: 0 }
];

const DEVICE_PUSH_ENCRYPTION_KEY_ENVELOPE_ADDITION = {
    definition: {
        name: "push_encryption_key_envelope",
        type: "TEXT",
        notNull: false,
        primaryKey: 0
    } as const,
    sql: "ALTER TABLE devices ADD COLUMN push_encryption_key_envelope TEXT"
};

const DEVICE_COLUMNS: readonly ColumnDefinition[] = [
    ...DEVICE_BASE_COLUMNS,
    DEVICE_PUSH_ENCRYPTION_KEY_ENVELOPE_ADDITION.definition
];

const DEVICE_CREDENTIAL_COLUMNS: readonly ColumnDefinition[] = [
    { name: "id", type: "TEXT", notNull: false, primaryKey: 1 },
    { name: "device_id", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "name", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "verifier", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "scopes", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "created_at", type: "INTEGER", notNull: true, primaryKey: 0 },
    { name: "last_used_at", type: "INTEGER", notNull: false, primaryKey: 0 },
    { name: "revoked_at", type: "INTEGER", notNull: false, primaryKey: 0 }
];

interface IndexListRow {
    name: string;
    unique: number;
    partial: number;
}

interface IndexInfoRow {
    seqno: number;
    name: string;
}

function assertExactUniqueIndex(
    sqlite: Database.Database,
    table: string,
    indexName: string,
    expectedColumns: readonly string[]
): void {
    const index = (sqlite.prepare("PRAGMA index_list(" + table + ")").all() as IndexListRow[])
        .find(candidate => candidate.name === indexName);
    if (!index || index.unique !== 1 || index.partial !== 0) {
        throw new Error("application database schema is ambiguous: " + table + " is missing required unique index");
    }
    const columns = (sqlite.prepare("PRAGMA index_info(" + indexName + ")").all() as IndexInfoRow[])
        .sort((left, right) => left.seqno - right.seqno)
        .map(column => column.name);
    if (
        columns.length !== expectedColumns.length ||
        columns.some((column, indexPosition) => column !== expectedColumns[indexPosition])
    ) {
        throw new Error("application database schema is ambiguous: " + table + " has an invalid unique index");
    }
}

const SCHEDULED_BASE_COLUMNS: readonly ColumnDefinition[] = [
    { name: "id", type: "TEXT", notNull: false, primaryKey: 1 },
    { name: "chat_guid", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "text", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "scheduled_for", type: "INTEGER", notNull: true, primaryKey: 0 },
    { name: "status", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "created_at", type: "INTEGER", notNull: true, primaryKey: 0 },
    { name: "error", type: "TEXT", notNull: false, primaryKey: 0 }
];

const SCHEDULED_ADDITIONS = [
    {
        definition: { name: "schedule", type: "TEXT", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN schedule TEXT"
    },
    {
        definition: { name: "subject", type: "TEXT", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN subject TEXT"
    },
    {
        definition: { name: "method", type: "TEXT", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN method TEXT"
    },
    {
        definition: { name: "effect_id", type: "TEXT", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN effect_id TEXT"
    },
    {
        definition: { name: "selected_message_guid", type: "TEXT", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN selected_message_guid TEXT"
    },
    {
        definition: { name: "part_index", type: "INTEGER", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN part_index INTEGER"
    },
    {
        definition: { name: "sent_at", type: "INTEGER", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN sent_at INTEGER"
    },
    {
        definition: { name: "attachment_name", type: "TEXT", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN attachment_name TEXT"
    },
    {
        definition: { name: "attachment_data", type: "TEXT", notNull: false, primaryKey: 0 } as const,
        sql: "ALTER TABLE scheduled_messages ADD COLUMN attachment_data TEXT"
    }
] as const;

const SCHEDULED_COLUMNS: readonly ColumnDefinition[] = [
    ...SCHEDULED_BASE_COLUMNS,
    ...SCHEDULED_ADDITIONS.map(addition => addition.definition)
];

const WEBHOOK_BASE_COLUMNS: readonly ColumnDefinition[] = [
    { name: "id", type: "TEXT", notNull: false, primaryKey: 1 },
    { name: "url", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "events", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "secret", type: "TEXT", notNull: false, primaryKey: 0 },
    { name: "created_at", type: "INTEGER", notNull: true, primaryKey: 0 }
];

const WEBHOOK_SECRET_ENVELOPE_ADDITION = {
    definition: { name: "secret_envelope", type: "TEXT", notNull: false, primaryKey: 0 } as const,
    sql: "ALTER TABLE webhooks ADD COLUMN secret_envelope TEXT"
};

const WEBHOOK_SECRET_COLUMNS: readonly ColumnDefinition[] = [
    ...WEBHOOK_BASE_COLUMNS,
    WEBHOOK_SECRET_ENVELOPE_ADDITION.definition
];

const WEBHOOK_LAST_USED_ADDITION = {
    definition: { name: "last_used_at", type: "INTEGER", notNull: false, primaryKey: 0 } as const,
    sql: "ALTER TABLE webhooks ADD COLUMN last_used_at INTEGER"
};

const WEBHOOK_COLUMNS: readonly ColumnDefinition[] = [
    ...WEBHOOK_SECRET_COLUMNS,
    WEBHOOK_LAST_USED_ADDITION.definition
];

const BACKUP_BASE_COLUMNS: readonly ColumnDefinition[] = [
    { name: "kind", type: "TEXT", notNull: true, primaryKey: 1 },
    { name: "name", type: "TEXT", notNull: true, primaryKey: 2 },
    { name: "data", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "created_at", type: "INTEGER", notNull: true, primaryKey: 0 },
    { name: "updated_at", type: "INTEGER", notNull: true, primaryKey: 0 }
];

const BACKUP_REVISION_COLUMN = {
    name: "revision",
    type: "TEXT",
    notNull: true,
    primaryKey: 0
} as const;

const BACKUP_COLUMNS: readonly ColumnDefinition[] = [...BACKUP_BASE_COLUMNS, BACKUP_REVISION_COLUMN];

const BACKUP_REVISION_MIGRATION_TABLE = "backups_revision_v12";
const BACKUP_REVISION_GENERATION_ATTEMPTS = 8;
const CANONICAL_BACKUP_REVISION = /^[0-9a-f]{32}$/;
const BACKUP_REVISION_COLUMN_SQL =
    "revision TEXT NOT NULL CHECK (" +
    "typeof(revision) = 'text' AND " +
    "length(revision) = 32 AND " +
    "length(CAST(revision AS BLOB)) = 32 AND " +
    "revision NOT GLOB '*[^0-9a-f]*'" +
    ")";

interface BackupMigrationRow {
    rowid: bigint;
}

const MESSAGE_BACKUP_RUN_COLUMNS: readonly ColumnDefinition[] = [
    { name: "id", type: "TEXT", notNull: false, primaryKey: 1 },
    { name: "trigger", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "status", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "started_at", type: "INTEGER", notNull: true, primaryKey: 0 },
    { name: "finished_at", type: "INTEGER", notNull: false, primaryKey: 0 },
    { name: "error", type: "TEXT", notNull: false, primaryKey: 0 },
    { name: "chats_exported", type: "INTEGER", notNull: false, primaryKey: 0 },
    { name: "attachments_copied", type: "INTEGER", notNull: false, primaryKey: 0 },
    { name: "bytes_copied", type: "INTEGER", notNull: false, primaryKey: 0 },
    { name: "snapshot_name", type: "TEXT", notNull: false, primaryKey: 0 }
];

const DELETION_OBSERVATION_STATE_COLUMNS: readonly ColumnDefinition[] = [
    { name: "singleton", type: "INTEGER", notNull: false, primaryKey: 1 },
    { name: "epoch", type: "TEXT", notNull: true, primaryKey: 0 }
];

const DELETION_OBSERVATION_COLUMNS: readonly ColumnDefinition[] = [
    { name: "sequence", type: "INTEGER", notNull: false, primaryKey: 1 },
    { name: "identity", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "message_guid", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "chat_guid", type: "TEXT", notNull: false, primaryKey: 0 },
    { name: "delete_date", type: "INTEGER", notNull: true, primaryKey: 0 },
    { name: "observed_at", type: "INTEGER", notNull: true, primaryKey: 0 }
];

const MIGRATION_COLUMNS: readonly ColumnDefinition[] = [
    { name: "version", type: "INTEGER", notNull: false, primaryKey: 1 },
    { name: "name", type: "TEXT", notNull: true, primaryKey: 0 },
    { name: "applied_at", type: "INTEGER", notNull: true, primaryKey: 0 }
];

function columnsFor(sqlite: Database.Database, table: string): ColumnInfo[] {
    return sqlite.prepare("PRAGMA table_info(" + table + ")").all() as ColumnInfo[];
}

function describeColumn(column: ColumnInfo): string {
    return (
        column.type.toUpperCase() +
        "/" +
        (column.notnull === 1 ? "required" : "nullable") +
        "/pk" +
        String(column.pk)
    );
}

function expectedDescription(column: ColumnDefinition): string {
    return column.type + "/" + (column.notNull ? "required" : "nullable") + "/pk" + String(column.primaryKey);
}

function assertColumnsMatch(
    table: string,
    actualColumns: readonly ColumnInfo[],
    expectedColumns: readonly ColumnDefinition[],
    allowMissing: ReadonlySet<string> = new Set(),
    allowAdditional = true
): void {
    const expectedByName = new Map(expectedColumns.map(column => [column.name, column]));
    const actualByName = new Map(actualColumns.map(column => [column.name, column]));

    for (const actual of actualColumns) {
        const expected = expectedByName.get(actual.name);
        if (!expected) {
            if (allowAdditional) continue;
            throw new Error(
                "application database schema is ambiguous: " + table + " has unexpected column " + actual.name
            );
        }
        const matches =
            actual.type.toUpperCase() === expected.type &&
            (actual.notnull === 1) === expected.notNull &&
            actual.pk === expected.primaryKey;
        if (!matches) {
            throw new Error(
                "application database schema is ambiguous: " +
                    table +
                    "." +
                    actual.name +
                    " is " +
                    describeColumn(actual) +
                    ", expected " +
                    expectedDescription(expected)
            );
        }
    }

    for (const expected of expectedColumns) {
        if (!actualByName.has(expected.name) && !allowMissing.has(expected.name)) {
            throw new Error(
                "application database schema is ambiguous: " +
                    table +
                    " is missing required column " +
                    expected.name
            );
        }
    }
}

function assertCurrentTable(
    sqlite: Database.Database,
    table: string,
    expectedColumns: readonly ColumnDefinition[]
): void {
    const actual = columnsFor(sqlite, table);
    if (actual.length === 0) {
        throw new Error("application database migration did not create required table " + table);
    }
    assertColumnsMatch(table, actual, expectedColumns);
}

function assertBackupBaseSchema(sqlite: Database.Database): void {
    const actual = columnsFor(sqlite, "backups");
    if (actual.length === 0) {
        throw new Error("application database migration did not create required table backups");
    }
    assertColumnsMatch("backups", actual, BACKUP_BASE_COLUMNS, new Set(), false);
}

function assertBackupRevisionInventory(sqlite: Database.Database): void {
    const inventory = sqlite
        .prepare(
            "SELECT COUNT(*) AS total, COUNT(DISTINCT revision) AS distinctRevisions," +
                " COALESCE(SUM(CASE WHEN typeof(revision) <> 'text'" +
                " OR length(revision) <> 32" +
                " OR length(CAST(revision AS BLOB)) <> 32" +
                " OR revision GLOB '*[^0-9a-f]*' THEN 1 ELSE 0 END), 0) AS invalidRevisions" +
                " FROM backups"
        )
        .get() as { total: number; distinctRevisions: number; invalidRevisions: number };
    if (inventory.invalidRevisions !== 0 || inventory.distinctRevisions !== inventory.total) {
        throw new Error("application database backup revision migration failed");
    }
}

function generateUnusedBackupRevision(used: Set<string>): string {
    for (let attempt = 0; attempt < BACKUP_REVISION_GENERATION_ATTEMPTS; attempt += 1) {
        const candidate = randomBytes(16).toString("hex");
        if (!CANONICAL_BACKUP_REVISION.test(candidate) || used.has(candidate)) continue;
        used.add(candidate);
        return candidate;
    }
    throw new Error("application database backup revision migration failed");
}

function assertCurrentBackupSchema(sqlite: Database.Database): void {
    const actual = columnsFor(sqlite, "backups");
    if (actual.length === 0) {
        throw new Error("application database migration did not create required table backups");
    }
    assertColumnsMatch("backups", actual, BACKUP_COLUMNS, new Set(), false);
    const revision = actual.find(column => column.name === BACKUP_REVISION_COLUMN.name);
    if (!revision || revision.dflt_value !== null) {
        throw new Error("application database schema is ambiguous: backups.revision has a default");
    }
    const definition = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'backups'").get() as
        { sql: unknown } | undefined;
    if (typeof definition?.sql !== "string" || !definition.sql.includes(BACKUP_REVISION_COLUMN_SQL)) {
        throw new Error("application database schema is ambiguous: backups.revision lacks its canonical constraint");
    }
}

function assertAutoincrementPrimaryKey(sqlite: Database.Database, table: string, column: string): void {
    const row = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
        { sql: unknown } | undefined;
    const pattern = new RegExp("\\b" + column + "\\s+INTEGER\\s+PRIMARY\\s+KEY\\s+AUTOINCREMENT\\b", "i");
    if (typeof row?.sql !== "string" || !pattern.test(row.sql)) {
        throw new Error("application database schema is ambiguous: " + table + "." + column + " is not AUTOINCREMENT");
    }
}

// Stage one legacy copy so a crash before the final retirement migration remains recoverable.
function backupLegacyTableIfNeeded(
    sqlite: Database.Database,
    table: "config" | "devices",
    marker: string
): void {
    const columns = columnsFor(sqlite, table);
    if (columns.length === 0 || columns.some(column => column.name === marker)) return;

    const backup = table + "_legacy_backup";
    const existingBackup = sqlite
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(backup);
    if (existingBackup) {
        // Keep the first recovery source intact until version 13 retires it, rather than replacing
        // it if another incompatible table appears between migration attempts.
        sqlite.exec("DROP TABLE " + table);
    } else {
        sqlite.exec("ALTER TABLE " + table + " RENAME TO " + backup);
    }
}

function migrateConfigAndDevices(sqlite: Database.Database): void {
    backupLegacyTableIfNeeded(sqlite, "config", "key");
    backupLegacyTableIfNeeded(sqlite, "devices", "provider");
    sqlite.exec(
        "CREATE TABLE IF NOT EXISTS config (" +
            "key TEXT PRIMARY KEY, value TEXT NOT NULL" +
            ");" +
            "CREATE TABLE IF NOT EXISTS devices (" +
            "id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL," +
            "registration TEXT NOT NULL, created_at INTEGER NOT NULL, last_active_at INTEGER" +
            ");"
    );
    assertCurrentTable(sqlite, "config", CONFIG_COLUMNS);
    assertCurrentTable(sqlite, "devices", DEVICE_BASE_COLUMNS);
}

function migrateScheduledMessages(sqlite: Database.Database): void {
    const existing = columnsFor(sqlite, "scheduled_messages");
    if (existing.length === 0) {
        sqlite.exec(
            "CREATE TABLE scheduled_messages (" +
                "id TEXT PRIMARY KEY, chat_guid TEXT NOT NULL, text TEXT NOT NULL," +
                "scheduled_for INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL," +
                "error TEXT, schedule TEXT, subject TEXT, method TEXT, effect_id TEXT," +
                "selected_message_guid TEXT, part_index INTEGER, sent_at INTEGER," +
                "attachment_name TEXT, attachment_data TEXT" +
                ");"
        );
    } else {
        const optionalNames = new Set(SCHEDULED_ADDITIONS.map(addition => addition.definition.name));
        assertColumnsMatch("scheduled_messages", existing, SCHEDULED_COLUMNS, optionalNames);
        const existingNames = new Set(existing.map(column => column.name));
        for (const addition of SCHEDULED_ADDITIONS) {
            if (!existingNames.has(addition.definition.name)) sqlite.exec(addition.sql);
        }
    }
    assertCurrentTable(sqlite, "scheduled_messages", SCHEDULED_COLUMNS);
}

function migrateWebhooks(sqlite: Database.Database): void {
    sqlite.exec(
        "CREATE TABLE IF NOT EXISTS webhooks (" +
            "id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL," +
            "secret TEXT, created_at INTEGER NOT NULL" +
            ");"
    );
    // Version 3 owns the historical five-column shape. The encrypted envelope is added by the
    // later versioned migration so an established ledger and a fresh database take one path.
    assertCurrentTable(sqlite, "webhooks", WEBHOOK_BASE_COLUMNS);
}

function migrateBackups(sqlite: Database.Database): void {
    sqlite.exec(
        "CREATE TABLE IF NOT EXISTS backups (" +
            "kind TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL," +
            "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL," +
            "PRIMARY KEY (kind, name)" +
            ");"
    );
    // Version 4 owns the historical five-column shape. Version 12 rebuilds it with the required
    // no-default revision token after backfilling every established row.
    assertBackupBaseSchema(sqlite);
}

function migrateBackupRevisions(sqlite: Database.Database): void {
    const existing = columnsFor(sqlite, "backups");
    if (existing.some(column => column.name === BACKUP_REVISION_COLUMN.name)) {
        // This admits an exact already-completed schema when a test/recovery tool has rewound only
        // the ledger. Values remain stable instead of receiving fresh tokens a second time.
        assertCurrentBackupSchema(sqlite);
        assertBackupRevisionInventory(sqlite);
        return;
    }
    assertBackupBaseSchema(sqlite);

    sqlite.exec(
        "CREATE TABLE " +
            BACKUP_REVISION_MIGRATION_TABLE +
            " (" +
            "kind TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL," +
            "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL," +
            BACKUP_REVISION_COLUMN_SQL +
            ", PRIMARY KEY (kind, name)" +
            ");"
    );
    const rows = sqlite
        .prepare("SELECT rowid FROM backups ORDER BY rowid")
        .safeIntegers()
        .all() as BackupMigrationRow[];
    const used = new Set<string>();
    const copy = sqlite.prepare(
        "INSERT INTO " +
            BACKUP_REVISION_MIGRATION_TABLE +
            " (kind, name, data, created_at, updated_at, revision)" +
            " SELECT kind, name, data, created_at, updated_at, ? FROM backups WHERE rowid = ?"
    );
    for (const row of rows) {
        const result = copy.run(generateUnusedBackupRevision(used), row.rowid);
        if (result.changes !== 1) {
            throw new Error("application database backup revision migration failed");
        }
    }
    sqlite.exec(
        "DROP TABLE backups;" +
            "ALTER TABLE " +
            BACKUP_REVISION_MIGRATION_TABLE +
            " RENAME TO backups;"
    );
    assertCurrentBackupSchema(sqlite);
    assertBackupRevisionInventory(sqlite);
}

function migrateMessageBackupRuns(sqlite: Database.Database): void {
    sqlite.exec(
        "CREATE TABLE IF NOT EXISTS message_backup_runs (" +
            "id TEXT PRIMARY KEY, trigger TEXT NOT NULL, status TEXT NOT NULL," +
            "started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT," +
            "chats_exported INTEGER, attachments_copied INTEGER, bytes_copied INTEGER," +
            "snapshot_name TEXT" +
            ");"
    );
    assertCurrentTable(sqlite, "message_backup_runs", MESSAGE_BACKUP_RUN_COLUMNS);
}

function assertDeletionObservationSchema(sqlite: Database.Database): void {
    assertColumnsMatch(
        DELETION_OBSERVATION_STATE_TABLE,
        columnsFor(sqlite, DELETION_OBSERVATION_STATE_TABLE),
        DELETION_OBSERVATION_STATE_COLUMNS,
        new Set(),
        false
    );
    assertColumnsMatch(
        DELETION_OBSERVATIONS_TABLE,
        columnsFor(sqlite, DELETION_OBSERVATIONS_TABLE),
        DELETION_OBSERVATION_COLUMNS,
        new Set(),
        false
    );
    assertAutoincrementPrimaryKey(sqlite, DELETION_OBSERVATIONS_TABLE, "sequence");
    assertExactUniqueIndex(sqlite, DELETION_OBSERVATIONS_TABLE, DELETION_OBSERVATIONS_IDENTITY_INDEX, ["identity"]);
}

function migrateDeletionObservations(sqlite: Database.Database): void {
    sqlite.exec(
        "CREATE TABLE IF NOT EXISTS " +
            DELETION_OBSERVATION_STATE_TABLE +
            " (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), epoch TEXT NOT NULL);" +
            "CREATE TABLE IF NOT EXISTS " +
            DELETION_OBSERVATIONS_TABLE +
            " (sequence INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT NOT NULL," +
            " message_guid TEXT NOT NULL, chat_guid TEXT, delete_date INTEGER NOT NULL," +
            " observed_at INTEGER NOT NULL);" +
            "CREATE UNIQUE INDEX IF NOT EXISTS " +
            DELETION_OBSERVATIONS_IDENTITY_INDEX +
            " ON " +
            DELETION_OBSERVATIONS_TABLE +
            "(identity);"
    );
    assertDeletionObservationSchema(sqlite);
    sqlite
        .prepare(
            "INSERT INTO " +
                DELETION_OBSERVATION_STATE_TABLE +
                " (singleton, epoch) VALUES (1, ?) ON CONFLICT(singleton) DO NOTHING"
        )
        .run(randomUUID());
}

const WEBHOOK_IDENTIFIER_GENERATION_ATTEMPTS = 8;
const WEBHOOK_IDENTIFIER_MIGRATION_FAILURE = "application database webhook identifier migration failed";

interface WebhookIdentifierRow {
    rowid: bigint;
    id: unknown;
}

function webhookIdentifierMigrationFailure(): Error {
    return new Error(WEBHOOK_IDENTIFIER_MIGRATION_FAILURE);
}

function isWebhookIdentifierCollision(error: unknown): boolean {
    return (
        error instanceof Database.SqliteError &&
        (error.code === "SQLITE_CONSTRAINT_PRIMARYKEY" || error.code === "SQLITE_CONSTRAINT_UNIQUE")
    );
}

function migrateWebhookSafeIdentifiers(sqlite: Database.Database): void {
    try {
        const rows = sqlite
            .prepare("SELECT rowid, id FROM webhooks ORDER BY rowid")
            .safeIntegers()
            .all() as WebhookIdentifierRow[];
        const identifierExists = sqlite.prepare("SELECT 1 FROM webhooks WHERE id = ? LIMIT 1");
        const updateIdentifier = sqlite.prepare("UPDATE webhooks SET id = ? WHERE rowid = ?");

        for (const row of rows) {
            if (isWebhookDeletionId(row.id)) continue;

            let updated = false;
            for (let attempt = 0; attempt < WEBHOOK_IDENTIFIER_GENERATION_ATTEMPTS; attempt += 1) {
                const candidate = randomUUID();
                if (!isWebhookDeletionId(candidate) || identifierExists.get(candidate) !== undefined) continue;
                try {
                    const result = updateIdentifier.run(candidate, row.rowid);
                    if (result.changes !== 1) throw webhookIdentifierMigrationFailure();
                    updated = true;
                    break;
                } catch (error) {
                    if (isWebhookIdentifierCollision(error)) continue;
                    throw error;
                }
            }
            if (!updated) throw webhookIdentifierMigrationFailure();
        }
    } catch (error) {
        if (error instanceof Error && error.message === WEBHOOK_IDENTIFIER_MIGRATION_FAILURE) throw error;
        throw webhookIdentifierMigrationFailure();
    }
}

function migrateWebhookSecretEnvelopeColumn(sqlite: Database.Database): void {
    const existing = columnsFor(sqlite, "webhooks");
    const optional = new Set([WEBHOOK_SECRET_ENVELOPE_ADDITION.definition.name]);
    assertColumnsMatch("webhooks", existing, WEBHOOK_SECRET_COLUMNS, optional);
    if (!existing.some(column => column.name === WEBHOOK_SECRET_ENVELOPE_ADDITION.definition.name)) {
        sqlite.exec(WEBHOOK_SECRET_ENVELOPE_ADDITION.sql);
    }
    assertCurrentTable(sqlite, "webhooks", WEBHOOK_SECRET_COLUMNS);
}

function migrateDevicePushEncryptionKeyEnvelopeColumn(sqlite: Database.Database): void {
    const existing = columnsFor(sqlite, "devices");
    const optional = new Set([DEVICE_PUSH_ENCRYPTION_KEY_ENVELOPE_ADDITION.definition.name]);
    assertColumnsMatch("devices", existing, DEVICE_COLUMNS, optional);
    if (
        !existing.some(
            column => column.name === DEVICE_PUSH_ENCRYPTION_KEY_ENVELOPE_ADDITION.definition.name
        )
    ) {
        sqlite.exec(DEVICE_PUSH_ENCRYPTION_KEY_ENVELOPE_ADDITION.sql);
    }
    assertCurrentTable(sqlite, "devices", DEVICE_COLUMNS);
}

function migrateDeviceCredentials(sqlite: Database.Database): void {
    sqlite.exec(
        "CREATE TABLE IF NOT EXISTS device_credentials (" +
            "id TEXT PRIMARY KEY, device_id TEXT NOT NULL, name TEXT NOT NULL," +
            "verifier TEXT NOT NULL, scopes TEXT NOT NULL, created_at INTEGER NOT NULL," +
            "last_used_at INTEGER, revoked_at INTEGER" +
            ");" +
            "CREATE UNIQUE INDEX IF NOT EXISTS device_credentials_verifier_unique " +
            "ON device_credentials(verifier);" +
            "CREATE UNIQUE INDEX IF NOT EXISTS device_credentials_device_unique " +
            "ON device_credentials(device_id);"
    );
    assertCurrentTable(sqlite, "device_credentials", DEVICE_CREDENTIAL_COLUMNS);
    assertExactUniqueIndex(sqlite, "device_credentials", "device_credentials_verifier_unique", ["verifier"]);
    assertExactUniqueIndex(sqlite, "device_credentials", "device_credentials_device_unique", ["device_id"]);
}

function migrateWebhookLastUsed(sqlite: Database.Database): void {
    const existing = columnsFor(sqlite, "webhooks");
    const optional = new Set([WEBHOOK_LAST_USED_ADDITION.definition.name]);
    assertColumnsMatch("webhooks", existing, WEBHOOK_COLUMNS, optional);
    if (!existing.some(column => column.name === WEBHOOK_LAST_USED_ADDITION.definition.name)) {
        sqlite.exec(WEBHOOK_LAST_USED_ADDITION.sql);
    }
    assertCurrentTable(sqlite, "webhooks", WEBHOOK_COLUMNS);
}

const LEGACY_BACKUP_TABLES = ["config_legacy_backup", "devices_legacy_backup"] as const;

function mainTableExists(sqlite: Database.Database, table: string): boolean {
    return (
        sqlite
            .prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?")
            .get(table) !== undefined
    );
}

function migrateLegacyBackupPurge(sqlite: Database.Database): void {
    if (LEGACY_BACKUP_TABLES.some(table => mainTableExists(sqlite, table))) {
        sqlite
            .prepare(
                "INSERT INTO config (key, value) VALUES (?, '1') " +
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            )
            .run(LEGACY_BACKUP_PURGE_PENDING_KEY);
    }
    sqlite.exec(
        "DROP TABLE IF EXISTS main.config_legacy_backup;" +
            "DROP TABLE IF EXISTS main.devices_legacy_backup;"
    );
}

const RETIRED_ZROK_TOKEN_KEYS = ["zrokToken", "zrok_token"] as const;
const ACTIVE_CONFIG_ROW_KEY = "config";
const ENCRYPTED_SECRETS_ROW_KEY = "secrets";
const UNKNOWN_CONFIG_QUARANTINE_ROW_KEY = "config_unknown_quarantine_v1";
const RETIRED_ZROK_CLEANUP_JSON_MAX_BYTES = 1 * 1024 * 1024;

interface ConfigValueRow {
    value: unknown;
}

/** Value-free summary of the storage half of the retired Zrok-token cleanup. */
export interface RetiredZrokTokenStorageStripResult {
    readonly removedConfigFields: number;
    readonly removedSecretEnvelopes: number;
    readonly removedQuarantineFields: number;
    readonly plaintextPurgePending: boolean;
}

type RetiredZrokCleanupMetadataKind = "config" | "secrets" | "quarantine";

/** Fixed and value-free: malformed recovery data must never be copied into an error. */
class RetiredZrokTokenCleanupMetadataError extends Error {
    readonly code = "EINVAL";

    constructor(kind: RetiredZrokCleanupMetadataKind) {
        super(
            kind === "config"
                ? "Saved configuration metadata is invalid."
                : kind === "secrets"
                  ? "Encrypted credential metadata is invalid."
                  : "Saved configuration recovery metadata is invalid."
        );
        this.name =
            kind === "config"
                ? "ConfigPayloadMetadataError"
                : kind === "secrets"
                  ? "EncryptedSecretsMetadataError"
                  : "ConfigUnknownQuarantineMetadataError";
    }
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Ensure parse/stringify cannot silently rewrite a sibling recovery value. */
function isLosslessCleanupJsonValue(value: unknown): boolean {
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
    if (Array.isArray(value)) return value.every(isLosslessCleanupJsonValue);
    if (!isJsonRecord(value)) return false;
    return Object.values(value).every(isLosslessCleanupJsonValue);
}

function parseCleanupJsonRecord(value: unknown, kind: RetiredZrokCleanupMetadataKind): Record<string, unknown> {
    if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > RETIRED_ZROK_CLEANUP_JSON_MAX_BYTES) {
        throw new RetiredZrokTokenCleanupMetadataError(kind);
    }
    try {
        const parsed: unknown = JSON.parse(value);
        if (!isJsonRecord(parsed)) throw new RetiredZrokTokenCleanupMetadataError(kind);
        return parsed;
    } catch (error) {
        if (error instanceof RetiredZrokTokenCleanupMetadataError) throw error;
        throw new RetiredZrokTokenCleanupMetadataError(kind);
    }
}

function withoutRetiredZrokTokenKeys(source: Readonly<Record<string, unknown>>): {
    value: Record<string, unknown>;
    removed: number;
} {
    const entries: Array<[string, unknown]> = [];
    let removed = 0;
    for (const [key, value] of Object.entries(source)) {
        if ((RETIRED_ZROK_TOKEN_KEYS as readonly string[]).includes(key)) {
            removed += 1;
        } else {
            entries.push([key, value]);
        }
    }
    return { value: Object.fromEntries(entries), removed };
}

function serializeCleanupJson(value: Readonly<Record<string, unknown>>, kind: RetiredZrokCleanupMetadataKind): string {
    if (!isLosslessCleanupJsonValue(value)) throw new RetiredZrokTokenCleanupMetadataError(kind);
    try {
        const serialized = JSON.stringify(value);
        if (
            typeof serialized !== "string" ||
            Buffer.byteLength(serialized, "utf8") > RETIRED_ZROK_CLEANUP_JSON_MAX_BYTES
        ) {
            throw new RetiredZrokTokenCleanupMetadataError(kind);
        }
        return serialized;
    } catch (error) {
        if (error instanceof RetiredZrokTokenCleanupMetadataError) throw error;
        throw new RetiredZrokTokenCleanupMetadataError(kind);
    }
}

function readConfigValueRow(sqlite: Database.Database, key: string): ConfigValueRow | undefined {
    return sqlite.prepare("SELECT value FROM config WHERE key = ?").get(key) as ConfigValueRow | undefined;
}

/**
 * Remove every database representation of the two retired Zrok token names in one transaction.
 * The existing vault purge marker commits with the redaction, so a crash can delay physical
 * compaction but can never make it optional. The vault's startup purge then compacts the file.
 */
export function stripRetiredZrokTokenStorage(
    sqlite: Database.Database,
    options: { deferUnreadableSecrets?: boolean } = {}
): RetiredZrokTokenStorageStripResult {
    const strip = sqlite.transaction((): RetiredZrokTokenStorageStripResult => {
        const configRow = readConfigValueRow(sqlite, ACTIVE_CONFIG_ROW_KEY);
        const secretsRow = readConfigValueRow(sqlite, ENCRYPTED_SECRETS_ROW_KEY);
        const quarantineRow = readConfigValueRow(sqlite, UNKNOWN_CONFIG_QUARANTINE_ROW_KEY);

        const config = configRow ? parseCleanupJsonRecord(configRow.value, "config") : undefined;
        const quarantine = quarantineRow ? parseCleanupJsonRecord(quarantineRow.value, "quarantine") : undefined;

        const cleanedConfig = config ? withoutRetiredZrokTokenKeys(config) : { value: {}, removed: 0 };
        let cleanedQuarantineFields: { value: Record<string, unknown>; removed: number } = {
            value: {},
            removed: 0
        };
        if (quarantine !== undefined) {
            const quarantineKeys = Object.keys(quarantine);
            if (quarantineKeys.length !== 2 || quarantine.formatVersion !== 1 || !isJsonRecord(quarantine.fields)) {
                throw new RetiredZrokTokenCleanupMetadataError("quarantine");
            }
            cleanedQuarantineFields = withoutRetiredZrokTokenKeys(quarantine.fields);
        }

        let secrets: Record<string, unknown>;
        try {
            secrets = secretsRow ? parseCleanupJsonRecord(secretsRow.value, "secrets") : {};
        } catch (error) {
            // Preserve the established Vault error boundary when only the encrypted row is
            // malformed. If another row needs redaction, fail before #load can erase it outside
            // this all-or-nothing cleanup; startup can retry after the bad vault row is repaired.
            if (
                options.deferUnreadableSecrets &&
                cleanedConfig.removed === 0 &&
                cleanedQuarantineFields.removed === 0
            ) {
                return {
                    removedConfigFields: 0,
                    removedSecretEnvelopes: 0,
                    removedQuarantineFields: 0,
                    plaintextPurgePending: false
                };
            }
            throw error;
        }
        const cleanedSecrets = withoutRetiredZrokTokenKeys(secrets);

        // Every surviving envelope remains the exact same opaque string. A malformed sibling
        // aborts before any row changes instead of being silently filtered or rewritten.
        if (Object.values(cleanedSecrets.value).some(value => typeof value !== "string")) {
            if (
                options.deferUnreadableSecrets &&
                cleanedConfig.removed === 0 &&
                cleanedSecrets.removed === 0 &&
                cleanedQuarantineFields.removed === 0
            ) {
                return {
                    removedConfigFields: 0,
                    removedSecretEnvelopes: 0,
                    removedQuarantineFields: 0,
                    plaintextPurgePending: false
                };
            }
            throw new RetiredZrokTokenCleanupMetadataError("secrets");
        }

        const removedRepresentations = cleanedConfig.removed + cleanedSecrets.removed + cleanedQuarantineFields.removed;
        if (removedRepresentations > 0) {
            const nextSecrets = {
                ...cleanedSecrets.value,
                [CONFIG_PLAINTEXT_PURGE_PENDING_KEY]: CONFIG_PLAINTEXT_PURGE_PENDING_VALUE
            };
            const secretsValue = serializeCleanupJson(nextSecrets, "secrets");
            sqlite
                .prepare(
                    "INSERT INTO config (key, value) VALUES (?, ?) " +
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                )
                .run(ENCRYPTED_SECRETS_ROW_KEY, secretsValue);

            if (cleanedConfig.removed > 0) {
                sqlite
                    .prepare("UPDATE config SET value = ? WHERE key = ?")
                    .run(serializeCleanupJson(cleanedConfig.value, "config"), ACTIVE_CONFIG_ROW_KEY);
            }

            if (cleanedQuarantineFields.removed > 0) {
                if (Object.keys(cleanedQuarantineFields.value).length === 0) {
                    sqlite.prepare("DELETE FROM config WHERE key = ?").run(UNKNOWN_CONFIG_QUARANTINE_ROW_KEY);
                } else {
                    sqlite
                        .prepare("UPDATE config SET value = ? WHERE key = ?")
                        .run(
                            serializeCleanupJson(
                                { formatVersion: 1, fields: cleanedQuarantineFields.value },
                                "quarantine"
                            ),
                            UNKNOWN_CONFIG_QUARANTINE_ROW_KEY
                        );
                }
            }

            // A representation appearing after an earlier completion invalidates that completion.
            sqlite
                .prepare(
                    "INSERT INTO config (key, value) VALUES (?, ?) " +
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
                )
                .run(RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY, RETIRED_ZROK_TOKEN_CLEANUP_PENDING_VALUE);
        }

        const plaintextPurgePending =
            removedRepresentations > 0 ||
            secrets[CONFIG_PLAINTEXT_PURGE_PENDING_KEY] === CONFIG_PLAINTEXT_PURGE_PENDING_VALUE;
        return {
            removedConfigFields: cleanedConfig.removed,
            removedSecretEnvelopes: cleanedSecrets.removed,
            removedQuarantineFields: cleanedQuarantineFields.removed,
            plaintextPurgePending
        };
    });
    return strip.immediate();
}

function migrateRetiredZrokTokenCleanup(sqlite: Database.Database): void {
    sqlite
        .prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
        .run(RETIRED_ZROK_TOKEN_CLEANUP_STATE_KEY, RETIRED_ZROK_TOKEN_CLEANUP_PENDING_VALUE);
    stripRetiredZrokTokenStorage(sqlite, { deferUnreadableSecrets: true });
}

const APPLICATION_MIGRATIONS: readonly ApplicationMigration[] = [
    { version: 1, name: "config-and-devices", up: migrateConfigAndDevices },
    { version: 2, name: "scheduled-messages", up: migrateScheduledMessages },
    { version: 3, name: "webhooks", up: migrateWebhooks },
    { version: 4, name: "client-backups", up: migrateBackups },
    { version: 5, name: "message-backup-runs", up: migrateMessageBackupRuns },
    { version: 6, name: "webhook-safe-identifiers", up: migrateWebhookSafeIdentifiers },
    { version: 7, name: "webhook-secret-envelope-column", up: migrateWebhookSecretEnvelopeColumn },
    {
        version: 8,
        name: "device-push-encryption-key-envelope-column",
        up: migrateDevicePushEncryptionKeyEnvelopeColumn
    },
    { version: 9, name: "scoped-device-credentials", up: migrateDeviceCredentials },
    { version: 10, name: "webhook-last-used", up: migrateWebhookLastUsed },
    { version: 11, name: "deletion-observation-ledger", up: migrateDeletionObservations },
    { version: 12, name: "client-backup-revisions", up: migrateBackupRevisions },
    { version: 13, name: "legacy-backup-purge", up: migrateLegacyBackupPurge },
    { version: 14, name: "retired-zrok-token-cleanup", up: migrateRetiredZrokTokenCleanup },
    { version: 15, name: "versioned-message-state", up: migrateMessageState }
];

function prepareMigrationTable(sqlite: Database.Database): void {
    sqlite.exec(
        "CREATE TABLE IF NOT EXISTS " +
            APPLICATION_DATABASE_MIGRATION_TABLE +
            " (" +
            "version INTEGER PRIMARY KEY," +
            "name TEXT NOT NULL UNIQUE," +
            "applied_at INTEGER NOT NULL" +
            ");"
    );
    const actual = columnsFor(sqlite, APPLICATION_DATABASE_MIGRATION_TABLE);
    if (actual.length === 0) {
        throw new Error("application database migration did not create its migration ledger");
    }
    // This table belongs only to the migration engine. Unlike application data tables, an
    // additive column here is not a harmless legacy extension: it can change ledger semantics.
    assertColumnsMatch(APPLICATION_DATABASE_MIGRATION_TABLE, actual, MIGRATION_COLUMNS, new Set(), false);
}

function readAppliedMigrations(sqlite: Database.Database): Array<{ version: number; name: string }> {
    return sqlite
        .prepare("SELECT version, name FROM " + APPLICATION_DATABASE_MIGRATION_TABLE + " ORDER BY version")
        .all() as Array<{ version: number; name: string }>;
}

function assertAppliedMigrationsAreKnown(applied: readonly { version: number; name: string }[]): void {
    for (const [index, row] of applied.entries()) {
        const expected = APPLICATION_MIGRATIONS[index];
        if (!expected || row.version !== expected.version || row.name !== expected.name) {
            const expectedLabel = expected ? String(expected.version) + "/" + expected.name : "no newer migration";
            throw new Error(
                "application database migration history is unsupported at " +
                    String(row.version) +
                    "/" +
                    row.name +
                    "; expected " +
                    expectedLabel
            );
        }
    }
}

export function migrateApplicationDatabase(sqlite: Database.Database): void {
    prepareMigrationTable(sqlite);
    const applyNextMigration = sqlite.transaction((): boolean => {
        // Read history only after BEGIN IMMEDIATE has acquired the write reservation. Two daemon
        // starts therefore cannot both decide the same migration is pending.
        const applied = readAppliedMigrations(sqlite);
        assertAppliedMigrationsAreKnown(applied);
        const migration = APPLICATION_MIGRATIONS[applied.length];
        if (!migration) return false;

        migration.up(sqlite);
        sqlite
            .prepare(
                "INSERT INTO " +
                    APPLICATION_DATABASE_MIGRATION_TABLE +
                    " (version, name, applied_at) VALUES (?, ?, ?)"
            )
            .run(migration.version, migration.name, Date.now());
        return true;
    });

    // Each version and its ledger row commit together. A later failure leaves prior versions
    // durably recorded, while its own schema changes and record are rolled back as one unit.
    while (applyNextMigration.immediate()) {
        // The next iteration re-reads history under a fresh write reservation.
    }
    verifyApplicationDatabaseSchema(sqlite);
}

export function verifyApplicationDatabaseSchema(sqlite: Database.Database): void {
    for (const table of LEGACY_BACKUP_TABLES) {
        if (mainTableExists(sqlite, table)) {
            throw new Error("application database schema retains forbidden legacy backup table " + table);
        }
    }
    assertCurrentTable(sqlite, "config", CONFIG_COLUMNS);
    assertCurrentTable(sqlite, "devices", DEVICE_COLUMNS);
    assertCurrentTable(sqlite, "scheduled_messages", SCHEDULED_COLUMNS);
    assertCurrentTable(sqlite, "webhooks", WEBHOOK_COLUMNS);
    assertCurrentBackupSchema(sqlite);
    assertCurrentTable(sqlite, "message_backup_runs", MESSAGE_BACKUP_RUN_COLUMNS);
    assertCurrentTable(sqlite, "device_credentials", DEVICE_CREDENTIAL_COLUMNS);
    assertDeletionObservationSchema(sqlite);
    verifyMessageStateSchema(sqlite);
    assertExactUniqueIndex(sqlite, "device_credentials", "device_credentials_verifier_unique", ["verifier"]);
    assertExactUniqueIndex(sqlite, "device_credentials", "device_credentials_device_unique", ["device_id"]);
    const migrationColumns = columnsFor(sqlite, APPLICATION_DATABASE_MIGRATION_TABLE);
    if (migrationColumns.length === 0) {
        throw new Error("application database migration did not create its migration ledger");
    }
    assertColumnsMatch(
        APPLICATION_DATABASE_MIGRATION_TABLE,
        migrationColumns,
        MIGRATION_COLUMNS,
        new Set(),
        false
    );
}
