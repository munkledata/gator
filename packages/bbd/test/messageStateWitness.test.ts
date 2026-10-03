import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { OwnerOnlyCommitOutcomeUnknownError } from "../src/core/ownerOnlyFs";
import {
    MessageStateWitness,
    MAX_MESSAGE_STATE_WITNESS_BYTES,
    type MessageStateWitnessAnchor
} from "../src/recovery/MessageStateWitness";

const ANCHOR: MessageStateWitnessAnchor = {
    ledgerEpoch: "0eaad94c-d3af-4fa4-877c-d560947f510b",
    providerEpoch: "0b7541df-e810-40b5-a4ad-b1ba14ce1957",
    head: "60",
    headHash: "a".repeat(64),
    prunedThrough: "30",
    cursorKeyHash: "b".repeat(64),
    sourceIdentityHash: "c".repeat(64)
};

function fixture(): { root: string; file: string; witness: MessageStateWitness; cleanup(): void } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-state-witness-"));
    const file = path.join(root, "independent", "anchor.json");
    return {
        root, file, witness: new MessageStateWitness(file),
        cleanup: () => fs.rmSync(root, { recursive: true, force: true })
    };
}

test("witness survives restart with exact int64 strings in a bounded owner-only file", () => {
    const f = fixture();
    try {
        assert.equal(f.witness.read(), null);
        const anchor = { ...ANCHOR, head: "9223372036854775807", prunedThrough: "9007199254740993" };
        f.witness.commit(anchor);
        assert.deepEqual(new MessageStateWitness(f.file).read(), anchor);
        assert.equal(fs.statSync(path.dirname(f.file)).mode & 0o777, 0o700);
        assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
        assert.ok(fs.statSync(f.file).size < MAX_MESSAGE_STATE_WITNESS_BYTES);
        assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ["anchor.json"]);
        const read = f.witness.read() as { head: string };
        read.head = "1";
        assert.deepEqual(f.witness.read(), anchor, "returned data cannot mutate the persisted witness");
    } finally { f.cleanup(); }
});

test("deleting the witness is observable even though the containing directory remains", () => {
    const f = fixture();
    try {
        f.witness.commit(ANCHOR);
        fs.unlinkSync(f.file);
        assert.equal(f.witness.read(), null);
        assert.equal(new MessageStateWitness(f.file).read(), null);
    } finally { f.cleanup(); }
});

test("corrupt or noncanonical witness documents cannot preserve restart authority", () => {
    const f = fixture();
    try {
        f.witness.commit(ANCHOR);
        const canonical = fs.readFileSync(f.file, "utf8");
        const malformed = [
            "", "not JSON", "null", "[]", "42",
            JSON.stringify({ version: 2, ...ANCHOR }) + "\n",
            JSON.stringify({ version: 1, ...ANCHOR, futureField: true }) + "\n",
            JSON.stringify({ version: 1, ...ANCHOR, head: "060" }) + "\n",
            JSON.stringify({ version: 1, ...ANCHOR, head: 60 }) + "\n",
            JSON.stringify({ version: 1, ...ANCHOR, head: "9223372036854775808" }) + "\n",
            JSON.stringify({ version: 1, ...ANCHOR, prunedThrough: "61" }) + "\n",
            JSON.stringify({ version: 1, ...ANCHOR, headHash: "A".repeat(64) }) + "\n",
            JSON.stringify({ version: 1, ...ANCHOR, ledgerEpoch: ANCHOR.ledgerEpoch.toUpperCase() }) + "\n",
            canonical.replace('"head":"60"', '"head":"1","head":"60"'),
            canonical.replace('"version":1', '"version":0,"version":1'),
            canonical.trim(),
            canonical.replace('"head":"60"', '"head":"\\u0036\\u0030"'),
            Buffer.concat([Buffer.from(canonical), Buffer.from([0xff])])
        ];
        for (const contents of malformed) {
            fs.writeFileSync(f.file, contents);
            assert.equal(f.witness.read(), null, "invalid contents cannot authenticate a stored position");
        }
        f.witness.commit(ANCHOR);
        assert.deepEqual(f.witness.read(), ANCHOR, "safe corrupt regular files can be atomically replaced");
    } finally { f.cleanup(); }
});

test("commit rejects untrusted shapes without running hooks or changing the old witness", () => {
    const f = fixture();
    try {
        f.witness.commit(ANCHOR);
        const original = fs.readFileSync(f.file);
        let hookCalls = 0;
        const getter = { ...ANCHOR };
        Object.defineProperty(getter, "head", { get: () => { hookCalls++; return "60"; } });
        const proxy = new Proxy(ANCHOR, { ownKeys: () => { hookCalls++; return []; } });
        const withToJSON = { ...ANCHOR, toJSON: () => { hookCalls++; return ANCHOR; } };
        const invalid: unknown[] = [
            getter, proxy, withToJSON, Object.create(ANCHOR), null, [],
            { ...ANCHOR, [Symbol("extra")]: true },
            { ...ANCHOR, head: "-1" }, { ...ANCHOR, head: "1e2" },
            { ...ANCHOR, head: "60\n" }, { ...ANCHOR, prunedThrough: "30\r" },
            { ...ANCHOR, ledgerEpoch: `${ANCHOR.ledgerEpoch}\n` },
            { ...ANCHOR, providerEpoch: `${ANCHOR.providerEpoch}\u2028` },
            { ...ANCHOR, headHash: `${ANCHOR.headHash}\n` },
            { ...ANCHOR, cursorKeyHash: `${ANCHOR.cursorKeyHash}\r` },
            { ...ANCHOR, sourceIdentityHash: `${ANCHOR.sourceIdentityHash}\u2029` },
            { ...ANCHOR, providerEpoch: "0b7541df-e810-10b5-a4ad-b1ba14ce1957" },
            { ...ANCHOR, cursorKeyHash: "b".repeat(65) },
            { ...ANCHOR, sourceIdentityHash: "g".repeat(64) }
        ];
        for (const candidate of invalid) {
            assert.throws(() => f.witness.commit(candidate as MessageStateWitnessAnchor), /Invalid message state witness anchor/);
            assert.deepEqual(fs.readFileSync(f.file), original);
        }
        assert.equal(hookCalls, 0);
    } finally { f.cleanup(); }
});

test("oversized witness reads fail closed after a bounded amount of input", () => {
    const f = fixture();
    const originalRead = fs.readSync;
    try {
        f.witness.commit(ANCHOR);
        fs.writeFileSync(f.file, " ".repeat(MAX_MESSAGE_STATE_WITNESS_BYTES * 3));
        let bytes = 0;
        fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
            const count = originalRead(...args);
            bytes += count;
            return count;
        }) as typeof fs.readSync;
        assert.throws(() => f.witness.read(), /file is too large/);
        assert.equal(bytes, MAX_MESSAGE_STATE_WITNESS_BYTES + 1);
    } finally { fs.readSync = originalRead; f.cleanup(); }
});

test("witness rejects symlinks and hardlinks without reading or changing their targets", () => {
    for (const link of ["symbolic", "hard"] as const) {
        const f = fixture();
        try {
            f.witness.read();
            const outside = path.join(f.root, "outside.json");
            fs.writeFileSync(outside, "unchanged", { mode: 0o644 });
            if (link === "symbolic") fs.symlinkSync(outside, f.file);
            else fs.linkSync(outside, f.file);
            assert.throws(() => f.witness.read());
            assert.throws(() => f.witness.commit(ANCHOR));
            assert.equal(fs.readFileSync(outside, "utf8"), "unchanged");
            assert.equal(fs.statSync(outside).mode & 0o777, 0o644, "no permission changes through unsafe links");
        } finally { f.cleanup(); }
    }
});

test("FIFO witnesses fail without waiting for a writer", () => {
    const f = fixture();
    try {
        f.witness.read();
        execFileSync("/usr/bin/mkfifo", [f.file]);
        assert.throws(() => f.witness.read(), /not a regular single-link file/);
        assert.throws(() => f.witness.commit(ANCHOR), /not a regular single-link file/);
    } finally { f.cleanup(); }
});

test("replacing the pinned directory cannot redirect witness reads or commits", () => {
    const f = fixture();
    try {
        f.witness.commit(ANCHOR);
        const dir = path.dirname(f.file);
        const moved = `${dir}-old`;
        fs.renameSync(dir, moved);
        fs.mkdirSync(dir, { mode: 0o700 });
        assert.throws(() => f.witness.read(), /changed identity/);
        assert.throws(() => f.witness.commit(ANCHOR), /changed identity/);
        assert.deepEqual(fs.readdirSync(dir), []);
        assert.deepEqual(new MessageStateWitness(path.join(moved, "anchor.json")).read(), ANCHOR);
    } finally { f.cleanup(); }
});

test("commit flushes file bytes before replacement and the directory afterwards", () => {
    const f = fixture();
    const originalSync = fs.fsyncSync;
    const originalRename = fs.renameSync;
    try {
        const order: string[] = [];
        fs.fsyncSync = fd => {
            order.push(fs.fstatSync(fd).isDirectory() ? "directory flush" : "file flush");
            originalSync(fd);
        };
        fs.renameSync = (source, destination) => {
            order.push("replace");
            originalRename(source, destination);
        };
        f.witness.commit(ANCHOR);
        assert.deepEqual(order, ["file flush", "replace", "directory flush"]);
        assert.deepEqual(f.witness.read(), ANCHOR);
    } finally { fs.fsyncSync = originalSync; fs.renameSync = originalRename; f.cleanup(); }
});

test("pre-replacement flush failure preserves the old witness and propagates failure", () => {
    const f = fixture();
    const originalSync = fs.fsyncSync;
    try {
        f.witness.commit(ANCHOR);
        fs.fsyncSync = () => { throw new Error("synthetic disk flush failure"); };
        assert.throws(() => f.witness.commit({ ...ANCHOR, head: "61" }), /synthetic disk flush failure/);
        assert.deepEqual(f.witness.read(), ANCHOR);
        assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ["anchor.json"]);
    } finally { fs.fsyncSync = originalSync; f.cleanup(); }
});

test("post-replacement flush failure is uncertain, never successful publication permission", () => {
    const f = fixture();
    const originalSync = fs.fsyncSync;
    try {
        f.witness.commit(ANCHOR);
        fs.fsyncSync = fd => {
            if (fs.fstatSync(fd).isDirectory()) throw new Error("synthetic directory flush failure");
            originalSync(fd);
        };
        const next = { ...ANCHOR, head: "61" };
        assert.throws(() => f.witness.commit(next), OwnerOnlyCommitOutcomeUnknownError);
        assert.deepEqual(f.witness.read(), next, "new bytes may be visible despite a failed durable commit");
    } finally { fs.fsyncSync = originalSync; f.cleanup(); }
});
