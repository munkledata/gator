import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DeletionObservationCoordinator } from "../src/data/imessage/DeletionObservationCoordinator";
import { DeletedMessageReader } from "../src/data/imessage/DeletedMessageReader";
import { DeletionObservationStore } from "../src/data/config-db/DeletionObservationStore";
import { migrateApplicationDatabase } from "../src/data/config-db/applicationDatabaseMigrations";
import { INITIAL_CURSOR } from "../src/data/imessage/cursor";

function fixture(t: { after: (run: () => void) => void }, count = 6) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-observation-coordinator-"));
    const db = new Database(path.join(directory, "source.db"));
    const ledgerDb = new Database(path.join(directory, "ledger.db"));
    db.pragma("journal_mode = WAL");
    db.exec(`CREATE TABLE message(ROWID INTEGER PRIMARY KEY, guid TEXT);
        CREATE TABLE chat(ROWID INTEGER PRIMARY KEY, guid TEXT);
        CREATE TABLE chat_recoverable_message_join(chat_id INTEGER, message_id INTEGER, delete_date INTEGER);
        INSERT INTO chat VALUES(1, 'chat');`);
    for (let id = 1; id <= count; id++) {
        db.prepare("INSERT INTO message VALUES(?, ?)").run(id, `message-${id}`);
        db.prepare("INSERT INTO chat_recoverable_message_join VALUES(1, ?, ?)").run(id, BigInt(id));
    }
    migrateApplicationDatabase(ledgerDb);
    const reader = new DeletedMessageReader(db);
    const store = new DeletionObservationStore({ sqlite: ledgerDb });
    const coordinator = new DeletionObservationCoordinator(reader, store);
    t.after(() => {
        db.close();
        ledgerDb.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return { db, ledgerDb, reader, store, coordinator, directory };
}

test("polling, repair preparation, and fixed-boundary pages coalesce unchanged observations", t => {
    const { reader, coordinator, store } = fixture(t, 1200);
    const scan = t.mock.method(reader, "readCurrentExact");
    const observation = t.mock.method(store, "observe");
    const first = coordinator.readPage(null, 500);
    const second = coordinator.readPage(first.checkpoint, 500);
    coordinator.observeCurrent(); // Repair establishment uses the same owner.
    const last = coordinator.readPage(second.checkpoint, 500);
    assert.equal(last.rows.length, 200);
    assert.equal(last.hasMore, false);
    assert.deepEqual(coordinator.readSince({ ...INITIAL_CURSOR, maxDeleteDate: 1200 }), {
        rows: [],
        maxDeleteDate: 1200
    });
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(observation.mock.callCount(), 1);
});

test("tail reads retain late and equal-date arrivals and observe again after source writes", t => {
    const { db, coordinator, reader } = fixture(t);
    const first = coordinator.readPage(null, 2);
    db.exec("INSERT INTO message VALUES(7, 'late'); INSERT INTO chat_recoverable_message_join VALUES(1,7,1)");
    const second = coordinator.readPage(first.checkpoint, 2);
    assert.equal(second.checkpoint.historyBoundary, first.checkpoint.historyBoundary);
    const scan = t.mock.method(reader, "readCurrentExact");
    const terminal = coordinator.readPage(second.checkpoint, 2);
    assert.equal(scan.mock.callCount(), 1, "terminal checkpoint captures arrivals during the crawl");
    const tail = coordinator.readPage(terminal.checkpoint, 2);
    assert.deepEqual(
        tail.rows.map(row => row.guid),
        ["late"]
    );
    assert.equal(scan.mock.callCount(), 1, "tail reuses the successfully persisted terminal observation");
    db.exec("DELETE FROM chat_recoverable_message_join WHERE message_id=7");
    coordinator.observeCurrent();
    assert.equal(
        coordinator.readPage(null, 20).rows.some(row => row.guid === "late"),
        true,
        "source disappearance never erases history"
    );
});

test("failed observation is retried, source disappearance fails establishment, and restart replays", t => {
    const { db, reader, store, coordinator, ledgerDb } = fixture(t);
    const observe = t.mock.method(store, "observe", () => {
        throw new Error("fixture persistence failed");
    });
    assert.throws(() => coordinator.readPage(null, 2), /fixture persistence failed/);
    assert.equal(store.readAuthority().head, 0n);
    observe.mock.restore();
    const first = coordinator.readPage(null, 2);
    const restarted = new DeletionObservationStore({ sqlite: ledgerDb });
    restarted.startRuntimeEpoch();
    const replay = new DeletionObservationCoordinator(reader, restarted).readPage(first.checkpoint, 20);
    assert.equal(replay.rows.length, 6);
    assert.notEqual(replay.checkpoint.epoch, first.checkpoint.epoch);
    db.exec("DROP TABLE chat_recoverable_message_join");
    assert.throws(() => coordinator.readPage(null, 20), /no such table/);
    assert.equal(restarted.readAuthority().head, 6n);
});

test("external source commits and ledger authority changes invalidate the cached observation", t => {
    const { coordinator, reader, store, ledgerDb, directory } = fixture(t);
    coordinator.observeCurrent();
    const writer = new Database(path.join(directory, "source.db"));
    const externalLedger = new Database(path.join(directory, "ledger.db"));
    t.after(() => {
        writer.close();
        externalLedger.close();
    });
    const scan = t.mock.method(reader, "readCurrentExact");
    writer.exec("INSERT INTO message VALUES(7, 'external'); INSERT INTO chat_recoverable_message_join VALUES(1,7,1)");
    coordinator.observeCurrent();
    assert.equal(store.readAuthority().head, 7n);
    // Repair a corrupt retained payload even when head and epoch did not change.
    externalLedger.exec("UPDATE deletion_observations SET message_guid = 'corrupt' WHERE sequence=1");
    coordinator.observeCurrent();
    assert.equal(
        store.readPage(null, 20).rows.some(row => row.guid === "corrupt"),
        false
    );
    ledgerDb.exec("DELETE FROM deletion_observation_state");
    coordinator.observeCurrent();
    assert.equal(scan.mock.callCount(), 3);
});

test("failure in a later observation batch rolls back every batch and retries the whole snapshot", t => {
    const { coordinator, ledgerDb, store } = fixture(t, 600);
    ledgerDb.exec(`CREATE TRIGGER fail_second_batch BEFORE INSERT ON deletion_observations
        WHEN NEW.message_guid = 'message-501' BEGIN SELECT RAISE(ABORT, 'fixture interrupted batch'); END`);
    assert.throws(() => coordinator.readPage(null, 500), /fixture interrupted batch/);
    assert.equal(store.readAuthority().head, 0n, "no partially persisted source can authorize a cursor");
    ledgerDb.exec("DROP TRIGGER fail_second_batch");
    const first = coordinator.readPage(null, 500);
    const second = coordinator.readPage(first.checkpoint, 500);
    assert.equal(first.rows.length + second.rows.length, 600);
    assert.equal(second.checkpoint.sequence, 600n, "retry allocates each observation once");
});
