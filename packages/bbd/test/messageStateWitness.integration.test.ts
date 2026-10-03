import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";
import { MessageStateStore, MessageStateError } from "../src/data/config-db/MessageStateStore";
import { MessageStateWitness } from "../src/recovery/MessageStateWitness";

const OWNER = "synthetic-credential:synthetic-device";
const SOURCE = "synthetic-source-inode-and-creation-identity";

function deletedRange(first: number, last: number) {
    return Array.from({ length: last - first + 1 }, (_, index) => ({
        guid: `message-${first + index}`, chatGuid: "iMessage;-;synthetic-chat", deleteDate: BigInt(first + index)
    }));
}

function errorWith(status: number, type: string): (error: unknown) => boolean {
    return error => error instanceof MessageStateError && error.status === status && error.type === type;
}

test("independent witness detects database rollback beyond a client's compatible common-prefix cursor", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-witness-rollback-"));
    const dbPath = path.join(root, "config.db");
    const witnessPath = path.join(root, "independent", "anchor.json");
    const backup = path.join(root, "stopped-config-at-40.db");
    let app = new TestApplicationDatabase(dbPath);
    try {
        let store = new MessageStateStore(app.connection, { witness: new MessageStateWitness(witnessPath) });
        const original = store.bindProvider(SOURCE);
        store.observe(original.providerEpoch, { deleted: deletedRange(1, 30), restored: [] });
        const cursorAt30 = store.checkpointAtHead(OWNER);
        store.observe(original.providerEpoch, { deleted: deletedRange(31, 40), restored: [] });
        app.close();
        assert.ok(!fs.existsSync(`${dbPath}-wal`) || fs.statSync(`${dbPath}-wal`).size === 0);
        fs.copyFileSync(dbPath, backup);

        app = new TestApplicationDatabase(dbPath);
        store = new MessageStateStore(app.connection, { witness: new MessageStateWitness(witnessPath) });
        assert.equal(store.bindProvider(SOURCE).ledgerEpoch, original.ledgerEpoch, "normal restart preserves authority");
        store.observe(original.providerEpoch, { deleted: deletedRange(41, 60), restored: [] });
        assert.equal(new MessageStateWitness(witnessPath).read()?.head, "60");
        app.close();

        // Only the stopped database is restored. The independent witness is deliberately omitted,
        // and the expired source deletion at60 is never re-observed to manufacture a recovery.
        fs.copyFileSync(backup, dbPath);
        app = new TestApplicationDatabase(dbPath);
        assert.equal(app.connection.sqlite.prepare("SELECT head FROM message_state_authority").pluck().get(), 40);
        store = new MessageStateStore(app.connection, { witness: new MessageStateWitness(witnessPath) });
        const repaired = store.bindProvider(SOURCE);
        assert.notEqual(repaired.ledgerEpoch, original.ledgerEpoch);
        assert.equal(repaired.providerEpoch, original.providerEpoch, "database restore does not invent a provider replacement");
        assert.equal(repaired.head, "0");
        assert.throws(() => store.readPage(OWNER, cursorAt30), errorWith(409, "repair_required"));
        assert.equal(new MessageStateWitness(witnessPath).read()?.ledgerEpoch, repaired.ledgerEpoch);

        app.close();
        app = new TestApplicationDatabase(dbPath);
        const restarted = new MessageStateStore(app.connection, { witness: new MessageStateWitness(witnessPath) });
        assert.deepEqual(restarted.bindProvider(SOURCE), repaired, "durably recorded replacement survives another restart");
    } finally { app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("missing or behind witness never silently adopts an established database head", () => {
    for (const mode of ["missing", "behind"] as const) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-witness-crash-"));
        const dbPath = path.join(root, "config.db");
        const witnessPath = path.join(root, "independent", "anchor.json");
        let app = new TestApplicationDatabase(dbPath);
        try {
            const witness = new MessageStateWitness(witnessPath);
            const store = new MessageStateStore(app.connection, { witness });
            const original = store.bindProvider(SOURCE);
            const before = fs.readFileSync(witnessPath);
            store.observe(original.providerEpoch, { deleted: deletedRange(1, 1), restored: [] });
            const cursor = store.checkpointAtHead(OWNER);
            app.close();
            if (mode === "missing") fs.unlinkSync(witnessPath);
            else fs.writeFileSync(witnessPath, before);
            app = new TestApplicationDatabase(dbPath);
            const restarted = new MessageStateStore(app.connection, { witness: new MessageStateWitness(witnessPath) });
            assert.notEqual(restarted.bindProvider(SOURCE).ledgerEpoch, original.ledgerEpoch, mode);
            assert.throws(() => restarted.readPage(OWNER, cursor), errorWith(409, "repair_required"));
        } finally { app.close(); fs.rmSync(root, { recursive: true, force: true }); }
    }
});

test("a failed witness save after SQL commit prevents publication and quarantines the instance", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-witness-failure-"));
    const dbPath = path.join(root, "config.db");
    const witnessPath = path.join(root, "independent", "anchor.json");
    let app = new TestApplicationDatabase(dbPath);
    try {
        const witness = new MessageStateWitness(witnessPath);
        let fail = false;
        const store = new MessageStateStore(app.connection, { witness: {
            read: () => witness.read(),
            commit: anchor => { if (fail) throw new Error("synthetic disk write failure"); witness.commit(anchor); }
        } });
        const original = store.bindProvider(SOURCE);
        const cursor = store.checkpointAtHead(OWNER);
        fail = true;
        let returnedEvents = 0;
        assert.throws(() => {
            returnedEvents += store.observe(original.providerEpoch, { deleted: deletedRange(1, 1), restored: [] }).length;
        }, errorWith(503, "message_state_unavailable"));
        assert.equal(returnedEvents, 0, "the caller receives no committed event to publish");
        assert.equal(app.connection.sqlite.prepare("SELECT head FROM message_state_authority").pluck().get(), 1);
        assert.equal(witness.read()?.head, "0", "SQL committed while the independent witness stayed behind");
        fail = false;
        for (const attempt of [
            () => store.readPage(OWNER, cursor), () => store.checkpointAtHead(OWNER),
            () => store.bindProvider(SOURCE), () => store.rotateAuthority(), () => store.pruneThrough(1n),
            () => store.observe(original.providerEpoch, { deleted: [], restored: [] })
        ]) assert.throws(attempt, errorWith(503, "message_state_unavailable"));

        app.close();
        app = new TestApplicationDatabase(dbPath);
        const restarted = new MessageStateStore(app.connection, { witness: new MessageStateWitness(witnessPath) });
        assert.notEqual(restarted.bindProvider(SOURCE).ledgerEpoch, original.ledgerEpoch);
        assert.throws(() => restarted.readPage(OWNER, cursor), errorWith(409, "repair_required"));
    } finally { app.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
