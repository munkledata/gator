import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createFileLogSink, DEFAULT_FILE_LOG_RETENTION_MS, FILE_LOG_OMISSION_LINE } from "../src/core/fileLogSink";
import type { LogBufferEntry } from "../src/core/logBuffer";

const tmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "bbd-filelog-"));
const entry = (line: string): LogBufferEntry => ({ time: 0, level: "info", line });

test("writes each line to bbd.log with an ISO timestamp + level tag", () => {
    const dir = tmpDir();
    try {
        createFileLogSink(dir).write(entry("hello world"));
        const file = path.join(dir, "bbd.log");
        const out = fs.readFileSync(file, "utf8");
        assert.match(out, /^\d{4}-\d{2}-\d{2}T.*\[info\] hello world\n$/);
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rotates past maxBytes and keeps at most maxFiles backups (bounded disk)", () => {
    const dir = tmpDir();
    try {
        const sink = createFileLogSink(dir, { maxBytes: 60, maxFiles: 2 }); // ~1 line per file
        for (let i = 0; i < 10; i++) sink.write(entry(`line-${i}-xxxxxxxxxxxxxxxxxxxx`));
        const files = fs.readdirSync(dir).filter(f => f.startsWith("bbd.log"));
        assert.ok(files.includes("bbd.log"), "active file exists");
        assert.ok(files.includes("bbd.log.1"), "at least one rotated backup exists");
        assert.ok(files.length <= 3, `never more than active + 2 backups, got: ${files.sort().join(",")}`);
        for (const file of files) {
            assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600, `${file} is owner-only`);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("maxFiles:0 keeps zero backups — rotation truncates the active file in place", () => {
    const dir = tmpDir();
    try {
        const sink = createFileLogSink(dir, { maxBytes: 60, maxFiles: 0 }); // ~1 line per file, no backups
        for (let i = 0; i < 10; i++) sink.write(entry(`line-${i}-xxxxxxxxxxxxxxxxxxxx`));
        const files = fs.readdirSync(dir).filter(f => f.startsWith("bbd.log"));
        assert.deepEqual(files, ["bbd.log"], `only the active file survives, got: ${files.sort().join(",")}`);
        // The active file was rotated (deleted+recreated), so it holds only lines written since the last rotation,
        // not all 10 — proof the maxFiles===0 branch actually ran instead of accumulating.
        const out = fs.readFileSync(path.join(dir, "bbd.log"), "utf8");
        const lineCount = out.split("\n").filter(Boolean).length;
        assert.ok(lineCount < 10, `active file was truncated by rotation, holds ${lineCount} of 10 lines`);
        assert.match(out, /line-9-/, "the most recent line is retained");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("appends across sink instances — logs survive a restart", () => {
    const dir = tmpDir();
    try {
        createFileLogSink(dir).write(entry("first"));
        createFileLogSink(dir).write(entry("second")); // a fresh instance seeds its size from the file on disk
        const out = fs.readFileSync(path.join(dir, "bbd.log"), "utf8");
        assert.match(out, /first/);
        assert.match(out, /second/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("startup removes files at the 30-day boundary while retaining newer generations", () => {
    const dir = tmpDir();
    const now = 4_000_000_000;
    try {
        const active = path.join(dir, "bbd.log");
        const recent = path.join(dir, "bbd.log.1");
        fs.writeFileSync(active, "expired");
        fs.writeFileSync(recent, "recent");
        fs.utimesSync(
            active,
            (now - DEFAULT_FILE_LOG_RETENTION_MS) / 1000,
            (now - DEFAULT_FILE_LOG_RETENTION_MS) / 1000
        );
        fs.utimesSync(
            recent,
            (now - DEFAULT_FILE_LOG_RETENTION_MS + 1_000) / 1000,
            (now - DEFAULT_FILE_LOG_RETENTION_MS + 1_000) / 1000
        );

        createFileLogSink(dir, { now: () => now });

        assert.equal(fs.existsSync(active), false, "the exact retention boundary is expired");
        assert.equal(fs.readFileSync(recent, "utf8"), "recent");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a long-running sink reapplies age retention on a bounded write cadence", () => {
    const dir = tmpDir();
    let now = 4_000_000_000;
    try {
        const rotated = path.join(dir, "bbd.log.1");
        fs.writeFileSync(rotated, "private-log-canary");
        fs.utimesSync(rotated, (now - 99) / 1000, (now - 99) / 1000);
        const sink = createFileLogSink(dir, {
            retentionMs: 100,
            maintenanceIntervalMs: 25,
            now: () => now
        });
        assert.equal(fs.existsSync(rotated), true, "the generation starts just inside retention");

        now += 25;
        sink.write(entry("current"));

        assert.equal(fs.existsSync(rotated), false, "the next due write removes the expired generation");
        assert.match(fs.readFileSync(path.join(dir, "bbd.log"), "utf8"), /current/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("startup enforces injected age, per-file size, and canonical generation count limits", () => {
    const dir = tmpDir();
    try {
        fs.writeFileSync(path.join(dir, "bbd.log"), "123456789");
        fs.writeFileSync(path.join(dir, "bbd.log.1"), "kept");
        fs.writeFileSync(path.join(dir, "bbd.log.2"), "123456789");
        fs.writeFileSync(path.join(dir, "bbd.log.3"), "old-generation");
        fs.writeFileSync(path.join(dir, "bbd.log.01"), "alias-generation");
        fs.writeFileSync(path.join(dir, "bbd.log.notes"), "not-managed");

        createFileLogSink(dir, { maxBytes: 8, maxFiles: 2, retentionMs: 1_000, now: () => 0 });

        assert.deepEqual(fs.readdirSync(dir).sort(), ["bbd.log.1", "bbd.log.notes"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("one huge entry is replaced by a fixed bounded omission, or skipped when even that cannot fit", () => {
    const dir = tmpDir();
    const tooSmall = tmpDir();
    try {
        const omissionBytes = Buffer.byteLength(FILE_LOG_OMISSION_LINE);
        const sink = createFileLogSink(dir, { maxBytes: omissionBytes, maxFiles: 1 });
        sink.write(entry("x".repeat(10_000)));
        sink.write(entry("y".repeat(10_000)));

        for (const fileName of fs.readdirSync(dir)) {
            const contents = fs.readFileSync(path.join(dir, fileName), "utf8");
            assert.equal(contents, FILE_LOG_OMISSION_LINE);
            assert.ok(Buffer.byteLength(contents) <= omissionBytes);
        }

        const unavailable = createFileLogSink(tooSmall, { maxBytes: omissionBytes - 1 });
        unavailable.write(entry("z".repeat(10_000)));
        assert.equal(fs.existsSync(path.join(tooSmall, "bbd.log")), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(tooSmall, { recursive: true, force: true });
    }
});

test("purge removes active, every numeric generation, and an explicitly configured startup log", () => {
    const dir = tmpDir();
    try {
        const sink = createFileLogSink(dir, { additionalPurgeFiles: ["startup-error.log"] });
        sink.write(entry("active"));
        fs.writeFileSync(path.join(dir, "bbd.log.1"), "one");
        fs.writeFileSync(path.join(dir, "bbd.log.27"), "twenty-seven");
        fs.writeFileSync(path.join(dir, "startup-error.log"), "startup");
        fs.writeFileSync(path.join(dir, "bbd.log.notes"), "keep");
        const expectedBytes = ["bbd.log", "bbd.log.1", "bbd.log.27", "startup-error.log"]
            .map(fileName => fs.statSync(path.join(dir, fileName)).size)
            .reduce((sum, size) => sum + size, 0);

        assert.deepEqual(sink.purge(), { filesRemoved: 4, bytesRemoved: expectedBytes, complete: true });
        assert.deepEqual(fs.readdirSync(dir), ["bbd.log.notes"]);

        sink.write(entry("after-purge"));
        assert.match(fs.readFileSync(path.join(dir, "bbd.log"), "utf8"), /after-purge/);
        assert.equal(fs.existsSync(path.join(dir, "bbd.log.1")), false, "removed active size was reset");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("purge reports partial failure but still removes independent safe targets", () => {
    const dir = tmpDir();
    const outside = tmpDir();
    try {
        const sink = createFileLogSink(dir, { additionalPurgeFiles: ["startup-error.log"] });
        sink.write(entry("active"));
        fs.writeFileSync(path.join(dir, "startup-error.log"), "startup");
        const canary = path.join(outside, "canary");
        fs.writeFileSync(canary, "do-not-delete");
        fs.symlinkSync(canary, path.join(dir, "bbd.log.2"));

        const result = sink.purge();

        assert.equal(result.complete, false);
        assert.equal(result.filesRemoved, 2);
        assert.ok(result.bytesRemoved > 0);
        assert.equal(fs.existsSync(path.join(dir, "bbd.log")), false);
        assert.equal(fs.existsSync(path.join(dir, "startup-error.log")), false);
        assert.equal(fs.lstatSync(path.join(dir, "bbd.log.2")).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(canary, "utf8"), "do-not-delete");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test("an unavailable no-op sink never claims a purge completed", () => {
    const root = tmpDir();
    const target = tmpDir();
    try {
        const linked = path.join(root, "logs");
        fs.symlinkSync(target, linked);
        const sink = createFileLogSink(linked);
        assert.deepEqual(sink.purge(), { filesRemoved: 0, bytesRemoved: 0, complete: false });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
});

test("startup corrects permissive legacy directory and log-file modes", () => {
    const dir = tmpDir();
    try {
        const file = path.join(dir, "bbd.log");
        fs.chmodSync(dir, 0o755);
        fs.writeFileSync(file, "legacy\n", { mode: 0o644 });
        fs.writeFileSync(path.join(dir, "bbd.log.1"), "rotated\n", { mode: 0o644 });

        createFileLogSink(dir).write(entry("current"));
        assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.join(dir, "bbd.log.1")).mode & 0o777, 0o600);
        assert.match(fs.readFileSync(file, "utf8"), /legacy\n.*current/s);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a preexisting log-file symlink disables disk logging without touching its canary", () => {
    const dir = tmpDir();
    const outside = tmpDir();
    try {
        const canary = path.join(outside, "canary.txt");
        fs.writeFileSync(canary, "untouched");
        fs.symlinkSync(canary, path.join(dir, "bbd.log"));

        const sink = createFileLogSink(dir);
        assert.doesNotThrow(() => sink.write(entry("must not escape")));
        assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
        assert.equal(fs.lstatSync(path.join(dir, "bbd.log")).isSymbolicLink(), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    }
});

test("a symlinked log directory fails safely without writing through it", () => {
    const root = tmpDir();
    const target = tmpDir();
    try {
        const linked = path.join(root, "logs");
        fs.symlinkSync(target, linked);
        const sink = createFileLogSink(linked);
        assert.doesNotThrow(() => sink.write(entry("must not escape")));
        assert.equal(fs.existsSync(path.join(target, "bbd.log")), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
});

test("hardlinked and FIFO active files disable the sink without modifying or blocking on them", () => {
    const outside = tmpDir();
    const hardlinkDir = tmpDir();
    const fifoDir = tmpDir();
    try {
        const canary = path.join(outside, "canary.txt");
        fs.writeFileSync(canary, "untouched");
        fs.linkSync(canary, path.join(hardlinkDir, "bbd.log"));
        const hardlinkSink = createFileLogSink(hardlinkDir);
        hardlinkSink.write(entry("must not append"));
        assert.equal(fs.readFileSync(canary, "utf8"), "untouched");
        assert.equal(hardlinkSink.purge().complete, false);

        if (fs.existsSync("/usr/bin/mkfifo")) {
            const fifo = path.join(fifoDir, "bbd.log");
            execFileSync("/usr/bin/mkfifo", [fifo]);
            const fifoSink = createFileLogSink(fifoDir);
            fifoSink.write(entry("must not block"));
            assert.equal(fs.lstatSync(fifo).isFIFO(), true);
            assert.equal(fifoSink.purge().complete, false);
        }
    } finally {
        fs.rmSync(outside, { recursive: true, force: true });
        fs.rmSync(hardlinkDir, { recursive: true, force: true });
        fs.rmSync(fifoDir, { recursive: true, force: true });
    }
});

test("never throws when the log dir can't be created or written", () => {
    const dir = tmpDir();
    try {
        const asFile = path.join(dir, "not-a-dir");
        fs.writeFileSync(asFile, "x"); // a regular file...
        const sink = createFileLogSink(path.join(asFile, "logs")); // ...so mkdir under it fails
        assert.doesNotThrow(() => sink.write(entry("ignored")));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "a permission-denied parent disables disk logging without throwing",
    { skip: process.geteuid?.() === 0 ? "root bypasses directory permission checks" : false },
    () => {
        const root = tmpDir();
        const denied = path.join(root, "denied");
        fs.mkdirSync(denied);
        fs.chmodSync(denied, 0o000);
        try {
            const sink = createFileLogSink(path.join(denied, "logs"));
            assert.doesNotThrow(() => sink.write(entry("ignored")));
        } finally {
            fs.chmodSync(denied, 0o700);
            assert.equal(fs.existsSync(path.join(denied, "logs", "bbd.log")), false);
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);
