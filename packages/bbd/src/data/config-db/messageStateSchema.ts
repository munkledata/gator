import type Database from "better-sqlite3";

const definitions = {
    message_state_authority: `singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        ledger_epoch TEXT NOT NULL, provider_epoch TEXT NOT NULL, cursor_key TEXT NOT NULL,
        source_identity_hash TEXT NOT NULL, head INTEGER NOT NULL, head_hash TEXT NOT NULL,
        pruned_through INTEGER NOT NULL, floor_hash TEXT NOT NULL`,
    message_state_events: `sequence INTEGER PRIMARY KEY, event_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('deleted','restored')), guid TEXT NOT NULL, chat_guid TEXT,
        delete_date INTEGER, previous_hash TEXT NOT NULL, hash TEXT NOT NULL`,
    message_state_current: `guid TEXT PRIMARY KEY, chat_guid TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('deleted','restored')), delete_date INTEGER, sequence INTEGER NOT NULL,
        state_hash TEXT NOT NULL`
} as const;

export function migrateMessageState(sqlite: Database.Database): void {
    for (const [table, definition] of Object.entries(definitions)) {
        sqlite.exec(`CREATE TABLE IF NOT EXISTS ${table} (${definition})`);
    }
    sqlite.exec("CREATE INDEX IF NOT EXISTS message_state_deleted ON message_state_current(kind, guid)");
    verifyMessageStateSchema(sqlite);
}

export function verifyMessageStateSchema(sqlite: Database.Database): void {
    const expected = {
        message_state_authority: [
            "singleton",
            "ledger_epoch",
            "provider_epoch",
            "cursor_key",
            "source_identity_hash",
            "head",
            "head_hash",
            "pruned_through",
            "floor_hash"
        ],
        message_state_events: [
            "sequence",
            "event_id",
            "kind",
            "guid",
            "chat_guid",
            "delete_date",
            "previous_hash",
            "hash"
        ],
        message_state_current: ["guid", "chat_guid", "kind", "delete_date", "sequence", "state_hash"]
    };
    for (const [table, columns] of Object.entries(expected)) {
        const actual = sqlite.prepare(`PRAGMA table_info(${table})`).all() as {
            name: string;
            type: string;
            pk: number;
            notnull: number;
        }[];
        if (
            actual.length !== columns.length ||
            actual.some((column, index) => {
                const numeric = ["singleton", "sequence", "head", "pruned_through", "delete_date"].includes(
                    column.name
                );
                const nullable = ["chat_guid", "delete_date"].includes(column.name);
                return (
                    column.name !== columns[index] ||
                    column.type !== (numeric ? "INTEGER" : "TEXT") ||
                    column.pk !== (index === 0 ? 1 : 0) ||
                    (index !== 0 && column.notnull !== (nullable ? 0 : 1))
                );
            })
        )
            throw new Error("message-state schema is invalid");
    }
    const index = sqlite.prepare("PRAGMA index_info(message_state_deleted)").all() as { name: string }[];
    if (index.length !== 2 || index[0]?.name !== "kind" || index[1]?.name !== "guid") {
        throw new Error("message-state schema is invalid");
    }
}
