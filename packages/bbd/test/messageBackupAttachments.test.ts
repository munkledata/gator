import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AttachmentCopier } from "../src/message-backup/AttachmentCopier";
import { MANIFEST_NAME, emptyManifest, loadManifest, saveManifest } from "../src/message-backup/manifest";

/** Fixture: an attachments root with real files + a chat.db-shaped attachment table. */
function makeFixture() {
    const root = mkdtempSync(path.join(tmpdir(), "gator-att-"));
    const attRoot = path.join(root, "Attachments");
    const backupRoot = path.join(root, "backup");
    mkdirSync(path.join(attRoot, "ab", "cd"), { recursive: true });
    writeFileSync(path.join(attRoot, "ab", "cd", "photo.heic"), "heic-bytes");
    writeFileSync(path.join(attRoot, "ab", "movie.mov"), "mov-bytes-longer");

    const db = new Database(":memory:");
    db.exec("CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT)");
    const insert = db.prepare("INSERT INTO attachment (guid, filename, mime_type, transfer_name) VALUES (?, ?, ?, ?)");
    insert.run("g-photo", path.join(attRoot, "ab", "cd", "photo.heic"), "image/heic", "photo.heic");
    insert.run("g-movie", path.join(attRoot, "ab", "movie.mov"), "video/quicktime", "movie.mov");
    insert.run("g-gone", path.join(attRoot, "ab", "deleted.png"), "image/png", "deleted.png");

    return { root, attRoot, backupRoot, db, cleanup: () => { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("manifest: load of missing/corrupt file yields empty; save round-trips atomically", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-"));
    try {
        assert.deepEqual(await loadManifest(root), emptyManifest());

        writeFileSync(path.join(root, MANIFEST_NAME), "{not json!");
        assert.deepEqual(await loadManifest(root), emptyManifest());

        const m = emptyManifest();
        m.chats["chat-1"] = { maxMessageDate: 42, messageCount: 7 };
        m.attachments["g1"] = { path: "ab/x.png", size: 10 };
        await saveManifest(root, m);
        assert.deepEqual(await loadManifest(root), m);
        // No .partial left behind.
        assert.equal(existsSync(path.join(root, `${MANIFEST_NAME}.partial`)), false);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("manifest: structurally-invalid but valid-JSON docs degrade to empty (wrong version / missing sections)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-manifest-struct-"));
    try {
        // Valid JSON, wrong version → structural guard, not the parse catch.
        writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 2, chats: {}, attachments: {} }));
        assert.deepEqual(await loadManifest(root), emptyManifest());

        // Missing chats section.
        writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 1, attachments: {} }));
        assert.deepEqual(await loadManifest(root), emptyManifest());

        // Missing attachments section.
        writeFileSync(path.join(root, MANIFEST_NAME), JSON.stringify({ version: 1, chats: {} }));
        assert.deepEqual(await loadManifest(root), emptyManifest());
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("first run copies all resolvable attachments, mirrors layout, counts the missing one", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        const result = await copier.copyNew(f.backupRoot, manifest);

        assert.equal(result.copied, 2);
        assert.equal(result.skipped, 0);
        assert.equal(result.missing, 1);
        assert.equal(result.bytesCopied, "heic-bytes".length + "mov-bytes-longer".length);

        const photoCopy = path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic");
        assert.equal(readFileSync(photoCopy, "utf8"), "heic-bytes");
        assert.equal(existsSync(path.join(f.backupRoot, "attachments", "ab", "movie.mov")), true);
        assert.equal(manifest.attachments["g-photo"]!.size, "heic-bytes".length);
    } finally {
        f.cleanup();
    }
});

test("second run with an up-to-date manifest copies nothing; a size change recopies", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        await copier.copyNew(f.backupRoot, manifest);

        const second = await copier.copyNew(f.backupRoot, manifest);
        assert.equal(second.copied, 0);
        assert.equal(second.skipped, 2);

        // Simulate the source file changing (e.g. re-downloaded at full quality).
        writeFileSync(path.join(f.attRoot, "ab", "cd", "photo.heic"), "heic-bytes-full-quality");
        const third = await copier.copyNew(f.backupRoot, manifest);
        assert.equal(third.copied, 1);
        assert.equal(third.skipped, 1);
        assert.equal(
            readFileSync(path.join(f.backupRoot, "attachments", "ab", "cd", "photo.heic"), "utf8"),
            "heic-bytes-full-quality"
        );
    } finally {
        f.cleanup();
    }
});

test("a corrupt/lost manifest causes a full (idempotent) recopy", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        await copier.copyNew(f.backupRoot, emptyManifest());

        // Manifest lost → fresh empty manifest → everything copies again, same result.
        const result = await copier.copyNew(f.backupRoot, emptyManifest());
        assert.equal(result.copied, 2);
    } finally {
        f.cleanup();
    }
});

test("flush is called periodically and once at the end; progress reports counts", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        const flushes: number[] = [];
        const progress: number[] = [];
        await copier.copyNew(f.backupRoot, manifest, {
            flushEvery: 1,
            flush: async m => {
                flushes.push(Object.keys(m.attachments).length);
            },
            onProgress: p => progress.push(p.copied)
        });
        // flushEvery=1 → one flush per copy (2 copies), no trailing flush needed.
        assert.deepEqual(flushes, [1, 2]);
        assert.deepEqual(progress, [1, 2]);
    } finally {
        f.cleanup();
    }
});

test("a partial trailing batch is flushed once at the end when flushEvery exceeds the copy count", async () => {
    const f = makeFixture();
    try {
        const copier = new AttachmentCopier(f.db, f.attRoot);
        const manifest = emptyManifest();
        const flushes: number[] = [];
        await copier.copyNew(f.backupRoot, manifest, {
            // 2 copies but flushEvery=5 → the periodic flush never fires; only the
            // end-of-run trailing flush (sinceFlush > 0) should run, exactly once.
            flushEvery: 5,
            flush: async m => {
                flushes.push(Object.keys(m.attachments).length);
            }
        });
        // Exactly one trailing flush carrying the complete final manifest (both copies).
        assert.deepEqual(flushes, [2]);
    } finally {
        f.cleanup();
    }
});

test("a chat.db filename pointing outside the Attachments root is never copied", async () => {
    const f = makeFixture();
    try {
        const secret = path.join(f.root, "outside.txt");
        writeFileSync(secret, "should never be copied");
        f.db.prepare("INSERT INTO attachment (guid, filename, mime_type, transfer_name) VALUES (?, ?, ?, ?)").run(
            "g-evil",
            secret,
            "text/plain",
            "outside.txt"
        );

        const copier = new AttachmentCopier(f.db, f.attRoot);
        const result = await copier.copyNew(f.backupRoot, emptyManifest());
        // The traversal guard treats it as unresolvable.
        assert.equal(result.missing, 2); // g-gone + g-evil
        assert.equal(existsSync(path.join(f.backupRoot, "attachments", "outside.txt")), false);
    } finally {
        f.cleanup();
    }
});
