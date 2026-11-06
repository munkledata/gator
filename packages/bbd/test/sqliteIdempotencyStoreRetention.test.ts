import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
    FAILURE_ROW_RETENTION_MS,
    LEGACY_ROW_RETENTION_MS,
    SqliteIdempotencyStore
} from "../src/messaging/SqliteIdempotencyStore";

const DAY_MS = 24 * 60 * 60 * 1000;
const START = 1_700_000_000_000;

function tempDb(): { dir: string; dbPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-ledger-retention-"));
    return { dir, dbPath: path.join(dir, "send-idempotency.db") };
}

function recordingLogger(): { lines: string[]; logger: { warn(msg: string, ...args: unknown[]): void } } {
    const lines: string[] = [];
    return { lines, logger: { warn: (msg, ...args) => lines.push([msg, ...args.map(String)].join(" ")) } };
}

interface TableColumnForTest {
    name: string;
    notnull: number;
    dflt_value: string | null;
}

function columnsOf(dbPath: string): TableColumnForTest[] {
    const inspected = new Database(dbPath, { readonly: true });
    try {
        return inspected.pragma("table_info(send_idempotency)") as TableColumnForTest[];
    } finally {
        inspected.close();
    }
}

function rowsOf(dbPath: string): Array<{ key: string; state: string; updated_at: number }> {
    const inspected = new Database(dbPath, { readonly: true });
    try {
        return inspected.prepare("SELECT key, state, updated_at FROM send_idempotency ORDER BY key").all() as Array<{
            key: string;
            state: string;
            updated_at: number;
        }>;
    } finally {
        inspected.close();
    }
}

/** The pre-fingerprint table shape; rows migrated from it carry the legacy fingerprint. */
function seedLegacyTable(dbPath: string, rows: Array<[key: string, state: string, expiresAt: number]>): void {
    const legacy = new Database(dbPath);
    try {
        legacy.exec(
            `CREATE TABLE send_idempotency (
                 key TEXT PRIMARY KEY,
                 token TEXT NOT NULL,
                 state TEXT NOT NULL,
                 value_json TEXT,
                 expires_at INTEGER NOT NULL
             )`
        );
        const insert = legacy.prepare("INSERT INTO send_idempotency VALUES (?, ?, ?, ?, ?)");
        for (const [key, state, expiresAt] of rows) {
            insert.run(
                key,
                `token-${key}`,
                state,
                state === "success" ? JSON.stringify({ guid: key }) : null,
                expiresAt
            );
        }
    } finally {
        legacy.close();
    }
}

/** The schema this store wrote before `updated_at` existed (user_version 1). */
function seedPreviousReleaseTable(dbPath: string): void {
    const previous = new Database(dbPath);
    try {
        previous.exec(
            `CREATE TABLE send_idempotency (
                 key TEXT PRIMARY KEY,
                 fingerprint TEXT NOT NULL,
                 token TEXT NOT NULL,
                 state TEXT NOT NULL CHECK (state IN ('reserved', 'provisional', 'success', 'failure')),
                 value_json TEXT,
                 expires_at INTEGER,
                 CHECK (
                     (state = 'success' AND expires_at IS NOT NULL) OR
                     (state != 'success' AND expires_at IS NULL)
                 ),
                 CHECK (
                     (state IN ('provisional', 'success') AND value_json IS NOT NULL) OR
                     (state IN ('reserved', 'failure') AND value_json IS NULL)
                 )
             );
             CREATE INDEX send_idempotency_expiry ON send_idempotency(expires_at);
             PRAGMA user_version = 1;`
        );
        const insert = previous.prepare(
            "INSERT INTO send_idempotency (key, fingerprint, token, state, value_json, expires_at) VALUES (?, ?, ?, ?, ?, ?)"
        );
        insert.run("kept-reserved", "fingerprint-r", "token-r", "reserved", null, null);
        insert.run("kept-failure", "fingerprint-f", "token-f", "failure", null, null);
        insert.run(
            "kept-success",
            "fingerprint-s",
            "token-s",
            "success",
            JSON.stringify({ guid: "s" }),
            START + DAY_MS
        );
    } finally {
        previous.close();
    }
}

test("a failed send is kept for 29 days, aged out at 30, and announced once with counts only", () => {
    const { dir, dbPath } = tempDb();
    let clock = START;
    const { lines, logger } = recordingLogger();
    const store = new SqliteIdempotencyStore<string>(dbPath, undefined, { now: () => clock, logger });
    try {
        assert.deepEqual(store.reserve("send-1", "fingerprint-1", "token-1", clock, 100), { kind: "reserved" });
        store.settleFailure("send-1", "fingerprint-1", "token-1", "reserved");

        clock = START + FAILURE_ROW_RETENTION_MS - DAY_MS;
        assert.deepEqual(
            store.load(clock, 100).map(entry => entry.key),
            ["send-1"],
            "a 29-day-old failure still protects its key"
        );
        assert.deepEqual(lines, [], "a purge that removes nothing is silent");

        clock = START + FAILURE_ROW_RETENTION_MS;
        assert.deepEqual(store.reserve("send-2", "fingerprint-2", "token-2", clock, 100), { kind: "reserved" });
        assert.deepEqual(
            store.load(clock, 100).map(entry => entry.key),
            ["send-2"],
            "a 30-day-old failure is gone"
        );
        assert.equal(lines.length, 1, "one warning per purge that removed something");
        assert.match(
            lines[0]!,
            /^send history: send-idempotency\.db aged out 1 failed-send rows older than 30 days and 0 legacy rows older than 90 days$/
        );
        for (const secret of ["send-1", "fingerprint-1", "token-1"]) {
            assert.doesNotMatch(lines[0]!, new RegExp(secret), "the warning carries counts only");
        }

        store.load(clock, 100);
        assert.equal(lines.length, 1, "nothing left to age out, nothing more logged");
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a lookup drops an aged failed send for its own key only", () => {
    const { dir, dbPath } = tempDb();
    let clock = START;
    const { lines, logger } = recordingLogger();
    const store = new SqliteIdempotencyStore<string>(dbPath, undefined, { now: () => clock, logger });
    try {
        for (const key of ["send-a", "send-b"]) {
            store.reserve(key, `fingerprint-${key}`, `token-${key}`, clock, 100);
            store.settleFailure(key, `fingerprint-${key}`, `token-${key}`, "reserved");
        }
        clock = START + FAILURE_ROW_RETENTION_MS;
        assert.equal(store.lookup("send-a", clock), undefined, "the aged row no longer answers its key");
        assert.deepEqual(store.shape(), { reserved: 0, provisional: 0, success: 0, failure: 1, legacyUnknown: 0 });
        assert.equal(lines.length, 1);
        assert.match(lines[0]!, /aged out 1 failed-send rows/);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("legacy rows are kept for 89 days and aged out at 90, whatever their state", () => {
    const { dir, dbPath } = tempDb();
    seedLegacyTable(dbPath, [
        ["old-failure", "failure", START],
        ["old-success", "success", START + 400 * DAY_MS]
    ]);
    let clock = START;
    const { lines, logger } = recordingLogger();
    const store = new SqliteIdempotencyStore<{ guid: string }>(dbPath, undefined, { now: () => clock, logger });
    try {
        const keys = (): string[] => store.load(clock, 100).map(entry => entry.key);
        assert.deepEqual(keys(), ["old-failure", "old-success"], "migration stamps the rows with the upgrade time");

        clock = START + FAILURE_ROW_RETENTION_MS;
        assert.deepEqual(
            keys(),
            ["old-failure", "old-success"],
            "the 30-day failure rule does not apply to legacy rows"
        );

        clock = START + LEGACY_ROW_RETENTION_MS - DAY_MS;
        assert.deepEqual(keys(), ["old-failure", "old-success"], "89-day-old legacy rows are kept");
        assert.deepEqual(lines, []);

        clock = START + LEGACY_ROW_RETENTION_MS;
        assert.deepEqual(keys(), [], "90-day-old legacy rows are gone");
        assert.equal(lines.length, 1);
        assert.match(lines[0]!, /aged out 0 failed-send rows older than 30 days and 2 legacy rows older than 90 days$/);
        assert.doesNotMatch(lines[0]!, /old-failure|old-success|token-/);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a ledger from the previous release gains updated_at, keeps its rows, and starts their clock at the upgrade", () => {
    const { dir, dbPath } = tempDb();
    seedPreviousReleaseTable(dbPath);
    assert.equal(
        columnsOf(dbPath).some(column => column.name === "updated_at"),
        false
    );
    let clock = START;
    try {
        const store = new SqliteIdempotencyStore<{ guid: string }>(dbPath, undefined, { now: () => clock });
        try {
            assert.deepEqual(
                store
                    .load(clock, 100)
                    .map(entry => entry.key)
                    .sort(),
                ["kept-failure", "kept-reserved", "kept-success"],
                "every row survives the upgrade"
            );
            assert.deepEqual(store.shape(), { reserved: 1, provisional: 0, success: 1, failure: 1, legacyUnknown: 0 });
        } finally {
            store.close();
        }
        const updatedAt = columnsOf(dbPath).find(column => column.name === "updated_at");
        assert.equal(updatedAt?.notnull, 1);
        assert.equal(updatedAt?.dflt_value, "0", "the previous release can still insert rows during a rollback");
        assert.deepEqual(
            rowsOf(dbPath).map(row => row.updated_at),
            [START, START, START],
            "existing rows are stamped with the upgrade time"
        );
        const inspected = new Database(dbPath, { readonly: true });
        try {
            assert.equal(inspected.pragma("user_version", { simple: true }), 1, "the schema version does not change");
            const index = inspected
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'send_idempotency_updated'")
                .get();
            assert.ok(index, "the aging index exists");
        } finally {
            inspected.close();
        }

        clock = START + DAY_MS;
        const reopened = new SqliteIdempotencyStore<{ guid: string }>(dbPath, undefined, { now: () => clock });
        reopened.close();
        assert.deepEqual(
            rowsOf(dbPath).map(row => row.updated_at),
            [START, START, START],
            "a later open does not move the stamps"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rows the previous release wrote during a rollback are stamped at the next open, not aged at once", () => {
    const { dir, dbPath } = tempDb();
    let clock = START;
    try {
        new SqliteIdempotencyStore<string>(dbPath, undefined, { now: () => clock }).close();
        const previousRelease = new Database(dbPath);
        try {
            previousRelease
                .prepare(
                    `INSERT INTO send_idempotency (key, fingerprint, token, state, value_json, expires_at)
                     VALUES ('rolled-back', 'fingerprint-rb', 'token-rb', 'failure', NULL, NULL)`
                )
                .run();
        } finally {
            previousRelease.close();
        }
        assert.deepEqual(rowsOf(dbPath), [{ key: "rolled-back", state: "failure", updated_at: 0 }]);

        clock = START + 5 * DAY_MS;
        const store = new SqliteIdempotencyStore<string>(dbPath, undefined, { now: () => clock });
        try {
            assert.deepEqual(rowsOf(dbPath), [{ key: "rolled-back", state: "failure", updated_at: clock }]);
            clock += FAILURE_ROW_RETENTION_MS - DAY_MS;
            assert.deepEqual(
                store.load(clock, 100).map(entry => entry.key),
                ["rolled-back"]
            );
            clock += DAY_MS;
            assert.deepEqual(store.load(clock, 100), []);
        } finally {
            store.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("shape counts rows by state and legacy rows apart", () => {
    const { dir, dbPath } = tempDb();
    seedLegacyTable(dbPath, [
        ["legacy-failure", "failure", START],
        ["legacy-success", "success", START + 400 * DAY_MS]
    ]);
    const clock = START;
    const store = new SqliteIdempotencyStore<{ guid: string }>(dbPath, undefined, { now: () => clock });
    try {
        assert.deepEqual(store.shape(), { reserved: 0, provisional: 0, success: 0, failure: 0, legacyUnknown: 2 });
        for (const key of ["r1", "r2", "p1", "s1", "f1"]) {
            store.reserve(key, `fingerprint-${key}`, `token-${key}`, clock, 100);
        }
        store.settleProvisional("p1", "token-p1", { guid: "p1" });
        store.settleSuccess("s1", "token-s1", { guid: "s1" }, clock + DAY_MS);
        store.settleFailure("f1", "fingerprint-f1", "token-f1", "reserved");
        assert.deepEqual(store.shape(), { reserved: 2, provisional: 1, success: 1, failure: 1, legacyUnknown: 2 });
        assert.equal(store.load(clock, 100).length, 7, "the five counts add up to the row total");
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
