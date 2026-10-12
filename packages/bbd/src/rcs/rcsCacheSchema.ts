import Database from "better-sqlite3";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readSqliteFamilyNames } from "../data/config-db/ownerOnlySqlite";
import {
    appendOwnerOnlyFile,
    assertOwnerOnlyDirectory,
    ensureOwnerOnlyDirectory,
    ownerOnlyFileStats,
    type OwnerOnlyDirectory
} from "../core/ownerOnlyFs";

/**
 * How rcs.db is created and upgraded. RcsCacheStore takes these steps, in this order, every time
 * it opens an rcs.db file (when the store is created, and when a local erase swaps in a new file):
 *
 * 1. prepareSqlitePath makes the folder private to this user and calls prepareSqliteChild, which
 *    makes the database files private, refusing symlinks and files another user owns, and creates
 *    an empty private file when there is none. A local erase calls prepareSqliteChild directly,
 *    because its folder is already prepared.
 * 2. RcsCacheStore opens the file with openOwnerOnlySqlite.
 * 3. enableWalMode switches the file to WAL mode.
 * 4. RcsCacheStore turns on secure_delete.
 * 5. RcsCacheStore runs createOrUpgradeRcsSchema inside one IMMEDIATE transaction.
 * 6. RcsCacheStore checks the files again. If any step after opening fails, it closes the file.
 *
 * rcsTables.ts describes six of the nine tables for Drizzle queries. A new column in one of those
 * six needs adding in three places: there, in the CREATE TABLE text below, and in an upgrade step
 * for files that already exist. A test in rcsCacheStore.test.ts compares the columns on disk with
 * rcsTables.ts, for a new file and for an upgraded older one.
 */

export interface PreparedSqlitePath {
    directory: OwnerOnlyDirectory;
    fileName: string;
    path: string;
}

const WAL_SETUP_MAX_ATTEMPTS = 20;
const WAL_SETUP_BUSY_TIMEOUT_MS = 100;
const WAL_SETUP_RETRY_DELAY_MS = 10;
const NORMAL_BUSY_TIMEOUT_MS = 5_000;
const WAL_SETUP_RETRY_SIGNAL = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const RETRYABLE_SQLITE_BUSY_CODES = new Set([
    "SQLITE_BUSY",
    "SQLITE_BUSY_RECOVERY",
    "SQLITE_BUSY_SNAPSHOT",
    "SQLITE_BUSY_TIMEOUT"
]);
const INVALID_RCS_SEED_MARKER_MESSAGE = "invalid RCS seed marker";
const INVALID_RCS_INDEX_DEFINITION_MESSAGE = "invalid RCS database index definition";

/** Descriptor-backed repair is safe only before the SQLite owner opens this database. */
function secureSqliteFiles(directory: OwnerOnlyDirectory, fileName: string): void {
    assertOwnerOnlyDirectory(directory);
    const names = readSqliteFamilyNames(directory.path, fileName);
    for (const name of names) ownerOnlyFileStats(directory, name);
    assertOwnerOnlyDirectory(directory);
}

export function prepareSqliteChild(directory: OwnerOnlyDirectory, fileName: string): PreparedSqlitePath {
    if (!fileName || fileName === "." || fileName === ".." || path.basename(fileName) !== fileName) {
        throw new Error("RCS database file name must be one direct path segment");
    }
    secureSqliteFiles(directory, fileName);
    if (ownerOnlyFileStats(directory, fileName) === null) {
        // SQLite must open by pathname, so create the inode privately first. SQLite derives WAL,
        // SHM, and rollback-journal permissions from this database mode.
        appendOwnerOnlyFile(directory, fileName, Buffer.alloc(0));
    }
    secureSqliteFiles(directory, fileName);
    return { directory, fileName, path: path.join(directory.path, fileName) };
}

export function prepareSqlitePath(dbPath: string): PreparedSqlitePath {
    if (!path.isAbsolute(dbPath)) throw new Error("RCS database path must be absolute");

    const directory = ensureOwnerOnlyDirectory(path.dirname(dbPath));
    return prepareSqliteChild(directory, path.basename(dbPath));
}

function isRetryableSqliteBusy(error: unknown): error is Database.SqliteError {
    return error instanceof Database.SqliteError && RETRYABLE_SQLITE_BUSY_CODES.has(error.code);
}

export function enableWalMode(sqlite: Database.Database): void {
    // Concurrent fresh processes can collide while SQLite changes the persistent journal mode.
    // Keep each native wait short, release the failed statement, and retry only SQLite's bounded
    // lock-contention classifications so disk, corruption, and permission errors remain immediate.
    sqlite.pragma(`busy_timeout = ${WAL_SETUP_BUSY_TIMEOUT_MS}`);
    for (let attempt = 1; attempt <= WAL_SETUP_MAX_ATTEMPTS; attempt += 1) {
        let mode: unknown;
        try {
            mode = sqlite.pragma("journal_mode = WAL", { simple: true });
        } catch (error) {
            if (!isRetryableSqliteBusy(error) || attempt === WAL_SETUP_MAX_ATTEMPTS) throw error;
            Atomics.wait(WAL_SETUP_RETRY_SIGNAL, 0, 0, WAL_SETUP_RETRY_DELAY_MS);
            continue;
        }

        if (mode !== "wal") throw new Error("RCS database did not enter WAL mode");
        // Only a usable connection reaches startup migrations and ordinary runtime work.
        sqlite.pragma(`busy_timeout = ${NORMAL_BUSY_TIMEOUT_MS}`);
        return;
    }
}

/**
 * Creates any missing table and index, then brings a file an older Gator wrote up to date.
 * RcsCacheStore calls this inside one IMMEDIATE transaction, so two processes starting together
 * take turns, and if any step throws, none of its changes are kept. The steps, in order:
 *
 * 1. CREATE TABLE IF NOT EXISTS for every table.
 * 2. ensureExactRcsIndexes creates each missing index and rebuilds one whose definition is wrong.
 * 3. Older files get the cached_at_ms columns (existing rows are stamped with the time
 *    retentionNow returns) and the two outbound-correlation columns.
 * 4. seedForwardState checks 'generation' every time and replaces it when it is missing or
 *    unusable, and seeds the journal, its 'seq' counter and the watermarks once, behind the
 *    'seeded' marker.
 * 5. resetLegacyUnfinishedWalks runs once, behind the 'legacy_walks_reset' marker.
 *
 * retentionNow is RcsCacheStore's retention clock. It is read once, after step 2, on every call.
 */
export function createOrUpgradeRcsSchema(sqlite: Database.Database, retentionNow: () => number): void {
    sqlite.exec(
        `CREATE TABLE IF NOT EXISTS rcs_conversations (
                 id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, participants_json TEXT NOT NULL,
                 is_group INTEGER NOT NULL, snippet TEXT, last_ts_ms INTEGER NOT NULL, unread INTEGER NOT NULL,
                 cached_at_ms INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS rcs_messages (
                 id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, sender TEXT NOT NULL, sender_is_me INTEGER NOT NULL,
                 text TEXT, ts_ms INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
                 status_raw TEXT, is_mms INTEGER NOT NULL, outbound_correlation TEXT,
                 outbound_correlation_phone_id TEXT,
                 cached_at_ms INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS rcs_attachments (
                 message_id TEXT NOT NULL, media_id TEXT NOT NULL, mime_type TEXT, file_name TEXT,
                 size_bytes INTEGER, decryption_key TEXT, PRIMARY KEY (message_id, media_id)
             );
             CREATE TABLE IF NOT EXISTS rcs_reactions (
                 message_id TEXT NOT NULL, sender TEXT NOT NULL, emoji TEXT NOT NULL,
                 PRIMARY KEY (message_id, sender, emoji)
             );
             CREATE TABLE IF NOT EXISTS rcs_cursor (
                 conv_id TEXT PRIMARY KEY, cursor TEXT, backfilled_complete INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS rcs_sync_state (
                 conv_id         TEXT PRIMARY KEY,
                 phone_id        TEXT    NOT NULL DEFAULT '',
                 hw_msg_id       INTEGER NOT NULL DEFAULT 0,
                 hw_ts_ms        INTEGER NOT NULL DEFAULT 0,
                 conv_latest_id  TEXT    NOT NULL DEFAULT '',
                 conv_ts_ms      INTEGER NOT NULL DEFAULT 0,
                 swept_at        INTEGER NOT NULL DEFAULT 0,
                 deep_swept_at   INTEGER NOT NULL DEFAULT 0,
                 attempts        INTEGER NOT NULL DEFAULT 0,
                 next_attempt_at INTEGER NOT NULL DEFAULT 0,
                 outcome         TEXT    NOT NULL DEFAULT '',
                 last_error      TEXT,
                 gap_cursor      TEXT
             );
             -- The app-facing journal — "what has this server learned, and in what order?" A monotonic
             -- per-message sequence so a client can ask "everything since N" instead of relying on
             -- having been connected at the right instant. seq is UNIQUE, so a message appears exactly
             -- once; re-journalling a changed message MOVES it to the head rather than duplicating it.
             CREATE TABLE IF NOT EXISTS rcs_ingest_log (
                 msg_id TEXT PRIMARY KEY,
                 seq    INTEGER NOT NULL
             );
             -- Tiny key/value table: the journal counter ('seq'), the 'generation' uuid, the one-shot
             -- 'seeded' and 'legacy_walks_reset' markers, and the paired-phone markers ('phone_epoch',
             -- 'provider_epoch', 'phone_epoch_cleanup_required').
             -- 'generation' exists so a deleted or restored rcs.db cannot silently suppress everything:
             -- a new file mints a new uuid, and a client whose stored generation no longer matches
             -- knows to reset its cursor rather than trusting a sequence number from a different
             -- history. Retention mints a new one when it removes messages or unreadable journal rows,
             -- and so does every local erase.
             CREATE TABLE IF NOT EXISTS rcs_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
             -- Ids (no content) of messages retention removed, so a later sweep does not store them
             -- again. ensureExactRcsIndexes checks only its own index list, and an older Gator
             -- ignores an extra table.
             CREATE TABLE IF NOT EXISTS rcs_expired_messages (msg_id TEXT PRIMARY KEY);`
    );
    ensureExactRcsIndexes(sqlite);
    const migratedAt = retentionNow();
    ensureRetentionColumn(sqlite, "rcs_conversations", migratedAt);
    ensureRetentionColumn(sqlite, "rcs_messages", migratedAt);
    ensureOutboundCorrelationColumns(sqlite);
    seedForwardState(sqlite);
    resetLegacyUnfinishedWalks(sqlite);
}

interface RcsIndexDefinition {
    name: string;
    table: string;
    unique: boolean;
    columns: readonly string[];
    createSql: string;
    dropSql: string;
}

const RCS_INDEX_DEFINITIONS: readonly RcsIndexDefinition[] = [
    {
        name: "idx_rcs_messages_conv",
        table: "rcs_messages",
        unique: false,
        columns: ["conv_id", "ts_ms"],
        createSql: "CREATE INDEX idx_rcs_messages_conv ON rcs_messages (conv_id, ts_ms)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_messages_conv"
    },
    {
        name: "idx_rcs_attachments_media_id",
        table: "rcs_attachments",
        unique: false,
        columns: ["media_id"],
        createSql: "CREATE INDEX idx_rcs_attachments_media_id ON rcs_attachments (media_id)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_attachments_media_id"
    },
    {
        name: "idx_rcs_sync_due",
        table: "rcs_sync_state",
        unique: false,
        columns: ["next_attempt_at"],
        createSql: "CREATE INDEX idx_rcs_sync_due ON rcs_sync_state (next_attempt_at)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_sync_due"
    },
    {
        name: "idx_rcs_ingest_seq",
        table: "rcs_ingest_log",
        unique: true,
        columns: ["seq"],
        createSql: "CREATE UNIQUE INDEX idx_rcs_ingest_seq ON rcs_ingest_log (seq)",
        dropSql: "DROP INDEX IF EXISTS idx_rcs_ingest_seq"
    }
];

interface SqliteSchemaObjectRow {
    type: unknown;
    name: unknown;
    tableName: unknown;
}

interface SqliteIndexListRow {
    name: unknown;
    unique: unknown;
    origin: unknown;
    partial: unknown;
}

interface SqliteIndexColumnRow {
    seqno: unknown;
    cid: unknown;
    name: unknown;
    desc: unknown;
    coll: unknown;
    key: unknown;
}

function rcsIndexSchemaRows(sqlite: Database.Database, definition: RcsIndexDefinition): SqliteSchemaObjectRow[] {
    return sqlite
        .prepare(
            `SELECT type, name, tbl_name AS tableName
             FROM main.sqlite_schema
             WHERE name = ? COLLATE NOCASE`
        )
        .all(definition.name) as SqliteSchemaObjectRow[];
}

function hasExactRcsIndex(sqlite: Database.Database, definition: RcsIndexDefinition): boolean {
    const schemaRows = rcsIndexSchemaRows(sqlite, definition);
    if (schemaRows.length !== 1) return false;
    const schema = schemaRows[0]!;
    if (schema.type !== "index" || schema.name !== definition.name || schema.tableName !== definition.table) {
        return false;
    }

    const listed = sqlite.pragma(`main.index_list(${definition.table})`) as SqliteIndexListRow[];
    const matching = listed.filter(row => typeof row.name === "string" && row.name.toLowerCase() === definition.name);
    if (matching.length !== 1) return false;
    const index = matching[0]!;
    if (
        index.name !== definition.name ||
        index.unique !== (definition.unique ? 1 : 0) ||
        index.origin !== "c" ||
        index.partial !== 0
    ) {
        return false;
    }

    const columns = sqlite.pragma(`main.index_xinfo(${definition.name})`) as SqliteIndexColumnRow[];
    if (columns.length !== definition.columns.length + 1) return false;
    for (let position = 0; position < definition.columns.length; position += 1) {
        const column = columns[position]!;
        if (
            column.seqno !== position ||
            typeof column.cid !== "number" ||
            !Number.isInteger(column.cid) ||
            column.cid < 0 ||
            column.name !== definition.columns[position] ||
            column.desc !== 0 ||
            column.coll !== "BINARY" ||
            column.key !== 1
        ) {
            return false;
        }
    }

    // These are ordinary rowid tables, so the only non-key xinfo row must be the implicit rowid.
    const auxiliary = columns[definition.columns.length]!;
    return (
        auxiliary.seqno === definition.columns.length &&
        auxiliary.cid === -1 &&
        auxiliary.name === null &&
        auxiliary.desc === 0 &&
        auxiliary.coll === "BINARY" &&
        auxiliary.key === 0
    );
}

function ensureExactRcsIndexes(sqlite: Database.Database): void {
    try {
        for (const definition of RCS_INDEX_DEFINITIONS) {
            const schemaRows = rcsIndexSchemaRows(sqlite, definition);
            if (schemaRows.length > 1 || schemaRows.some(row => row.type !== "index")) {
                throw new Error(INVALID_RCS_INDEX_DEFINITION_MESSAGE);
            }
            if (schemaRows.length === 0) {
                sqlite.exec(definition.createSql);
            } else if (!hasExactRcsIndex(sqlite, definition)) {
                sqlite.exec(definition.dropSql);
                sqlite.exec(definition.createSql);
            }
            if (!hasExactRcsIndex(sqlite, definition)) {
                throw new Error(INVALID_RCS_INDEX_DEFINITION_MESSAGE);
            }
        }
    } catch {
        // Schema SQL and hostile on-disk details are private; startup exposes one fixed failure.
        throw new Error(INVALID_RCS_INDEX_DEFINITION_MESSAGE);
    }
}

function ensureRetentionColumn(
    sqlite: Database.Database,
    table: "rcs_conversations" | "rcs_messages",
    migratedAt: number
): void {
    const columns = sqlite.pragma(`table_info(${table})`) as { name: string }[];
    if (columns.some(column => column.name === "cached_at_ms")) return;
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN cached_at_ms INTEGER NOT NULL DEFAULT 0`);
    // A legacy row has no trustworthy server-receipt time. Give it one full retention window from
    // this one-time column migration instead of treating DEFAULT 0 as 1970 and deleting the entire
    // cache at boot. Existing columns never refresh malformed/expired timestamps during startup.
    sqlite.prepare(`UPDATE ${table} SET cached_at_ms = ? WHERE cached_at_ms <= 0`).run(migratedAt);
}

function ensureOutboundCorrelationColumns(sqlite: Database.Database): void {
    const columns = sqlite.pragma("table_info(rcs_messages)") as { name: string }[];
    const names = new Set(columns.map(column => column.name));
    if (!names.has("outbound_correlation")) {
        sqlite.exec("ALTER TABLE rcs_messages ADD COLUMN outbound_correlation TEXT");
    }
    if (!names.has("outbound_correlation_phone_id")) {
        sqlite.exec("ALTER TABLE rcs_messages ADD COLUMN outbound_correlation_phone_id TEXT");
    }
}

/** A stored 'generation' value when it is non-empty text, otherwise "". */
export function projectRcsGeneration(value: unknown): string {
    return typeof value === "string" && value.length > 0 ? value : "";
}

/**
 * One-shot seeding of the forward-currency tables from the history already on disk.
 * RcsCacheStore holds its immediate startup transaction across DDL, retention-column
 * repair, generation recovery, this marker decision, and every seed write. Generation identity
 * is admitted on every boot; journal and watermark seeding are no-ops after the marker exists.
 *
 * GUARDED BY A `seeded` MARKER RATHER THAN RELYING ON `INSERT OR IGNORE` ALONE. The plan
 * called the raw statements self-idempotent, and for the rows they touch they are — but
 * re-running them is not merely wasteful, it is subtly WRONG. `rcs_ingest_log.seq` carries a
 * UNIQUE index, and the seed assigns `ROW_NUMBER()` over all of `rcs_messages`. On a second
 * run any message that reached `rcs_messages` WITHOUT a journal entry (the backward backfill
 * writes messages and deliberately does not journal them) would be handed a row number that
 * some existing row already owns, and `INSERT OR IGNORE` would swallow the collision — so the
 * message would be silently skipped rather than journalled. A marker makes "seed exactly once"
 * explicit instead of emergent.
 *
 * Journal and watermark seeding is additive. Generation recovery replaces only an unusable file
 * identity; message, journal, watermark, and cursor state is not touched, reset, or redefined.
 */
function seedForwardState(sqlite: Database.Database): void {
    const generationRow = sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'generation'").get() as
        { v: unknown } | undefined;
    if (!projectRcsGeneration(generationRow?.v)) {
        // A missing or malformed file identity cannot safely anchor a resumable client cursor.
        sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('generation', ?)").run(randomUUID());
    }

    const already = sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'seeded'").get() as { v: unknown } | undefined;
    if (already) {
        if (typeof already.v !== "string" || already.v.length === 0) {
            throw new Error(INVALID_RCS_SEED_MARKER_MESSAGE);
        }
        return;
    }

    // Seed the journal from admitted identity/timestamp rows, in (ts, id) order, so a client's
    // first pull starts at the head rather than replaying the entire cache as "new". The fixed
    // literal is Number.MAX_SAFE_INTEGER; raw sqlite.exec cannot bind the Drizzle fragments.
    sqlite.exec(
        `INSERT OR IGNORE INTO rcs_ingest_log (msg_id, seq)
                   SELECT id, ROW_NUMBER() OVER (ORDER BY ts_ms, CAST(id AS INTEGER))
                   FROM rcs_messages
                   WHERE typeof(id) = 'text'
                     AND id <> ''
                     AND typeof(conv_id) = 'text'
                     AND conv_id <> ''
                     AND typeof(ts_ms) = 'integer'
                     AND ts_ms >= 0
                     AND ts_ms <= 9007199254740991;`
    );
    sqlite.exec(
        `INSERT OR IGNORE INTO rcs_meta (k, v)
                   VALUES ('seq', (SELECT COALESCE(MAX(seq), 0) FROM rcs_ingest_log));`
    );

    // Seed watermarks only from that same admitted history and clean positive safe decimal ids,
    // matching numericMessageId plus advanceWatermark's zero rejection. Comparing byte and text
    // lengths rejects embedded NUL before SQLite's C-string GLOB semantics can truncate it.
    sqlite.exec(
        `INSERT OR IGNORE INTO rcs_sync_state (conv_id, hw_msg_id, hw_ts_ms)
                   SELECT conv_id, MAX(CAST(id AS INTEGER)), MAX(ts_ms)
                   FROM rcs_messages
                   WHERE typeof(id) = 'text'
                     AND id <> ''
                     AND typeof(conv_id) = 'text'
                     AND conv_id <> ''
                     AND length(CAST(id AS BLOB)) = length(id)
                     AND id NOT GLOB '*[^0-9]*'
                     AND CAST(id AS INTEGER) > 0
                     AND CAST(id AS INTEGER) <= 9007199254740991
                     AND typeof(ts_ms) = 'integer'
                     AND ts_ms >= 0
                     AND ts_ms <= 9007199254740991
                   GROUP BY conv_id;`
    );

    sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('seeded', ?)").run(String(Date.now()));
}

/**
 * One-time repair for walks that an older Gator left unfinished.
 *
 * Older builds raised `hw_msg_id` on every live message, even while a walk was paused with a
 * saved `gap_cursor`. This build stops a resumed walk once it reads back to that watermark (see
 * needsSweep), so a raised one could end the walk early and skip the messages below it for
 * good. On the first start of this build, each row with a saved cursor goes back to watermark 0:
 * its walk resumes from the cursor as a never-swept walk and reads to the end, as the older build
 * would have. The marker is set even for an empty file, so rows this build writes are never reset.
 */
function resetLegacyUnfinishedWalks(sqlite: Database.Database): void {
    if (sqlite.prepare("SELECT 1 FROM rcs_meta WHERE k = 'legacy_walks_reset'").get()) return;
    // The same test getSyncState uses: only a non-empty text cursor is a saved place to resume.
    sqlite
        .prepare(
            `UPDATE rcs_sync_state SET hw_msg_id = 0, hw_ts_ms = 0
                 WHERE typeof(gap_cursor) = 'text' AND gap_cursor <> ''`
        )
        .run();
    sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('legacy_walks_reset', '1')").run();
}
