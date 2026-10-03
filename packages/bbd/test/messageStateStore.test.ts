import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import {
    migrateApplicationDatabase,
    verifyApplicationDatabaseSchema
} from "../src/data/config-db/applicationDatabaseMigrations";
import {
    MessageStateError,
    MessageStateStore,
    type MessageStateDeletion
} from "../src/data/config-db/MessageStateStore";

function fixture(t: TestContext, db = new Database(":memory:")) {
    migrateApplicationDatabase(db);
    const store = new MessageStateStore({ sqlite: db });
    store.bindProvider("synthetic-source");
    t.after(() => db.close());
    const add = (count: number, start = 1) =>
        store.observe(store.authority().providerEpoch, {
            deleted: Array.from({ length: count }, (_, index) => ({
                guid: `message-${String(start + index).padStart(6, "0")}`,
                chatGuid: "chat",
                deleteDate: 9_007_199_254_740_993n
            })),
            restored: []
        });
    return { db, store, add };
}
const repair = (error: unknown) =>
    error instanceof MessageStateError && error.status === 409 && error.type === "repair_required";
const unavailable = (error: unknown) =>
    error instanceof MessageStateError && error.status === 503 && error.type === "message_state_unavailable";

test("versioned migration leaves legacy observations unchanged and verifies every new table", t => {
    const { db } = fixture(t);
    db.prepare(
        "INSERT INTO deletion_observations(identity,message_guid,chat_guid,delete_date,observed_at) VALUES(?,?,?,?,?)"
    ).run('["old","chat","1"]', "old", "chat", 1, 1);
    migrateApplicationDatabase(db);
    assert.equal(db.prepare("SELECT COUNT(*) FROM deletion_observations").pluck().get(), 1);
    assert.equal(db.prepare("SELECT COUNT(*) FROM message_state_events").pluck().get(), 0);
    assert.equal(db.prepare("SELECT MAX(version) FROM bbd_schema_migrations").pluck().get(), 15);
    db.exec("ALTER TABLE message_state_current ADD COLUMN unexpected TEXT");
    assert.throws(() => verifyApplicationDatabaseSchema(db), /message-state schema is invalid/);
});

test("exact delete restore delete transitions are durable even when source dates are equal", t => {
    const { db, store, add } = fixture(t);
    const first = add(1);
    assert.equal(first.length, 1);
    assert.equal(add(1).length, 0);
    const restored = store.observe(store.authority().providerEpoch, {
        deleted: [],
        restored: store.deletedCandidates()
    });
    const deletedAgain = add(1);
    assert.deepEqual(
        [...first, ...restored, ...deletedAgain].map(event => [event.sequence, event.kind]),
        [
            ["1", "deleted"],
            ["2", "restored"],
            ["3", "deleted"]
        ]
    );
    assert.equal(restored[0]!.dateDeleted, null);
    assert.equal(
        db.prepare("SELECT delete_date FROM message_state_current").safeIntegers().pluck().get(),
        9_007_199_254_740_993n
    );
    const replay = store.readPage("owner", null);
    assert.equal(replay.sequence, "3");
    assert.equal(replay.boundary, "3");
    assert.equal(replay.hasMore, false);
    assert.deepEqual(
        replay.events,
        [...first, ...restored, ...deletedAgain].map(
            ({ version: _v, provider: _p, providerEpoch: _pe, ledgerEpoch: _le, ...event }) => event
        )
    );
    assert.deepEqual(store.readPage("owner", replay.cursor).events, []);
});

test("a failure updating latest state rolls back events and sequence together", t => {
    const { db, store, add } = fixture(t);
    const before = store.authority();
    db.exec(
        "CREATE TRIGGER reject_state BEFORE INSERT ON message_state_current BEGIN SELECT RAISE(ABORT,'synthetic state failure'); END"
    );
    assert.throws(() => add(2), /synthetic state failure/);
    assert.deepEqual(store.authority(), before);
    assert.equal(db.prepare("SELECT COUNT(*) FROM message_state_events").pluck().get(), 0);
    db.exec("DROP TRIGGER reject_state");
    assert.deepEqual(
        add(2).map(row => row.sequence),
        ["1", "2"]
    );
});

test("restoration proof for an older deletion cannot undo a newer state", t => {
    const { store, add } = fixture(t);
    add(1);
    const stale = store.deletedCandidates();
    store.observe(store.authority().providerEpoch, {
        deleted: [{ guid: stale[0]!.guid, chatGuid: "chat", deleteDate: 10n }],
        restored: []
    });
    assert.deepEqual(store.observe(store.authority().providerEpoch, { deleted: [], restored: stale }), []);
    assert.equal(store.authority().head, "2");
});

test("normal store restart preserves epoch, signing key and exact cursor continuation", t => {
    const { db, store, add } = fixture(t);
    add(501);
    const first = store.readPage("owner", null);
    const restarted = new MessageStateStore({ sqlite: db });
    assert.deepEqual(restarted.bindProvider("synthetic-source"), store.authority());
    const last = restarted.readPage("owner", first.cursor);
    assert.equal(last.events.length, 1);
    assert.equal(last.sequence, "501");
    assert.equal(last.hasMore, false);
});

test("a fixed crawl boundary excludes later events until its terminal checkpoint is resumed", t => {
    const { store, add } = fixture(t);
    add(501);
    const first = store.readPage("owner", null);
    assert.equal(first.events.length, 500);
    add(2, 502);
    const last = store.readPage("owner", first.cursor);
    assert.equal(last.boundary, "501");
    assert.deepEqual(
        last.events.map(row => row.sequence),
        ["501"]
    );
    const tail = store.readPage("owner", last.cursor);
    assert.deepEqual(
        tail.events.map(row => row.sequence),
        ["502", "503"]
    );
    assert.equal(tail.boundary, "503");
    assert.deepEqual(store.readPage("owner", first.cursor), last, "retrying a page is deterministic");
});

test("owner mismatch, altered and oversized cursors fail closed without mutating authority", t => {
    const { store, add } = fixture(t);
    add(1);
    const page = store.readPage("owner", null);
    const before = store.authority();
    assert.throws(() => store.readPage("other", page.cursor), repair);
    assert.throws(
        () => store.readPage("owner", page.cursor.slice(0, -1) + (page.cursor.endsWith("a") ? "b" : "a")),
        repair
    );
    assert.throws(() => store.readPage("owner", "x".repeat(2049)), repair);
    assert.deepEqual(store.authority(), before);
});

test("an old backup cannot silently reuse a cursor position after identical events refill it", t => {
    const { db, store, add } = fixture(t);
    const backup = db.serialize();
    add(3);
    const old = store.readPage("owner", null);
    const restored = fixture(t, new Database(backup));
    restored.add(3);
    assert.equal(restored.store.authority().head, store.authority().head);
    assert.equal(restored.store.authority().ledgerEpoch, store.authority().ledgerEpoch);
    assert.notEqual(restored.store.authority().headHash, store.authority().headHash);
    assert.throws(() => restored.store.readPage("owner", old.cursor), repair);
});

test("replacing the source rotates provider identity and rejects old proof and cursor", t => {
    const { store, add } = fixture(t);
    add(1);
    const before = store.authority();
    const cursor = store.readPage("owner", null).cursor;
    const after = store.bindProvider("replacement-source");
    assert.notEqual(after.providerEpoch, before.providerEpoch);
    assert.notEqual(after.ledgerEpoch, before.ledgerEpoch);
    assert.equal(after.head, "0");
    assert.throws(() => store.readPage("owner", cursor), repair);
    assert.throws(() => store.observe(before.providerEpoch, { deleted: [], restored: [] }), repair);
});

test("explicit bounded pruning keeps the exact floor resumable and retains current state", t => {
    const { db, store, add } = fixture(t);
    add(501);
    const first = store.readPage("owner", null);
    const before = store.authority();
    assert.deepEqual(store.pruneThrough(501n), { prunedThrough: "500", removed: 500 });
    assert.equal(store.authority().head, before.head);
    assert.equal(store.authority().headHash, before.headHash);
    assert.equal(db.prepare("SELECT COUNT(*) FROM message_state_current").pluck().get(), 501);
    assert.deepEqual(
        store.readPage("owner", first.cursor).events.map(row => row.sequence),
        ["501"]
    );
    assert.deepEqual(store.pruneThrough(501n), { prunedThrough: "501", removed: 1 });
    assert.throws(() => store.readPage("owner", first.cursor), repair);
    assert.throws(() => store.readPage("owner", null), repair);
    const checkpoint = store.checkpointAtHead("owner");
    assert.deepEqual(store.readPage("owner", checkpoint).events, []);
    add(1, 502);
    assert.deepEqual(
        store.readPage("owner", checkpoint).events.map(row => row.sequence),
        ["502"]
    );
});

test("stale prune authority or an interrupted prune never advances the floor", t => {
    const { db, store, add } = fixture(t);
    const stale = store.authority();
    add(2);
    assert.throws(() => store.pruneThrough(2n, 500, stale), repair);
    db.exec(
        "CREATE TRIGGER reject_floor BEFORE UPDATE OF pruned_through ON message_state_authority BEGIN SELECT RAISE(ABORT,'synthetic prune failure'); END"
    );
    assert.throws(() => store.pruneThrough(2n), /synthetic prune failure/);
    assert.equal(store.authority().prunedThrough, "0");
    assert.equal(db.prepare("SELECT COUNT(*) FROM message_state_events").pluck().get(), 2);
    assert.throws(() => store.pruneThrough(3n), repair);
    assert.throws(() => store.pruneThrough(2n, 501), /invalid prune boundary/);
});

test("missing and corrupted retained rows never become empty successful pages", t => {
    const { db, store, add } = fixture(t);
    add(3);
    db.prepare("UPDATE message_state_events SET guid=? WHERE sequence=2").run("corrupted-guid");
    assert.throws(() => store.readPage("owner", null), unavailable);
    db.prepare("DELETE FROM message_state_events WHERE sequence=2").run();
    assert.throws(() => store.readPage("owner", null), unavailable);
});

test("an inconsistent persisted head cannot issue a terminal page or snapshot checkpoint", t => {
    const { db, store, add } = fixture(t);
    add(1);
    db.prepare("UPDATE message_state_authority SET head_hash=?").run("aa".repeat(32));
    // This reduced embedding deliberately has no independent witness; the retained event is
    // still required to agree with its durable head before a checkpoint can be published.
    const reopened = new MessageStateStore({ sqlite: db });
    reopened.bindProvider("synthetic-source");
    assert.throws(() => reopened.readPage("owner", null), unavailable);
    assert.throws(() => reopened.checkpointAtHead("owner"), unavailable);
    assert.throws(() => store.authority(), unavailable);
});

test("persisted authority requires SQLite text rather than coercible blob lookalikes", t => {
    const { db } = fixture(t);
    db.exec("UPDATE message_state_authority SET cursor_key=CAST(cursor_key AS BLOB)");
    const reopened = new MessageStateStore({ sqlite: db });
    assert.throws(() => reopened.bindProvider("synthetic-source"), unavailable);
});

test("invalid and duplicate observations cannot partially mutate the stream", t => {
    const { store } = fixture(t);
    const bad: MessageStateDeletion[] = [
        { guid: "a", chatGuid: null, deleteDate: 1n },
        { guid: "a", chatGuid: null, deleteDate: 2n }
    ];
    assert.throws(() => store.observe(store.authority().providerEpoch, { deleted: bad, restored: [] }), unavailable);
    assert.equal(store.authority().head, "0");
});

for (const corruption of ["future-sequence", "retained-event", "pruned-state"] as const) {
    test(`latest-state corruption fails closed: ${corruption}`, t => {
        const { db, store, add } = fixture(t);
        add(1);
        if (corruption === "future-sequence") db.exec("UPDATE message_state_current SET sequence=100");
        else if (corruption === "retained-event") db.exec("UPDATE message_state_events SET chat_guid='other-chat'");
        else {
            store.pruneThrough(1n);
            db.exec("UPDATE message_state_current SET delete_date=2");
        }
        assert.throws(() => store.deletedCandidates(), unavailable);
        assert.throws(() => add(1), unavailable);
        assert.equal(store.authority().head, "1");
    });
}
