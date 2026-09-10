import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApplicationDatabase } from "../src/data/config-db/ApplicationDatabase";
import {
    DeletionObservationStore,
    type DeletionObservationCheckpoint,
    type DeletionObservationInput
} from "../src/data/config-db/DeletionObservationStore";

const EPOCH_A = "00000000-0000-4000-8000-000000000001";
const EPOCH_B = "00000000-0000-4000-8000-000000000002";

function setEpoch(database: ApplicationDatabase, epoch: string): void {
    database.sqlite.prepare("UPDATE deletion_observation_state SET epoch = ? WHERE singleton = 1").run(epoch);
}

function withDatabase(run: (database: ApplicationDatabase, dbPath: string) => void): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-deletion-observations-"));
    const dbPath = path.join(directory, "config.db");
    const database = new ApplicationDatabase(dbPath);
    try {
        run(database, dbPath);
    } finally {
        database.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

test("deletion observations deduplicate, retain exact integers, and replay after runtime restart", () => {
    withDatabase((database, dbPath) => {
        setEpoch(database, EPOCH_A);
        const source: DeletionObservationInput[] = [
            { guid: "m1", chatGuid: "c1", deleteDate: 9_007_199_254_740_993n },
            { guid: "m2", chatGuid: null, deleteDate: 9_007_199_254_740_994n }
        ];
        const store = new DeletionObservationStore(database.connection, { now: () => 1234 });

        const first = store.observeAndReadPage(source, null, 1);
        assert.deepEqual(first.rows, [{ ...source[0]!, sequence: 1n }]);
        assert.equal(first.hasMore, true);
        assert.deepEqual(first.checkpoint, {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 2n,
            sequence: 1n
        });

        const second = store.observeAndReadPage(source, first.checkpoint, 1);
        assert.deepEqual(second.rows, [{ ...source[1]!, sequence: 2n }]);
        assert.equal(second.hasMore, false);
        const terminal = store.observeAndReadPage(source, second.checkpoint, 1);
        assert.deepEqual(terminal.rows, []);
        assert.deepEqual(terminal.checkpoint, second.checkpoint);
        assert.equal(
            database.sqlite.prepare("SELECT COUNT(*) FROM deletion_observations").pluck().get(),
            2,
            "re-observing the same snapshot allocates no sequence"
        );
        assert.deepEqual(store.readAuthority(), { epoch: EPOCH_A, head: 2n });

        database.close();
        const reopened = new ApplicationDatabase(dbPath);
        try {
            const resumed = new DeletionObservationStore(reopened.connection, {
                now: () => 5678,
                createEpoch: () => EPOCH_B
            });
            resumed.startRuntimeEpoch();
            const lateOlder = { guid: "m0", chatGuid: "c1", deleteDate: 1n };
            const page = resumed.observeAndReadPage([...source, lateOlder], terminal.checkpoint, 10);
            assert.deepEqual(page.rows, [
                { ...source[0]!, sequence: 1n },
                { ...source[1]!, sequence: 2n },
                { ...lateOlder, sequence: 3n }
            ]);
            assert.deepEqual(page.checkpoint, {
                epoch: EPOCH_B,
                historyAfterDeleteDate: null,
                historyBoundary: 3n,
                sequence: 3n
            });
            assert.equal(page.hasMore, false);
            assert.deepEqual(
                reopened.sqlite
                    .prepare(
                        "SELECT sequence, delete_date AS deleteDate, observed_at AS observedAt " +
                            "FROM deletion_observations ORDER BY sequence"
                    )
                    .safeIntegers()
                    .all(),
                [
                    { sequence: 1n, deleteDate: source[0]!.deleteDate, observedAt: 1234n },
                    { sequence: 2n, deleteDate: source[1]!.deleteDate, observedAt: 1234n },
                    { sequence: 3n, deleteDate: 1n, observedAt: 5678n }
                ]
            );
        } finally {
            reopened.close();
        }
    });
});

test("new streams replay retained history while stale or forged-ahead cursors reset only themselves", () => {
    withDatabase(database => {
        setEpoch(database, EPOCH_A);
        const source: DeletionObservationInput[] = [
            { guid: "old", chatGuid: null, deleteDate: 100n },
            { guid: "newer", chatGuid: "c1", deleteDate: 200n }
        ];
        const store = new DeletionObservationStore(database.connection, {
            now: () => 1234,
            createEpoch: () => EPOCH_B
        });
        const initial = store.observeAndReadPage(source, null, 10);
        assert.deepEqual(
            initial.rows.map(row => row.guid),
            ["old", "newer"],
            "a fresh stream cannot trust a date watermark to distinguish old from late"
        );
        assert.deepEqual(initial.checkpoint, {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 2n,
            sequence: 2n
        });

        const lateOlder = { guid: "late-older", chatGuid: "c1", deleteDate: 50n };
        const tail = store.observeAndReadPage([...source, lateOlder], initial.checkpoint, 10);
        assert.deepEqual(
            tail.rows.map(row => row.guid),
            ["late-older"]
        );
        assert.equal(tail.rows[0]!.sequence, 3n);

        database.sqlite.prepare("DELETE FROM deletion_observation_state").run();
        const repaired = store.observeAndReadPage([...source, lateOlder], tail.checkpoint, 10);
        assert.equal(repaired.checkpoint.epoch, EPOCH_B);
        assert.deepEqual(
            repaired.rows.map(row => row.guid),
            ["old", "newer", "late-older"],
            "a new epoch replays retained history instead of interpreting the old sequence"
        );

        const ahead: DeletionObservationCheckpoint = {
            ...repaired.checkpoint,
            sequence: 100n
        };
        const resetAhead = store.observeAndReadPage([...source, lateOlder], ahead, 10);
        assert.equal(resetAhead.checkpoint.epoch, EPOCH_B);
        assert.deepEqual(
            resetAhead.rows.map(row => row.guid),
            ["old", "newer", "late-older"]
        );

        const afterAttack = { guid: "after-attack", chatGuid: null, deleteDate: 300n };
        const unaffectedPeer = store.observeAndReadPage([...source, lateOlder, afterAttack], repaired.checkpoint, 10);
        assert.equal(unaffectedPeer.checkpoint.epoch, EPOCH_B);
        assert.deepEqual(
            unaffectedPeer.rows.map(row => row.guid),
            ["after-attack"],
            "an ahead cursor cannot rotate the shared epoch or reset another client"
        );
    });
});

test("background observations survive source removal before the first client page", () => {
    withDatabase(database => {
        setEpoch(database, EPOCH_A);
        const observed = { guid: "offline-delete", chatGuid: "c1", deleteDate: 123n };
        const store = new DeletionObservationStore(database.connection, { now: () => 1234 });

        store.observe([observed]);
        const page = store.observeAndReadPage([], null, 10);

        assert.deepEqual(page.rows, [{ ...observed, sequence: 1n }]);
        assert.equal(page.hasMore, false);
    });
});

test("a page stream finishes at its fixed history boundary before advancing to new observations", () => {
    withDatabase(database => {
        setEpoch(database, EPOCH_A);
        const firstTwo: DeletionObservationInput[] = [
            { guid: "m1", chatGuid: null, deleteDate: 1n },
            { guid: "m2", chatGuid: null, deleteDate: 2n }
        ];
        const store = new DeletionObservationStore(database.connection, { now: () => 1234 });

        const first = store.observeAndReadPage(firstTwo, null, 1);
        assert.deepEqual(first.rows.map(row => row.guid), ["m1"]);
        assert.deepEqual(first.checkpoint, {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 2n,
            sequence: 1n
        });

        const third = { guid: "m3", chatGuid: null, deleteDate: 3n };
        const bounded = store.observeAndReadPage([...firstTwo, third], first.checkpoint, 1);
        assert.deepEqual(bounded.rows.map(row => row.guid), ["m2"]);
        assert.equal(bounded.hasMore, false, "a new tail row cannot prolong the established page stream");
        assert.deepEqual(bounded.checkpoint, {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 2n,
            sequence: 2n
        });

        const tail = store.observeAndReadPage([...firstTwo, third], bounded.checkpoint, 1);
        assert.deepEqual(tail.rows.map(row => row.guid), ["m3"]);
        assert.deepEqual(tail.checkpoint, {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 3n,
            sequence: 3n
        });

        const fourth = { guid: "m4", chatGuid: null, deleteDate: 4n };
        const impossibleAhead = store.observeAndReadPage(
            [...firstTwo, third, fourth],
            { ...tail.checkpoint, historyBoundary: 2n },
            1
        );
        assert.deepEqual(
            impossibleAhead.rows.map(row => row.guid),
            ["m1"],
            "a sequence beyond its claimed boundary safely replays instead of skipping history"
        );
        assert.equal(impossibleAhead.hasMore, true);
        assert.deepEqual(impossibleAhead.checkpoint, {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 4n,
            sequence: 1n
        });
    });
});

test("stored identity corruption is re-appended from source and otherwise fails closed", () => {
    withDatabase(database => {
        setEpoch(database, EPOCH_A);
        const identity = JSON.stringify(["real-guid", "real-chat", "123"]);
        database.sqlite
            .prepare(
                `INSERT INTO deletion_observations
                    (identity, message_guid, chat_guid, delete_date, observed_at)
                 VALUES (?, 'decoy-guid', 'decoy-chat', 999, 1)`
            )
            .run(identity);
        const store = new DeletionObservationStore(database.connection, { now: () => 1234 });
        const alreadyPastPoison: DeletionObservationCheckpoint = {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 1n,
            sequence: 1n
        };
        const legitimate = { guid: "real-guid", chatGuid: "real-chat", deleteDate: 123n };

        const repaired = store.observeAndReadPage([legitimate], alreadyPastPoison, 10);

        assert.deepEqual(repaired.rows, [{ ...legitimate, sequence: 2n }]);
        assert.deepEqual(repaired.checkpoint, {
            epoch: EPOCH_A,
            historyAfterDeleteDate: null,
            historyBoundary: 2n,
            sequence: 2n
        });
        assert.equal(repaired.hasMore, false);
    });

    withDatabase(database => {
        setEpoch(database, EPOCH_A);
        database.sqlite
            .prepare(
                `INSERT INTO deletion_observations
                    (identity, message_guid, chat_guid, delete_date, observed_at)
                 VALUES (?, 'decoy-guid', 'decoy-chat', 999, 1)`
            )
            .run(JSON.stringify(["unseen-real-guid", null, "123"]));
        const store = new DeletionObservationStore(database.connection, { now: () => 1234 });

        assert.throws(
            () => store.observeAndReadPage([], null, 10),
            /deletion observation storage is invalid/,
            "a poison row without a current-source correction is never emitted"
        );
    });
});

test("startup rotates before background refill can reuse restored sequence numbers", () => {
    withDatabase(database => {
        setEpoch(database, EPOCH_A);
        const original: DeletionObservationInput[] = [
            { guid: "original-1", chatGuid: null, deleteDate: 1n },
            { guid: "original-2", chatGuid: null, deleteDate: 2n },
            { guid: "original-3", chatGuid: null, deleteDate: 3n }
        ];
        const initialStore = new DeletionObservationStore(database.connection, { now: () => 1 });
        const initial = initialStore.observeAndReadPage(original, null, 10);
        assert.equal(initial.checkpoint.sequence, 3n);

        database.sqlite.prepare("DELETE FROM deletion_observations WHERE sequence > 1").run();
        database.sqlite.prepare("UPDATE sqlite_sequence SET seq = 1 WHERE name = 'deletion_observations'").run();
        const refilled: DeletionObservationInput[] = [
            original[0]!,
            { guid: "replacement-2", chatGuid: null, deleteDate: 20n },
            { guid: "replacement-3", chatGuid: null, deleteDate: 30n },
            { guid: "replacement-4", chatGuid: null, deleteDate: 40n }
        ];
        const restoredStore = new DeletionObservationStore(database.connection, {
            now: () => 2,
            createEpoch: () => EPOCH_B
        });
        restoredStore.startRuntimeEpoch();
        restoredStore.observe(refilled);

        const replay = restoredStore.observeAndReadPage([], initial.checkpoint, 10);

        assert.equal(replay.checkpoint.epoch, EPOCH_B);
        assert.deepEqual(
            replay.rows.map(row => row.guid),
            ["original-1", "replacement-2", "replacement-3", "replacement-4"]
        );
        assert.deepEqual(
            replay.rows.map(row => row.sequence),
            [1n, 2n, 3n, 4n]
        );
    });
});
