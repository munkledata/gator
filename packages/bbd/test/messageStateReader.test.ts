import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrateApplicationDatabase } from "../src/data/config-db/applicationDatabaseMigrations";
import {
    MessageStateError,
    MessageStateStore,
    type MessageStateCommittedEvent
} from "../src/data/config-db/MessageStateStore";
import { MessageStateReader } from "../src/data/imessage/MessageStateReader";
import { MessageStateCoordinator } from "../src/data/imessage/MessageStateCoordinator";

function fixture(t: TestContext, filename = ":memory:") {
    const db = new Database(filename);
    db.pragma("journal_mode = WAL");
    db.exec(`CREATE TABLE message(ROWID INTEGER PRIMARY KEY,guid TEXT);
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY,guid TEXT);
        CREATE TABLE chat_message_join(chat_id INTEGER,message_id INTEGER);
        CREATE TABLE chat_recoverable_message_join(chat_id INTEGER,message_id INTEGER,delete_date INTEGER);
        INSERT INTO chat VALUES(1,'chat'),(2,'other-chat');`);
    const ledger = new Database(":memory:");
    migrateApplicationDatabase(ledger);
    const store = new MessageStateStore({ sqlite: ledger });
    const reader = new MessageStateReader(db);
    const published: MessageStateCommittedEvent[] = [];
    let identity = "source";
    const coordinator = new MessageStateCoordinator(reader, store, () => identity, {
        onCommitted: events => published.push(...events)
    });
    const seed = (count = 1) => {
        for (let id = 1; id <= count; id++) {
            db.prepare("INSERT INTO message VALUES(?,?)").run(id, `message-${String(id).padStart(6, "0")}`);
            db.prepare("INSERT INTO chat_message_join VALUES(1,?)").run(id);
            db.prepare("INSERT INTO chat_recoverable_message_join VALUES(1,?,?)").run(id, 9_007_199_254_740_993n);
        }
    };
    t.after(() => {
        if (db.open) db.close();
        ledger.close();
    });
    return {
        db,
        ledger,
        store,
        reader,
        coordinator,
        published,
        seed,
        setIdentity: (value: string) => {
            identity = value;
        }
    };
}
const unavailable = (error: unknown) =>
    error instanceof MessageStateError && error.type === "message_state_unavailable";

test("coordinator observes delete restore same-date redelete and publishes only committed sequence", t => {
    const { db, store, coordinator, published, seed } = fixture(t);
    seed();
    assert.deepEqual(
        coordinator.observeCurrent().map(row => row.kind),
        ["deleted"]
    );
    db.exec("DELETE FROM chat_recoverable_message_join");
    assert.deepEqual(
        coordinator.observeCurrent().map(row => row.kind),
        ["restored"]
    );
    db.prepare("INSERT INTO chat_recoverable_message_join VALUES(1,1,?)").run(9_007_199_254_740_993n);
    assert.deepEqual(
        coordinator.observeCurrent().map(row => row.kind),
        ["deleted"]
    );
    assert.deepEqual(
        published.map(row => row.sequence),
        ["1", "2", "3"]
    );
    assert.deepEqual(
        store.readPage("owner", null).events.map(row => row.kind),
        ["deleted", "restored", "deleted"]
    );
});

test("unchanged source reads share one observation and no duplicate publication", t => {
    const { reader, coordinator, seed, published } = fixture(t);
    seed();
    const scan = t.mock.method(reader, "readObservation");
    coordinator.observeCurrent();
    for (let index = 0; index < 10; index++) assert.deepEqual(coordinator.observeCurrent(), []);
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(published.length, 1);
});

for (const disappearance of ["message", "active-membership", "same-chat-membership"] as const) {
    test(`Recently Deleted disappearance alone is not restoration: ${disappearance}`, t => {
        const { db, store, coordinator, seed } = fixture(t);
        seed();
        coordinator.observeCurrent();
        db.exec("DELETE FROM chat_recoverable_message_join");
        if (disappearance === "message") db.exec("DELETE FROM message");
        else if (disappearance === "active-membership") db.exec("DELETE FROM chat_message_join");
        else db.exec("UPDATE chat_message_join SET chat_id=2");
        assert.deepEqual(coordinator.observeCurrent(), []);
        assert.equal(store.authority().head, "1");
        assert.equal(store.deletedCandidates().length, 1);
    });
}

test("failed source read cannot publish restoration or advance the state", t => {
    const { db, store, coordinator, seed, published } = fixture(t);
    seed();
    coordinator.observeCurrent();
    db.exec("DROP TABLE chat_recoverable_message_join");
    assert.throws(() => coordinator.observeCurrent(), unavailable);
    assert.equal(store.authority().head, "1");
    assert.equal(published.length, 1);
});

test("strict source capability refuses missing active-membership or recoverable schema", t => {
    const { db } = fixture(t);
    db.exec("DROP TABLE chat_message_join");
    const reader = new MessageStateReader(db);
    assert.equal(reader.available, false);
    assert.throws(() => reader.readObservation(() => []), unavailable);
});

test("an ambiguous duplicate GUID cannot prove restoration through only its active row", t => {
    const { db, store, coordinator, seed } = fixture(t);
    seed();
    coordinator.observeCurrent();
    db.exec("DELETE FROM chat_recoverable_message_join; INSERT INTO message VALUES(2,'message-000001')");
    assert.throws(() => coordinator.observeCurrent(), unavailable);
    assert.equal(store.authority().head, "1");
});

test("three distinct recoverable chat joins retain ambiguous metadata until positive restoration", t => {
    const { db, coordinator, seed } = fixture(t);
    seed();
    db.exec("INSERT INTO chat VALUES(3,'third-chat'); INSERT INTO chat_recoverable_message_join VALUES(2,1,1),(3,1,1)");
    const deleted = coordinator.observeCurrent();
    assert.equal(deleted.length, 1);
    assert.equal(deleted[0]!.chatGuid, null);
    db.exec("DELETE FROM chat_recoverable_message_join");
    const restored = coordinator.observeCurrent();
    assert.equal(restored.length, 1);
    assert.equal(restored[0]!.kind, "restored");
    assert.equal(restored[0]!.chatGuid, null);
});

test("candidate pagination follows SQLite UTF-8 order for non-ASCII exact identities", t => {
    const { db, store, coordinator } = fixture(t);
    const guids = ["\uE000", "\u{10000}"];
    for (const [index, guid] of guids.entries()) {
        db.prepare("INSERT INTO message VALUES(?,?)").run(index + 1, guid);
        db.prepare("INSERT INTO chat_message_join VALUES(1,?)").run(index + 1);
        db.prepare("INSERT INTO chat_recoverable_message_join VALUES(1,?,1)").run(index + 1);
    }
    coordinator.observeCurrent();
    db.exec("DELETE FROM chat_recoverable_message_join");
    assert.equal(coordinator.observeCurrent().length, 2);
    assert.equal(store.authority().head, "4");
});

test("restoration candidate probes are bounded while 501 states restore completely", t => {
    const { db, store, reader, coordinator, seed } = fixture(t);
    seed(501);
    coordinator.observeCurrent();
    db.exec("DELETE FROM chat_recoverable_message_join");
    const candidateRead = t.mock.method(store, "deletedCandidates");
    const prepare = t.mock.method(db, "prepare");
    const restored = coordinator.observeCurrent();
    assert.equal(restored.length, 501);
    assert.equal(
        restored.every(row => row.kind === "restored"),
        true
    );
    assert.equal(candidateRead.mock.callCount(), 3);
    const sql = prepare.mock.calls.map(call => String(call.arguments[0])).filter(value => value.includes("guid IN"));
    assert.equal(sql.length, 3);
    assert.equal(
        sql.every(value => (value.match(/\?/g) ?? []).length <= 250),
        true
    );
    assert.equal(reader.available, true);
});

test("source identity changing during observation aborts before any transition commits", t => {
    const { reader, store, seed } = fixture(t);
    seed();
    let read = 0;
    const coordinator = new MessageStateCoordinator(reader, store, () =>
        ++read === 1 ? "first-source" : "replaced-source"
    );
    assert.throws(() => coordinator.observeCurrent(), unavailable);
    assert.equal(store.authority().head, "0");
});

test("provider replacement prevents old source state from producing restorations", t => {
    const { db, store, coordinator, seed, setIdentity } = fixture(t);
    seed();
    coordinator.observeCurrent();
    const before = store.authority();
    db.exec("DELETE FROM chat_recoverable_message_join");
    setIdentity("replacement-source");
    assert.deepEqual(coordinator.observeCurrent(), []);
    assert.notEqual(store.authority().providerEpoch, before.providerEpoch);
    assert.equal(store.authority().head, "0");
});

test("restore proofs cannot mix source versions across an external WAL commit", t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-state-proof-"));
    const { db, store, reader, coordinator, seed } = fixture(t, path.join(directory, "source.db"));
    const writer = new Database(path.join(directory, "source.db"));
    t.after(() => {
        writer.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    seed();
    coordinator.observeCurrent();
    db.exec("DELETE FROM chat_recoverable_message_join; DELETE FROM chat_message_join");
    let mutated = false;
    const proof = reader.readObservation(after => {
        if (!mutated) {
            writer.exec("INSERT INTO chat_message_join VALUES(1,1)");
            mutated = true;
        }
        return store.deletedCandidates(after);
    });
    assert.deepEqual(
        proof.restored,
        [],
        "the active join inserted after the source snapshot cannot leak into its proof"
    );
    assert.equal(reader.readObservation(after => store.deletedCandidates(after)).restored.length, 1);
});

test("failed ledger transaction never reaches the publication callback", t => {
    const { ledger, store, coordinator, seed, published } = fixture(t);
    seed();
    ledger.exec(
        "CREATE TRIGGER reject_transition BEFORE INSERT ON message_state_events BEGIN SELECT RAISE(ABORT,'synthetic transition failure'); END"
    );
    assert.throws(() => coordinator.observeCurrent(), /synthetic transition failure/);
    assert.deepEqual(published, []);
    assert.equal(store.authority().head, "0");
    ledger.exec("DROP TRIGGER reject_transition");
    assert.equal(coordinator.observeCurrent().length, 1);
    assert.equal(published.length, 1);
});

test("presence names each GUID active in its one chat, absent, or ambiguous", t => {
    const { db, reader } = fixture(t);
    db.exec(`INSERT INTO message VALUES(1,'active'),(2,'recently-deleted'),(3,'twin'),(4,'twin'),
            (5,'two-chats'),(6,'no-chat');
        INSERT INTO chat_message_join VALUES(1,1),(1,2),(1,3),(1,4),(1,5),(2,5);
        INSERT INTO chat_recoverable_message_join VALUES(1,2,1);`);
    assert.deepEqual(
        reader.readPresence(["active", "recently-deleted", "twin", "two-chats", "no-chat", "never-existed"]),
        [
            { guid: "active", state: "active", chatGuid: "chat" },
            { guid: "recently-deleted", state: "absent" },
            { guid: "twin", state: "ambiguous" },
            { guid: "two-chats", state: "ambiguous" },
            { guid: "no-chat", state: "absent" },
            { guid: "never-existed", state: "absent" }
        ]
    );
});

test("presence answers every GUID across bind-limited statements", t => {
    const { db, reader } = fixture(t);
    const guids = Array.from({ length: 300 }, (_, index) => `bulk-${String(index).padStart(3, "0")}`);
    const insert = db.prepare("INSERT INTO message VALUES(?,?)");
    const join = db.prepare("INSERT INTO chat_message_join VALUES(1,?)");
    guids.forEach((guid, index) => {
        if (index % 2 === 0) {
            insert.run(index + 1, guid);
            join.run(index + 1);
        }
    });
    const results = reader.readPresence(guids);
    assert.equal(results.length, 300);
    assert.deepEqual(results[0], { guid: "bulk-000", state: "active", chatGuid: "chat" });
    assert.deepEqual(results[299], { guid: "bulk-299", state: "absent" });
    assert.equal(results.filter(row => row.state === "active").length, 150);
});

test("presence fails closed when the source database is unavailable", t => {
    const { db, reader } = fixture(t);
    db.close();
    assert.throws(() => reader.readPresence(["active"]), unavailable);
});
