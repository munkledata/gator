import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileCursorStore } from "../src/data/imessage/FileCursorStore";
import {
    type Cursor,
    INITIAL_CURSOR,
    MAX_PENDING_SCHEDULED_ROW_IDS
} from "../src/data/imessage/cursor";

function tempRoot(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "bbd-cursor-security-"));
}

test("fresh cursor storage is atomic and owner-only", async () => {
    const root = tempRoot();
    try {
        const file = path.join(root, "state", "cursor.json");
        const store = new FileCursorStore(file);
        const cursor = { ...INITIAL_CURSOR, lastRowId: 42, maxDate: 100 };
        await store.save(cursor);

        assert.deepEqual(await store.load(), cursor);
        assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.deepEqual(
            fs.readdirSync(path.dirname(file)).filter(name => name.endsWith(".tmp")),
            [],
            "atomic save leaves no temporary file"
        );
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("load corrects permissive legacy cursor directory and file modes", async () => {
    const root = tempRoot();
    try {
        const dir = path.join(root, "state");
        const file = path.join(dir, "cursor.json");
        fs.mkdirSync(dir, { mode: 0o755 });
        fs.writeFileSync(file, JSON.stringify({ ...INITIAL_CURSOR, lastRowId: 7 }), { mode: 0o644 });

        const loaded = await new FileCursorStore(file).load();
        assert.equal(loaded.lastRowId, 7);
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("load classifies persisted cursor fields before query authority", async () => {
    const root = tempRoot();
    const dir = path.join(root, "state");
    const file = path.join(dir, "cursor.json");
    fs.mkdirSync(dir);
    let seedCalls = 0;
    const load = async (contents: string): Promise<Cursor> => {
        fs.writeFileSync(file, contents);
        return await new FileCursorStore(file, {
            seedMaxDeleteDate: () => {
                seedCalls++;
                return 777;
            }
        }).load();
    };

    try {
        const corruptSnapshots = [
            "not-json",
            JSON.stringify(null),
            JSON.stringify([]),
            JSON.stringify("cursor"),
            JSON.stringify({ lastRowId: 123, maxDate: null }),
            JSON.stringify({ lastRowId: "123" }),
            JSON.stringify({ maxDateEdited: -1 }),
            JSON.stringify({ maxDateRetracted: 1.5 }),
            JSON.stringify({ maxDateDelivered: false }),
            JSON.stringify({ maxDeleteDate: null }),
            JSON.stringify({ ...INITIAL_CURSOR, pendingScheduledRowIds: [0] }),
            JSON.stringify({ ...INITIAL_CURSOR, pendingScheduledRowIds: ["1"] }),
            JSON.stringify({
                ...INITIAL_CURSOR,
                pendingScheduledRowIds: Array.from({ length: MAX_PENDING_SCHEDULED_ROW_IDS + 1 }, (_, i) => i + 1)
            })
        ];
        for (const contents of corruptSnapshots) {
            assert.deepEqual(await load(contents), { ...INITIAL_CURSOR, maxDeleteDate: 777 });
        }
        assert.equal(seedCalls, corruptSnapshots.length, "every corrupt snapshot takes one safe reset seed");

        const appleNanoseconds = 100_000_000_000_000_000;
        const preP6 = await load(JSON.stringify({
            lastRowId: 42,
            maxDate: appleNanoseconds,
            maxDateRead: 99,
            unknownFutureMark: 123
        }));
        assert.deepEqual(preP6, {
            ...INITIAL_CURSOR,
            lastRowId: 42,
            maxDate: appleNanoseconds,
            maxDateRead: 99,
            pendingScheduledRowIds: null,
            maxDeleteDate: 777
        });
        assert.equal(preP6.pendingScheduledRowIds, null, "legacy files retain a one-time migration sentinel");
        assert.equal("unknownFutureMark" in preP6, false, "additive keys gain no runtime authority");
        assert.equal(seedCalls, corruptSnapshots.length + 1, "a valid pre-P6 snapshot seeds deletion once");

        const explicitZero = await load(JSON.stringify({
            ...INITIAL_CURSOR,
            lastRowId: 7,
            maxDeleteDate: 0,
            unknownFutureMark: 456
        }));
        assert.deepEqual(explicitZero, { ...INITIAL_CURSOR, lastRowId: 7, maxDeleteDate: 0 });
        assert.equal(seedCalls, corruptSnapshots.length + 1, "an explicit persisted zero is not reseeded");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a missing cursor.json is a fresh install and is not flagged as discarded", async () => {
    const root = tempRoot();
    try {
        const store = new FileCursorStore(path.join(root, "state", "cursor.json"));
        assert.deepEqual(await store.load(), INITIAL_CURSOR);
        assert.equal(store.discardedUnreadableCursor, false);
        assert.equal(store.missingCursorFile, true, "so the listener seeds its position from chat.db");

        // For example, the read path is stopped and started again after its first save.
        await store.save({ ...INITIAL_CURSOR, lastRowId: 5 });
        assert.equal((await store.load()).lastRowId, 5);
        assert.equal(store.missingCursorFile, false, "a later load of the saved file clears the flag");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a hard-linked or malformed cursor.json is flagged as discarded until a valid load", async () => {
    const root = tempRoot();
    try {
        const dir = path.join(root, "state");
        const file = path.join(dir, "cursor.json");
        const secondLink = path.join(root, "second-link.json");
        fs.mkdirSync(dir, { mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify({ ...INITIAL_CURSOR, lastRowId: 12345 }), { mode: 0o600 });
        // A restore tool such as `cp -al` can leave a second hard link, which Gator refuses to trust.
        fs.linkSync(file, secondLink);
        const store = new FileCursorStore(file, { seedMaxDeleteDate: () => 77 });

        assert.deepEqual(await store.load(), { ...INITIAL_CURSOR, maxDeleteDate: 77 });
        assert.equal(store.discardedUnreadableCursor, true, "a hard-linked file is a saved cursor that was discarded");
        assert.equal(store.missingCursorFile, false, "a file that exists is never flagged as missing");

        fs.rmSync(secondLink);
        fs.writeFileSync(file, "{not json");
        assert.equal((await store.load()).lastRowId, 0);
        assert.equal(store.discardedUnreadableCursor, true, "malformed JSON is a saved cursor that was discarded");
        assert.equal(store.missingCursorFile, false);

        fs.writeFileSync(file, JSON.stringify({ ...INITIAL_CURSOR, lastRowId: 9 }));
        assert.equal((await store.load()).lastRowId, 9);
        assert.equal(store.discardedUnreadableCursor, false, "a later valid load clears the flag");
        assert.equal(store.missingCursorFile, false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a cursor-file symlink resets safely and save never overwrites its target", async () => {
    const root = tempRoot();
    const outside = tempRoot();
    try {
        const dir = path.join(root, "state");
        fs.mkdirSync(dir);
        const canary = path.join(outside, "canary.json");
        const canaryContents = JSON.stringify({ ...INITIAL_CURSOR, lastRowId: 999 });
        fs.writeFileSync(canary, canaryContents);
        const file = path.join(dir, "cursor.json");
        fs.symlinkSync(canary, file);

        const store = new FileCursorStore(file, { seedMaxDeleteDate: () => 123 });
        assert.deepEqual(await store.load(), { ...INITIAL_CURSOR, maxDeleteDate: 123 });
        await assert.rejects(() => store.save({ ...INITIAL_CURSOR, lastRowId: 1 }));
        assert.equal(fs.readFileSync(canary, "utf8"), canaryContents);
        assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test("a symlinked cursor directory and a non-directory parent both fail safely", async () => {
    const root = tempRoot();
    const target = tempRoot();
    try {
        const linkedDir = path.join(root, "linked");
        fs.symlinkSync(target, linkedDir);
        const linkedStore = new FileCursorStore(path.join(linkedDir, "cursor.json"));
        assert.deepEqual(await linkedStore.load(), INITIAL_CURSOR);
        await assert.rejects(() => linkedStore.save({ ...INITIAL_CURSOR, lastRowId: 1 }));
        assert.equal(fs.existsSync(path.join(target, "cursor.json")), false);

        const blocker = path.join(root, "not-a-directory");
        fs.writeFileSync(blocker, "canary");
        const blockedStore = new FileCursorStore(path.join(blocker, "cursor.json"));
        assert.deepEqual(await blockedStore.load(), INITIAL_CURSOR);
        await assert.rejects(() => blockedStore.save({ ...INITIAL_CURSOR, lastRowId: 2 }));
        assert.equal(fs.readFileSync(blocker, "utf8"), "canary");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
});

test(
    "permission-denied cursor storage resets on load and rejects save",
    { skip: process.geteuid?.() === 0 ? "root bypasses directory permission checks" : false },
    async () => {
        const root = tempRoot();
        const denied = path.join(root, "denied");
        fs.mkdirSync(denied);
        fs.chmodSync(denied, 0o000);
        try {
            const store = new FileCursorStore(path.join(denied, "state", "cursor.json"));
            assert.deepEqual(await store.load(), INITIAL_CURSOR);
            await assert.rejects(() => store.save({ ...INITIAL_CURSOR, lastRowId: 1 }));
        } finally {
            fs.chmodSync(denied, 0o700);
            assert.equal(fs.existsSync(path.join(denied, "state", "cursor.json")), false);
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);
