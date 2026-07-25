import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ErrorReportStore } from "../src/errors/ErrorReportStore";
import { fingerprintReport } from "../src/errors/fingerprint";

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

test("a corrupt or non-object index.json is discarded and ingestion starts fresh", () => {
    // Garbage that isn't JSON at all → recover from scratch, don't throw.
    const dirGarbage = tmpDir();
    fs.writeFileSync(path.join(dirGarbage, "index.json"), "not json");
    const nGarbage = new ErrorReportStore(dirGarbage, { now: () => 1 }).ingest([
        { level: "error", message: "x", stack: "at F", timestamp: 1 }
    ]);
    assert.equal(nGarbage, 1);
    const idxGarbage = readIndex(dirGarbage);
    assert.equal(idxGarbage.total, 1);
    assert.equal(Object.keys(idxGarbage.categories).length, 1);

    // Valid JSON but missing the "categories" key → also treated as unusable, seeded fresh.
    const dirNoCats = tmpDir();
    fs.writeFileSync(path.join(dirNoCats, "index.json"), JSON.stringify({ foo: 1, total: 99 }));
    const nNoCats = new ErrorReportStore(dirNoCats, { now: () => 1 }).ingest([
        { level: "error", message: "y", stack: "at G", timestamp: 1 }
    ]);
    assert.equal(nNoCats, 1);
    const idxNoCats = readIndex(dirNoCats);
    assert.equal(idxNoCats.total, 1); // the stale total:99 was discarded, not carried forward
    assert.equal(Object.keys(idxNoCats.categories).length, 1);
    assert.equal((idxNoCats as any).foo, undefined);
});

test("a per-fingerprint file past MAX_BYTES_PER_FILE is trimmed to its newest half", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1 });
    const report = { level: "error", message: "hot loop", stack: "at Spin (app:1:1)", timestamp: 1 };

    // First ingest creates the file so we can find its on-disk name.
    store.ingest([report]);
    const files = fs.readdirSync(path.join(dir, "categories"));
    assert.equal(files.length, 1);
    const file = path.join(dir, "categories", files[0]!);

    // Blow the file past 1 MiB with 600 fat filler lines (~1.2 MiB).
    const filler = `${JSON.stringify({ pad: "x".repeat(2000) })}\n`.repeat(600);
    fs.writeFileSync(file, filler);
    const bloatedSize = fs.statSync(file).size;
    assert.ok(bloatedSize > 1024 * 1024, "precondition: file must exceed the rotation threshold");

    // Ingesting one more report (same fingerprint) triggers the trim, then appends the newest line.
    store.ingest([{ ...report, meta: "NEWEST" }]);

    const linesAfter = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    // 600 filler lines → newest 300 kept, plus the freshly appended report = 301.
    assert.equal(linesAfter.length, 301);
    const trimmedSize = fs.statSync(file).size;
    assert.ok(trimmedSize < bloatedSize, "file should have shrunk after the trim");
    assert.ok(trimmedSize < 1024 * 1024, "file should be back under the rotation threshold");
    // The very last line is the newest report, not stale filler.
    assert.equal(JSON.parse(linesAfter[linesAfter.length - 1]!).meta, "NEWEST");
});

test("the index evicts the least-recently-seen fingerprints past MAX_CATEGORIES", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 1 });
    // Distinct, digit-free messages so each normalizes to its own fingerprint (digits → <n>).
    const letters = (i: number): string => {
        let s = "";
        i += 1;
        while (i > 0) {
            i -= 1;
            s = String.fromCharCode(97 + (i % 26)) + s;
            i = Math.floor(i / 26);
        }
        return s;
    };
    const COUNT = 2001; // one past MAX_CATEGORIES (2000) → exactly one eviction
    const reports = Array.from({ length: COUNT }, (_, i) => ({
        level: "error",
        message: `err ${letters(i)}`,
        stack: "at F (app:1:1)",
        timestamp: i + 1 // report 0 is the oldest by lastSeen
    }));
    store.ingest(reports);

    const index = readIndex(dir);
    assert.equal(Object.keys(index.categories).length, 2000); // capped at MAX_CATEGORIES

    const oldestFp = fingerprintReport(reports[0]!).fingerprint;
    const newestFp = fingerprintReport(reports[COUNT - 1]!).fingerprint;
    assert.equal(index.categories[oldestFp], undefined); // least-recently-seen was evicted
    assert.ok(index.categories[newestFp], "the most-recently-seen bucket must survive");
});

test("a non-finite client timestamp falls back to the server receivedAt", () => {
    const dir = tmpDir();
    const store = new ErrorReportStore(dir, { now: () => 7777 });
    store.ingest([{ level: "error", message: "z", stack: "at H", timestamp: NaN }]);
    const index = readIndex(dir);
    const entry = index.categories[Object.keys(index.categories)[0]!];
    assert.equal(entry.firstSeen, 7777); // NaN timestamp → server clock, not NaN
    assert.equal(entry.lastSeen, 7777);
});
