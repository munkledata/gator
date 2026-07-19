import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ErrorReportStore } from "../src/errors/ErrorReportStore";

function tmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "errstore-"));
}
function readIndex(dir: string): any {
    return JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
}

test("ingest writes a per-fingerprint jsonl + a consistent index.json, grouping like errors", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1000 });
    const n = store.ingest(
        [
            { level: "error", message: "boom at 5", stack: "at Foo (app:1:1)", tag: "ui", timestamp: 100 },
            { level: "error", message: "boom at 9", stack: "at Foo (app:2:2)", tag: "ui", timestamp: 200 }
        ],
        { appVersion: "1.0.0", platform: "android" }
    );
    assert.equal(n, 2);

    const index = readIndex(dir);
    const fps = Object.keys(index.categories);
    assert.equal(fps.length, 1); // same normalized message + frame → one bucket
    const entry = index.categories[fps[0]!];
    assert.equal(entry.count, 2);
    assert.equal(entry.firstSeen, 100);
    assert.equal(entry.lastSeen, 200);
    assert.equal(index.total, 2);

    const jsonl = fs
        .readFileSync(path.join(dir, "categories", `${fps[0]}.jsonl`), "utf8")
        .trim()
        .split("\n");
    assert.equal(jsonl.length, 2);
    assert.equal(JSON.parse(jsonl[0]!).client.appVersion, "1.0.0");
});

test("ingest appends across calls and accumulates the index count", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1 });
    store.ingest([{ level: "error", message: "x", stack: "at F", timestamp: 1 }]);
    store.ingest([{ level: "error", message: "x", stack: "at F", timestamp: 2 }]);
    const index = readIndex(dir);
    const fp = Object.keys(index.categories)[0]!;
    assert.equal(index.categories[fp].count, 2);
    assert.equal(index.total, 2);
});

test("different errors land in different buckets", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir);
    store.ingest([
        { level: "error", message: "one", stack: "at A", timestamp: 1 },
        { level: "error", message: "two", stack: "at B", timestamp: 1 }
    ]);
    assert.equal(Object.keys(readIndex(dir).categories).length, 2);
});

test("an empty batch writes nothing", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir);
    assert.equal(store.ingest([]), 0);
    assert.equal(fs.existsSync(path.join(dir, "index.json")), false);
});
