import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatDbSnapshotter } from "../src/message-backup/ChatDbSnapshotter";

function makeDirs() {
    const root = mkdtempSync(path.join(tmpdir(), "gator-snapshot-"));
    return {
        root,
        src: path.join(root, "chat.db"),
        tmp: path.join(root, "tmp"),
        dest: path.join(root, "dest"),
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

/** Build a WAL-mode source DB like the real chat.db. */
function seedSource(srcPath: string, rows: number): void {
    const db = new Database(srcPath);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT)");
    const insert = db.prepare("INSERT INTO message (text) VALUES (?)");
    for (let i = 0; i < rows; i++) insert.run(`msg ${i}`);
    db.close();
}

test("snapshot produces a standalone, valid copy with all rows", async () => {
    const d = makeDirs();
    try {
        seedSource(d.src, 25);
        const snap = new ChatDbSnapshotter(d.src, d.tmp);
        const result = await snap.snapshot(d.dest, "chat-test.db");

        assert.equal(result.name, "chat-test.db");
        assert.ok(result.bytes > 0);

        // No .partial or temp leftovers (checked BEFORE opening the copy — opening a
        // WAL-mode DB creates -wal/-shm side files even read-only).
        assert.deepEqual(readdirSync(d.dest), ["chat-test.db"]);
        assert.equal(readdirSync(d.tmp).length, 0);

        const copy = new Database(path.join(d.dest, "chat-test.db"), { readonly: true });
        const { n } = copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number };
        copy.close();
        assert.equal(n, 25);
    } finally {
        d.cleanup();
    }
});

test("snapshot succeeds while the source has uncheckpointed WAL writes", async () => {
    const d = makeDirs();
    try {
        seedSource(d.src, 10);
        // Reopen and write WITHOUT closing (live writer with pending WAL frames).
        const writer = new Database(d.src);
        writer.pragma("journal_mode = WAL");
        writer.prepare("INSERT INTO message (text) VALUES (?)").run("in-wal-only");
        assert.ok(existsSync(`${d.src}-wal`), "test setup: WAL file should exist");

        const snap = new ChatDbSnapshotter(d.src, d.tmp);
        await snap.snapshot(d.dest, "chat-live.db");
        writer.close();

        // The snapshot is one standalone file that includes the WAL-only row
        // (checked before opening, which would itself create -wal/-shm side files).
        assert.equal(existsSync(path.join(d.dest, "chat-live.db-wal")), false);
        const copy = new Database(path.join(d.dest, "chat-live.db"), { readonly: true });
        const { n } = copy.prepare("SELECT COUNT(*) AS n FROM message").get() as { n: number };
        copy.close();
        assert.equal(n, 11);
    } finally {
        d.cleanup();
    }
});

test("a missing chat.db fails fast with a Full Disk Access hint", async () => {
    const d = makeDirs();
    try {
        const snap = new ChatDbSnapshotter(path.join(d.root, "nope", "chat.db"), d.tmp);
        await assert.rejects(() => snap.snapshot(d.dest, "chat-x.db"), /Full Disk Access/);
        // Nothing half-written at the destination.
        assert.equal(existsSync(path.join(d.dest, "chat-x.db")), false);
    } finally {
        d.cleanup();
    }
});
