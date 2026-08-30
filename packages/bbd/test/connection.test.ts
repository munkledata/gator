import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openReadOnlyChatDb, openChatDbOrEmpty } from "../src/data/imessage/connection";

function tmpDb(): string {
    return path.join(os.tmpdir(), `bbd-conn-${process.pid}-${Date.now()}.db`);
}

test("openReadOnlyChatDb reads existing data but blocks writes", () => {
    const file = tmpDb();
    const w = new Database(file);
    w.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT)");
    w.prepare("INSERT INTO message(guid) VALUES (?)").run("g1");
    w.close();

    try {
        const ro = openReadOnlyChatDb(file);
        const row = ro.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number };
        assert.equal(row.n, 1);
        assert.throws(() => ro.prepare("INSERT INTO message(guid) VALUES ('x')").run(), /readonly/i);
        ro.close();
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("post-open setup failure closes the handle once and preserves the original error", { concurrency: false }, () => {
    const file = tmpDb();
    const writer = new Database(file);
    writer.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT)");
    writer.close();

    const originalClose = Database.prototype.close;
    try {
        for (const closeThrows of [false, true]) {
            const setupError = new Error(`BUSY_TIMEOUT_GETTER_CANARY_${closeThrows ? "close-throws" : "close-ok"}`);
            const closeError = new Error("CLOSE_FAILURE_CANARY_PRIVATE_PATH_/Users/alice/chat.db");
            let closeCalls = 0;
            Database.prototype.close = function patchedClose() {
                closeCalls += 1;
                const closed = originalClose.call(this);
                if (closeThrows) throw closeError;
                return closed;
            };
            const opts = Object.defineProperty({}, "busyTimeoutMs", {
                get() {
                    throw setupError;
                }
            });

            assert.throws(
                () => openReadOnlyChatDb(file, opts),
                error => error === setupError
            );
            assert.equal(closeCalls, 1);
        }
    } finally {
        Database.prototype.close = originalClose;
        fs.rmSync(file, { force: true });
    }
});

test("a successfully returned handle stays open and caller-owned", { concurrency: false }, () => {
    const file = tmpDb();
    const writer = new Database(file);
    writer.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT)");
    writer.close();

    const originalClose = Database.prototype.close;
    let closeCalls = 0;
    let opened: Database.Database | undefined;
    try {
        Database.prototype.close = function patchedClose() {
            closeCalls += 1;
            return originalClose.call(this);
        };

        opened = openReadOnlyChatDb(file);
        assert.equal(closeCalls, 0);
        assert.deepEqual(opened.prepare("SELECT 1 AS value").get(), { value: 1 });

        opened.close();
        opened = undefined;
        assert.equal(closeCalls, 1);
    } finally {
        Database.prototype.close = originalClose;
        if (opened) originalClose.call(opened);
        fs.rmSync(file, { force: true });
    }
});

test("fileMustExist: opening a missing DB throws (never creates Apple's DB)", () => {
    assert.throws(() => openReadOnlyChatDb(path.join(os.tmpdir(), `bbd-missing-${Date.now()}.db`)));
});

test("openChatDbOrEmpty: real db opens degraded:false and reads existing data", () => {
    const file = tmpDb();
    const w = new Database(file);
    w.exec("CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT)");
    w.prepare("INSERT INTO message(guid) VALUES (?)").run("g1");
    w.close();

    try {
        const opened = openChatDbOrEmpty(file);
        assert.equal(opened.degraded, false);
        const row = opened.db.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number };
        assert.equal(row.n, 1);
        opened.db.close();
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("openChatDbOrEmpty: missing db falls back to a queryable empty in-memory db (degraded:true)", () => {
    const missing = path.join(os.tmpdir(), `bbd-missing-${process.pid}-${Date.now()}.db`);
    // Precondition: the file genuinely does not exist, so openReadOnlyChatDb throws and the catch runs.
    assert.equal(fs.existsSync(missing), false);

    const opened = openChatDbOrEmpty(missing);
    try {
        assert.equal(opened.degraded, true);
        // The fallback must NOT have created Apple's db on disk.
        assert.equal(fs.existsSync(missing), false);
        // The in-memory db is queryable but empty: no chat.db tables exist.
        const tables = opened.db
            .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'")
            .get() as { n: number };
        assert.equal(tables.n, 0);
    } finally {
        opened.db.close();
    }
});
