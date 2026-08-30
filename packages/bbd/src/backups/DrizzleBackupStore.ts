import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { and, asc, eq, sql } from "drizzle-orm";
import { backupsTable } from "../data/config-db/tables";
import type { Backup, BackupKind, BackupStore, UpsertResult } from "./Backup";
import type { ApplicationDatabaseConnection } from "../data/config-db/ApplicationDatabase";

const ADMITTED_BACKUP_ROW_STORAGE_SQL = sql<boolean>`
    typeof(${backupsTable.kind}) = 'text'
    AND ${backupsTable.kind} IN ('theme', 'settings')
    AND typeof(${backupsTable.name}) = 'text'
    AND ${backupsTable.name} <> ''
    AND typeof(${backupsTable.data}) = 'text'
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
        return this.#db
            .select()
            .from(backupsTable)
            .where(and(eq(backupsTable.kind, kind), ADMITTED_BACKUP_ROW_STORAGE_SQL))
            .orderBy(asc(backupsTable.name))
            .all()
            .flatMap(row => {
                const backup = classifyBackupRow(row);
                return backup ? [backup] : [];
            });
    }

    async get(kind: BackupKind, name: string): Promise<Backup | null> {
        const row = this.#db
            .select()
            .from(backupsTable)
            .where(and(
                eq(backupsTable.kind, kind),
                eq(backupsTable.name, name),
                ADMITTED_BACKUP_ROW_STORAGE_SQL
            ))
            .get();
        return row ? classifyBackupRow(row) ?? null : null;
    }

    async upsert(kind: BackupKind, name: string, data: string): Promise<UpsertResult> {
        return this.#db.transaction(
            tx => {
                // IMMEDIATE takes SQLite's write reservation before this existence check. Keeping
                // the callback synchronous makes the classification and write one atomic action,
                // so simultaneous first saves cannot both report `created`.
                const existing = tx
                    .select({ createdAt: backupsTable.createdAt })
                    .from(backupsTable)
                    .where(and(eq(backupsTable.kind, kind), eq(backupsTable.name, name)))
                    .get();
                const now = Date.now();
                const row = tx
                    .insert(backupsTable)
                    .values({ kind, name, data, createdAt: existing?.createdAt ?? now, updatedAt: now })
                    .onConflictDoUpdate({
                        target: [backupsTable.kind, backupsTable.name],
                        set: { data, updatedAt: now }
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

    async delete(kind: BackupKind, name: string): Promise<boolean> {
        return (
            this.#db
                .delete(backupsTable)
                .where(and(eq(backupsTable.kind, kind), eq(backupsTable.name, name)))
                .run().changes > 0
        );
    }
}

function classifyBackupRow(row: typeof backupsTable.$inferSelect): Backup | undefined {
    if (row.kind !== "theme" && row.kind !== "settings") return undefined;
    if (typeof row.name !== "string" || row.name.length === 0) return undefined;
    if (typeof row.data !== "string") return undefined;
    if (
        typeof row.createdAt !== "number" ||
        !Number.isInteger(row.createdAt) ||
        row.createdAt < 0
    ) return undefined;
    if (
        typeof row.updatedAt !== "number" ||
        !Number.isInteger(row.updatedAt) ||
        row.updatedAt < 0
    ) return undefined;
    return {
        kind: row.kind,
        name: row.name,
        data: row.data,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    };
}
