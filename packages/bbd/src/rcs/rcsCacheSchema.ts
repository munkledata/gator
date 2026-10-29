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
 * rcsTables.ts describes six of the eleven tables for Drizzle queries. A new column in one of those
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
 * 1. CREATE TABLE IF NOT EXISTS for every table (and the short tmp id table's own index).
 * 2. ensureExactRcsIndexes creates each missing index and rebuilds one whose definition is wrong.
 * 3. Older files get the cached_at_ms columns (existing rows are stamped with the time
 *    retentionNow returns), the two outbound-correlation columns and the four send-link columns
 *    of rcs_outbound_tmp_ids.
 * 4. seedForwardState keeps the two rows older builds read ('generation', replaced when missing or
 *    unusable, and 'seq', added when missing) and seeds the watermarks once, behind the 'seeded'
 *    marker.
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
             -- rcs_ingest_log: a numbered list of the messages this server learned, built for a "send me
             -- everything since number N" client API that never shipped. Nothing adds rows or reads them any more.
             -- The table and its unique seq index stay because Gator 2.0.27 and older still add a row for
             -- every new or changed message, so a rollback must find them. Retention and the local erase still
             -- delete the rows such a build left.
             CREATE TABLE IF NOT EXISTS rcs_ingest_log (
                 msg_id TEXT PRIMARY KEY,
                 seq    INTEGER NOT NULL
             );
             -- Tiny key/value table: the journal counter ('seq'), the 'generation' uuid, the one-shot 'seeded'
             -- and 'legacy_walks_reset' markers, and the paired-phone markers ('phone_epoch',
             -- 'provider_epoch', 'phone_epoch_cleanup_required').
             -- 'seq' and 'generation' stay only for rollback; this build depends on neither. Gator 2.0.27 and
             -- older read 'seq' (a whole number stored as text) for every new or changed message, and fail
             -- that write, which also fails a background sweep, when it is missing or malformed. They mint a
             -- 'generation' uuid when it is missing (it was meant to tell a journal client that the file was
             -- replaced). seedForwardState keeps both rows in every file.
             CREATE TABLE IF NOT EXISTS rcs_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
             -- Ids (no content) of messages retention removed, so a later sweep does not store them
             -- again. ensureExactRcsIndexes checks only its own index list, and an older Gator
             -- ignores an extra table.
             CREATE TABLE IF NOT EXISTS rcs_expired_messages (msg_id TEXT PRIMARY KEY);
             -- Short Google-shaped tmp ids this server sent for its own messages, each with the
             -- pairing and conversation it was sent in and the attempt envelope it stands for, so an
             -- echoed short id restores the exact attempt. A lookup outside its pairing and
             -- conversation finds nothing, which also covers rows an older build left after an
             -- unpair: an older Gator ignores this table and its index and never deletes or prunes
             -- these rows in place, though its successful unpair or re-pair file swap drops the whole
             -- table, which this build then recreates empty. Gator 2.0.31 and later create this index
             -- at startup and write the first five columns, so keep them for rollback.
             -- Google does not echo the short tmp id, so each row also records what its send carried,
             -- for linking Google's copy of the message to the send (RcsCacheStore.mintOutboundTmpId):
             -- content_key, a SHA-256 fingerprint of the tidied text (never the text itself);
             -- media_kind, '' for a text or the file's broad kind; link_state ('pending' until a file
             -- is handed to gator-rcs, 'open' from the hand-off, 'linked' once a copy took it, 'closed'
             -- when the send failed); and handed_at_ms, the server time of the hand-off. Older builds
             -- insert by column name and never write these four, so their rows have no state and never
             -- link by content. addSendLinkColumns adds them to a file that lacks them.
             CREATE TABLE IF NOT EXISTS rcs_outbound_tmp_ids (
                 tmp_id         TEXT PRIMARY KEY,
                 provider_epoch TEXT    NOT NULL,
                 conv_id        TEXT    NOT NULL,
                 correlation    TEXT    NOT NULL,
                 created_at_ms  INTEGER NOT NULL,
                 content_key    TEXT,
                 media_kind     TEXT,
                 link_state     TEXT,
                 handed_at_ms   INTEGER
             );
             CREATE INDEX IF NOT EXISTS idx_rcs_outbound_tmp_ids_created ON rcs_outbound_tmp_ids (created_at_ms);
             -- Which part of a message (Google's ActionMessageID) each stored media id belonged to,
             -- and in what order this build first saw them, so a part whose media Google replaces
             -- is listed once, under the media id it was first seen with. Reads use only rows of
             -- the pairing the cache is bound to and media rows that still exist, which also covers
             -- rows an older build left behind: an older Gator ignores this table and never deletes
             -- or prunes these rows in place, though its successful unpair or re-pair file swap drops
             -- the whole table, which this build then recreates empty. Gator 2.0.33 and later write
             -- these five columns, so keep them for rollback.
             CREATE TABLE IF NOT EXISTS rcs_attachment_parts (
                 message_id     TEXT    NOT NULL,
                 media_id       TEXT    NOT NULL,
                 part_id        TEXT    NOT NULL,
                 provider_epoch TEXT    NOT NULL,
                 first_seen     INTEGER NOT NULL,
                 PRIMARY KEY (message_id, media_id)
             );
             -- Which raw participant id is the paired phone's own in each conversation. gator-rcs
             -- names every reactor by participant id, never "me", so bbd learns ours from a reaction
             -- it sent (RcsCacheStore.learnSelfReactor). Reads name the pairing of the frame being
             -- relayed, and retention drops other pairings' rows. An older Gator ignores this
             -- table; its unpair or re-pair file swap drops it, and this build recreates it empty.
             CREATE TABLE IF NOT EXISTS rcs_self_reactors (
                 provider_epoch TEXT    NOT NULL,
                 conv_id        TEXT    NOT NULL,
                 participant_id TEXT    NOT NULL,
                 learned_at_ms  INTEGER NOT NULL,
                 PRIMARY KEY (provider_epoch, conv_id)
             );`
    );
    ensureExactRcsIndexes(sqlite);
    const migratedAt = retentionNow();
    ensureRetentionColumn(sqlite, "rcs_conversations", migratedAt);
    ensureRetentionColumn(sqlite, "rcs_messages", migratedAt);
    ensureOutboundCorrelationColumns(sqlite);
    addSendLinkColumns(sqlite);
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
    // Kept with rcs_ingest_log for rollback: older builds check this index when they open rcs.db.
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

/** The four columns rcs_outbound_tmp_ids keeps for linking a send to its copy (see its CREATE TABLE). */
function addSendLinkColumns(sqlite: Database.Database): void {
    const columns = sqlite.pragma("table_info(rcs_outbound_tmp_ids)") as { name: string }[];
    const names = new Set(columns.map(column => column.name));
    for (const [name, type] of [
        ["content_key", "TEXT"],
        ["media_kind", "TEXT"],
        ["link_state", "TEXT"],
        ["handed_at_ms", "INTEGER"]
    ] as const) {
        if (!names.has(name)) sqlite.exec(`ALTER TABLE rcs_outbound_tmp_ids ADD COLUMN ${name} ${type}`);
    }
}

/** A stored 'generation' value when it is non-empty text, otherwise "". */
function projectRcsGeneration(value: unknown): string {
    return typeof value === "string" && value.length > 0 ? value : "";
}

/**
 * Rows older builds need, and the one-time watermark seed, inside RcsCacheStore's immediate
 * startup transaction. Every time: a missing or unusable 'generation' is replaced and a missing
 * 'seq' is added as '0'. This build depends on neither; Gator 2.0.27 and older do (see the rcs_meta
 * comment). Once per file, behind the 'seeded' marker: a watermark for each conversation from the
 * messages already stored. The marker must stay, and older builds check it too: running the seed
 * again would give every conversation that has stored messages but no rcs_sync_state row a
 * watermark at its highest stored id, which claims a sweep read everything below it.
 */
function seedForwardState(sqlite: Database.Database): void {
    const generationRow = sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'generation'").get() as
        { v: unknown } | undefined;
    if (!projectRcsGeneration(generationRow?.v)) {
        sqlite.prepare("INSERT OR REPLACE INTO rcs_meta (k, v) VALUES ('generation', ?)").run(randomUUID());
    }
    sqlite.prepare("INSERT OR IGNORE INTO rcs_meta (k, v) VALUES ('seq', '0')").run();

    const already = sqlite.prepare("SELECT v FROM rcs_meta WHERE k = 'seeded'").get() as { v: unknown } | undefined;
    if (already) {
        if (typeof already.v !== "string" || already.v.length === 0) {
            throw new Error(INVALID_RCS_SEED_MARKER_MESSAGE);
        }
        return;
    }

    // Seed watermarks only from rows with a valid identity and timestamp and a clean positive safe
    // decimal id, matching numericMessageId plus advanceWatermark's zero rejection. Comparing byte and
    // text lengths rejects embedded NUL before SQLite's C-string GLOB semantics can truncate it.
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
