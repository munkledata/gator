import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { and, eq } from "drizzle-orm";
import { backupsTable } from "../data/config-db/tables";
import type { Backup, BackupKind, BackupStore, UpsertResult } from "./Backup";

/** Production backup store (better-sqlite3 via Drizzle). Keyed by (kind, name). */
export class DrizzleBackupStore implements BackupStore {
    readonly #db: BetterSQLite3Database;

    constructor(dbPath: string) {
        const sqlite = new Database(dbPath);
        sqlite.exec(
            `CREATE TABLE IF NOT EXISTS backups (
                 kind TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL,
                 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                 PRIMARY KEY (kind, name)
             );`
        );
        this.#db = drizzle(sqlite);
    }

    async list(kind: BackupKind): Promise<Backup[]> {
        return this.#db.select().from(backupsTable).where(eq(backupsTable.kind, kind)).all().map(rowToBackup);
    }

    async get(kind: BackupKind, name: string): Promise<Backup | null> {
        const row = this.#db
            .select()
            .from(backupsTable)
            .where(and(eq(backupsTable.kind, kind), eq(backupsTable.name, name)))
            .get();
        return row ? rowToBackup(row) : null;
    }

    async upsert(kind: BackupKind, name: string, data: string): Promise<UpsertResult> {
        const existing = await this.get(kind, name);
        const now = Date.now();
        const backup: Backup = {
            kind,
            name,
            data,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now
        };
        // INSERT OR REPLACE via drizzle's onConflict → one round-trip, keeps the composite key.
        this.#db
            .insert(backupsTable)
            .values({ kind, name, data, createdAt: backup.createdAt, updatedAt: backup.updatedAt })
            .onConflictDoUpdate({
                target: [backupsTable.kind, backupsTable.name],
                set: { data, updatedAt: backup.updatedAt }
            })
            .run();
        return { backup, created: !existing };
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

function rowToBackup(row: typeof backupsTable.$inferSelect): Backup {
    return {
        kind: row.kind as BackupKind,
        name: row.name,
        data: row.data,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    };
}
