import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { backupsTable } from "../data/config-db/tables";
import {
    assertBackupListResponseCapacity,
    assertBackupStorageCapacity,
    assertBackupUpsertCapacity,
    BackupRevisionConflictError,
    BACKUP_SLOT_LIMITS,
    generateBackupRevision,
    isBackupRevision,
    nextBackupUpdatedAt,
    type Backup,
    type BackupDeleteOptions,
    type BackupKind,
    type BackupStore,
    type BackupUpsertOptions,
    type UpsertResult
} from "./Backup";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";

const BACKUP_DATA_STORAGE_BYTES_SQL = sql<number>`length(CAST(${backupsTable.data} AS BLOB))`;
const BACKUP_NAME_STORAGE_BYTES_SQL = sql<number>`length(CAST(${backupsTable.name} AS BLOB))`;

const ADMITTED_BACKUP_ROW_STORAGE_SQL = sql<boolean>`
    typeof(${backupsTable.kind}) = 'text'
    AND ${backupsTable.kind} IN ('theme', 'settings')
    AND typeof(${backupsTable.name}) = 'text'
    AND ${backupsTable.name} <> ''
    AND typeof(${backupsTable.data}) = 'text'
    AND typeof(${backupsTable.revision}) = 'text'
    AND length(${backupsTable.revision}) = 32
    AND length(CAST(${backupsTable.revision} AS BLOB)) = 32
    AND ${backupsTable.revision} NOT GLOB '*[^0-9a-f]*'
    AND typeof(${backupsTable.createdAt}) IN ('integer', 'real')
    AND ${backupsTable.createdAt} >= 0
    AND typeof(${backupsTable.updatedAt}) IN ('integer', 'real')
    AND ${backupsTable.updatedAt} >= 0
`;

/** Production backup store (better-sqlite3 via Drizzle). Keyed by (kind, name). */
export class DrizzleBackupStore implements BackupStore {
    readonly #db: BetterSQLite3Database;

    constructor(database: ApplicationDatabaseConnection) {
        this.#db = database.drizzle;
    }

    async list(kind: BackupKind): Promise<Backup[]> {
        return this.#db.transaction(tx => {
            const usage = tx
                .select({ dataBytes: BACKUP_DATA_STORAGE_BYTES_SQL, nameBytes: BACKUP_NAME_STORAGE_BYTES_SQL })
                .from(backupsTable)
                .where(eq(backupsTable.kind, kind))
                .limit(BACKUP_SLOT_LIMITS.slotsPerKind + 1)
                .all();
            assertBackupStorageCapacity(usage);

            const backups = tx
                .select()
                .from(backupsTable)
                .where(and(eq(backupsTable.kind, kind), ADMITTED_BACKUP_ROW_STORAGE_SQL))
                .orderBy(asc(backupsTable.name))
                .all()
                .flatMap(row => {
                    const backup = classifyBackupRow(row);
                    return backup ? [backup] : [];
                });
            assertBackupListResponseCapacity(backups);
            return backups;
        });
    }

    async get(kind: BackupKind, name: string): Promise<Backup | null> {
        const row = this.#db
            .select()
            .from(backupsTable)
            .where(and(eq(backupsTable.kind, kind), eq(backupsTable.name, name), ADMITTED_BACKUP_ROW_STORAGE_SQL))
            .get();
        return row ? (classifyBackupRow(row) ?? null) : null;
    }

    async upsert(kind: BackupKind, name: string, data: string, options?: BackupUpsertOptions): Promise<UpsertResult> {
        return this.#db.transaction(
            tx => {
                // IMMEDIATE takes SQLite's write reservation before this revision check. Keeping
                // the callback synchronous makes compare + write one atomic action, so two
                // writers presenting the same revision cannot both commit.
                const existing = tx
                    .select({
                        createdAt: backupsTable.createdAt,
                        updatedAt: backupsTable.updatedAt,
                        revision: backupsTable.revision,
                        dataBytes: BACKUP_DATA_STORAGE_BYTES_SQL,
                        nameBytes: BACKUP_NAME_STORAGE_BYTES_SQL
                    })
                    .from(backupsTable)
                    .where(and(eq(backupsTable.kind, kind), eq(backupsTable.name, name)))
                    .get();
                if (
                    options !== undefined &&
                    (options.expectedRevision === null
                        ? existing !== undefined
                        : existing?.revision !== options.expectedRevision)
                ) {
                    throw new BackupRevisionConflictError();
                }
                const usage = tx
                    .select({ dataBytes: BACKUP_DATA_STORAGE_BYTES_SQL, nameBytes: BACKUP_NAME_STORAGE_BYTES_SQL })
                    .from(backupsTable)
                    .where(eq(backupsTable.kind, kind))
                    .limit(BACKUP_SLOT_LIMITS.slotsPerKind + 1)
                    .all();
                assertBackupUpsertCapacity({
                    name,
                    data,
                    existingUsage:
                        existing === undefined
                            ? undefined
                            : { dataBytes: existing.dataBytes, nameBytes: existing.nameBytes },
                    storedUsage: usage
                });
                const now = Date.now();
                const revision = generateBackupRevision();
                if (revision === existing?.revision) {
                    throw new Error("backup revision generator returned a repeated revision");
                }
                const updatedAt = nextBackupUpdatedAt(now, existing?.updatedAt);
                const prospectiveBackup: Backup = {
                    kind,
                    name,
                    data,
                    revision,
                    createdAt: existing?.createdAt ?? now,
                    updatedAt
                };
                const existingBackups = tx
                    .select()
                    .from(backupsTable)
                    .where(
                        and(eq(backupsTable.kind, kind), ne(backupsTable.name, name), ADMITTED_BACKUP_ROW_STORAGE_SQL)
                    )
                    .all()
                    .flatMap(row => {
                        const backup = classifyBackupRow(row);
                        return backup ? [backup] : [];
                    });
                assertBackupListResponseCapacity([...existingBackups, prospectiveBackup]);
                const row = tx
                    .insert(backupsTable)
                    .values({
                        kind,
                        name,
                        data,
                        revision,
                        createdAt: prospectiveBackup.createdAt,
                        updatedAt
                    })
                    .onConflictDoUpdate({
                        target: [backupsTable.kind, backupsTable.name],
                        set: { data, revision, updatedAt }
                    })
                    .returning()
                    .get();

                const backup = classifyBackupRow(row);
                if (!backup) throw new Error("backup persistence returned an invalid row");
                return { backup, created: existing === undefined };
            },
            { behavior: "immediate" }
        );
    }

    async delete(kind: BackupKind, name: string, options?: BackupDeleteOptions): Promise<boolean> {
        const identity = and(eq(backupsTable.kind, kind), eq(backupsTable.name, name));
        const result = this.#db
            .delete(backupsTable)
            .where(
                options === undefined ? identity : and(identity, eq(backupsTable.revision, options.expectedRevision))
            )
            .run();
        if (options !== undefined && result.changes === 0) {
            throw new BackupRevisionConflictError();
        }
        return result.changes > 0;
    }
}

function classifyBackupRow(row: typeof backupsTable.$inferSelect): Backup | undefined {
    if (row.kind !== "theme" && row.kind !== "settings") return undefined;
    if (typeof row.name !== "string" || row.name.length === 0) return undefined;
    if (typeof row.data !== "string") return undefined;
    if (!isBackupRevision(row.revision)) return undefined;
    if (typeof row.createdAt !== "number" || !Number.isSafeInteger(row.createdAt) || row.createdAt < 0)
        return undefined;
    if (typeof row.updatedAt !== "number" || !Number.isSafeInteger(row.updatedAt) || row.updatedAt < 0)
        return undefined;
    return {
        kind: row.kind,
        name: row.name,
        data: row.data,
        revision: row.revision,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    };
}
