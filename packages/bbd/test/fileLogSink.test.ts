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
