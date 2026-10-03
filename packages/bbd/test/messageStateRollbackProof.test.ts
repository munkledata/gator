import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { migrateApplicationDatabase } from "../src/data/config-db/applicationDatabaseMigrations";
import { MessageStateError, MessageStateStore } from "../src/data/config-db/MessageStateStore";
import { decodeMessageStateCursor, encodeMessageStateCursor } from "../src/api/messageStateCursor";
import type { MessageStateWitnessAnchor } from "../src/recovery/MessageStateWitness";

const OWNER = "synthetic-owner";
const SOURCE = "synthetic-source";
const repair = (error: unknown) =>
    error instanceof MessageStateError && error.status === 409 && error.type === "repair_required";
const unavailable = (error: unknown) => error instanceof MessageStateError && error.status === 503;

function open(t: TestContext, bytes?: Buffer, initialWitness: MessageStateWitnessAnchor | null = null) {
    const db = bytes ? new Database(bytes) : new Database(":memory:");
    migrateApplicationDatabase(db);
    let anchor = initialWitness;
    let fail = false;
    let writes = 0;
    const witness = {
        read: () => anchor,
        commit(value: MessageStateWitnessAnchor) {
            writes++;
            if (fail) throw new Error("synthetic witness failure");
            anchor = { ...value };
        }
    };
    const store = new MessageStateStore({ sqlite: db }, { witness });
    store.bindProvider(SOURCE);
    const add = (first: number, last = first) =>
        store.observe(store.authority().providerEpoch, {
            deleted: Array.from({ length: last - first + 1 }, (_, index) => ({
                guid: `message-${first + index}`,
                chatGuid: "chat",
                deleteDate: BigInt(first + index)
            })),
            restored: []
        });
    t.after(() => db.close());
    return {
        db,
        store,
        add,
        witness,
        setFailure: (value: boolean) => {
            fail = value;
        },
        writes: () => writes
    };
}

function copiedRollback(t: TestContext, snapshotAt: number, liveAt: number, page = false) {
    const original = open(t);
    original.add(1, snapshotAt);
    const commonCursor = original.store.checkpointAtHead(OWNER);
    const bytes = original.db.serialize();
    const witness = original.witness.read();
    original.add(snapshotAt + 1, liveAt);
    const proof = page ? original.store.readPage(OWNER, null).cursor : original.store.checkpointAtHead(OWNER);
    const restored = open(t, bytes, witness);
    assert.equal(
        restored.store.authority().ledgerEpoch,
        original.store.authority().ledgerEpoch,
        "copying both database and witness hides the rollback from startup alone"
    );
    return { original, restored, proof, commonCursor };
}

function assertRotated(restored: ReturnType<typeof open>, before: ReturnType<MessageStateStore["authority"]>) {
    const after = restored.store.authority();
    assert.notEqual(after.ledgerEpoch, before.ledgerEpoch);
    assert.equal(after.providerEpoch, before.providerEpoch);
    assert.equal(after.head, "0");
    assert.equal(restored.db.prepare("SELECT COUNT(*) FROM message_state_events").pluck().get(), 0);
    assert.equal(restored.db.prepare("SELECT COUNT(*) FROM message_state_current").pluck().get(), 0);
    assert.equal(restored.witness.read()?.ledgerEpoch, after.ledgerEpoch);
    const restarted = new MessageStateStore({ sqlite: restored.db }, { witness: restored.witness });
    assert.deepEqual(restarted.bindProvider(SOURCE), after, "the 409 did not roll back its reset transaction");
}

test("a valid future sequence durably rotates the global ledger before returning repair_required", t => {
    const { restored, proof, commonCursor } = copiedRollback(t, 2, 3);
    const before = restored.store.authority();
    assert.throws(() => restored.store.readPage(OWNER, proof), repair);
    assertRotated(restored, before);
    const writes = restored.writes();
    assert.throws(() => restored.store.readPage(OWNER, commonCursor), repair);
    assert.equal(restored.writes(), writes, "all other clients must repair, without repeatedly rotating stale epochs");
});

test("a valid future fixed boundary proves rollback even while the applied sequence exists", t => {
    const { restored, proof } = copiedRollback(t, 500, 501, true);
    const before = restored.store.authority();
    assert.throws(() => restored.store.readPage(OWNER, proof), repair);
    assertRotated(restored, before);
});

test("a differing retained applied anchor proves a divergent refilled history", t => {
    const { restored, proof } = copiedRollback(t, 2, 3);
    restored.add(3);
    const before = restored.store.authority();
    assert.throws(() => restored.store.readPage(OWNER, proof), repair);
    assertRotated(restored, before);
});

test("a differing retained boundary proves divergence even when the applied anchor still matches", t => {
    const { restored, proof } = copiedRollback(t, 500, 501, true);
    restored.add(501);
    const before = restored.store.authority();
    assert.throws(() => restored.store.readPage(OWNER, proof), repair);
    assertRotated(restored, before);
});

test("a pruned applied position does not erase independent proof of a future boundary", t => {
    const { restored, proof } = copiedRollback(t, 800, 1001, true);
    restored.store.pruneThrough(700n);
    restored.store.pruneThrough(700n);
    const before = restored.store.authority();
    assert.equal(before.prunedThrough, "700");
    assert.throws(() => restored.store.readPage(OWNER, proof), repair);
    assertRotated(restored, before);
});

test("invalid MAC and wrong-owner forward cursors cannot rotate global authority", t => {
    const { restored, proof } = copiedRollback(t, 2, 3);
    const before = restored.store.authority();
    const writes = restored.writes();
    const forged = proof.slice(0, -1) + (proof.endsWith("a") ? "b" : "a");
    assert.throws(() => restored.store.readPage(OWNER, forged), repair);
    assert.throws(() => restored.store.readPage("other-owner", proof), repair);
    assert.deepEqual(restored.store.authority(), before);
    assert.equal(restored.writes(), writes);
});

test("even correctly signed obsolete epochs cannot rotate current authority", t => {
    const { restored, proof } = copiedRollback(t, 2, 3);
    const key = restored.db.prepare("SELECT cursor_key FROM message_state_authority").pluck().get() as string;
    const parsed = decodeMessageStateCursor(OWNER, proof, key)!;
    const before = restored.store.authority();
    const writes = restored.writes();
    for (const field of ["ledgerEpoch", "providerEpoch"] as const) {
        const obsolete = encodeMessageStateCursor(
            OWNER,
            { ...parsed, [field]: "00000000-0000-4000-8000-000000000001" },
            key
        );
        assert.throws(() => restored.store.readPage(OWNER, obsolete), repair);
    }
    assert.deepEqual(restored.store.authority(), before);
    assert.equal(restored.writes(), writes);
});

test("retention expiry alone remains read-only and does not infer divergent missing anchors", t => {
    const runtime = open(t);
    runtime.add(1);
    const old = runtime.store.checkpointAtHead(OWNER);
    runtime.add(2, 3);
    runtime.store.pruneThrough(3n);
    const before = runtime.store.authority();
    const writes = runtime.writes();
    assert.throws(() => runtime.store.readPage(OWNER, old), repair);
    assert.deepEqual(runtime.store.authority(), before);
    assert.equal(runtime.writes(), writes);
});

test("missing or corrupt retained data is unavailable rather than invented rollback proof", t => {
    for (const mode of ["missing", "corrupt"] as const) {
        const { restored, commonCursor } = copiedRollback(t, 2, 3);
        const before = restored.store.authority();
        const writes = restored.writes();
        if (mode === "missing") restored.db.exec("DELETE FROM message_state_events WHERE sequence=2");
        else restored.db.exec("UPDATE message_state_events SET guid='corrupt' WHERE sequence=2");
        assert.throws(() => restored.store.readPage(OWNER, commonCursor), unavailable);
        assert.deepEqual(restored.store.authority(), before);
        assert.equal(restored.writes(), writes);
    }
});

test("a failed rotation witness write quarantines the committed reset instead of publishing recovery", t => {
    const { restored, proof } = copiedRollback(t, 2, 3);
    const before = restored.store.authority();
    restored.setFailure(true);
    assert.throws(() => restored.store.readPage(OWNER, proof), unavailable);
    assert.notEqual(
        restored.db.prepare("SELECT ledger_epoch FROM message_state_authority").pluck().get(),
        before.ledgerEpoch
    );
    assert.equal(restored.db.prepare("SELECT head FROM message_state_authority").pluck().get(), 0);
    assert.equal(restored.witness.read()?.ledgerEpoch, before.ledgerEpoch);
    restored.setFailure(false);
    assert.throws(() => restored.store.authority(), unavailable);
    assert.throws(() => restored.store.readPage(OWNER, null), unavailable);
    const restarted = new MessageStateStore({ sqlite: restored.db }, { witness: restored.witness });
    const after = restarted.bindProvider(SOURCE);
    assert.notEqual(after.ledgerEpoch, before.ledgerEpoch);
    assert.equal(after.providerEpoch, before.providerEpoch);
});

test("failure inside the reset transaction preserves the old authority and witness", t => {
    const { restored, proof } = copiedRollback(t, 2, 3);
    const before = restored.store.authority();
    const writes = restored.writes();
    restored.db.exec(
        "CREATE TRIGGER reject_reset BEFORE DELETE ON message_state_events BEGIN SELECT RAISE(ABORT,'synthetic reset failure'); END"
    );
    assert.throws(() => restored.store.readPage(OWNER, proof), /synthetic reset failure/);
    assert.deepEqual(restored.store.authority(), before);
    assert.equal(restored.writes(), writes);
    restored.db.exec("DROP TRIGGER reject_reset");
    assert.throws(() => restored.store.readPage(OWNER, proof), repair);
    assertRotated(restored, before);
});

test("a compatible common-prefix cursor cannot detect copying both database and witness", t => {
    const { restored, commonCursor } = copiedRollback(t, 2, 3);
    const before = restored.store.authority();
    const writes = restored.writes();
    assert.deepEqual(restored.store.readPage(OWNER, commonCursor).events, []);
    assert.deepEqual(restored.store.authority(), before);
    assert.equal(restored.writes(), writes, "known restores must still discard the copied witness explicitly");
});
