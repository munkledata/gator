import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFileLogSink } from "../src/core/fileLogSink";
import type { LogBufferEntry } from "../src/core/logBuffer";

const tmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "bbd-filelog-"));
const entry = (line: string): LogBufferEntry => ({ time: 0, level: "info", line });

test("writes each line to bbd.log with an ISO timestamp + level tag", () => {
    const dir = tmpDir();
    try {
        createFileLogSink(dir).write(entry("hello world"));
        const out = fs.readFileSync(path.join(dir, "bbd.log"), "utf8");
        assert.match(out, /^\d{4}-\d{2}-\d{2}T.*\[info\] hello world\n$/);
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
