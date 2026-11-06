import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/startupErrorLog.ts", import.meta.url), "utf8");
const mainSource = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const javaScript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const moduleUrl = `data:text/javascript;base64,${Buffer.from(javaScript).toString("base64")}`;
const {
    createStartupErrorLogger,
    STARTUP_ERROR_LOG_FILE,
    STARTUP_ERROR_LOG_MAX_AGE_MS,
    STARTUP_ERROR_LOG_MAX_BYTES,
    STARTUP_ERROR_LOG_OMISSION_LINE
} = await import(moduleUrl);

const NOW = Date.UTC(2026, 7, 5, 12, 0, 0);
const timestamp = new Date(NOW).toISOString();
const mode = filePath => statSync(filePath).mode & 0o777;

function fixture(t) {
    const root = mkdtempSync(path.join(os.tmpdir(), "gator-startup-log-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const logs = path.join(root, "logs");
    return {
        root,
        logs,
        logPath: path.join(logs, STARTUP_ERROR_LOG_FILE),
        rotated: path.join(logs, `${STARTUP_ERROR_LOG_FILE}.1`)
    };
}

test("the Electron shell resolves the startup log only after applying Gator's path and name", () => {
    const userDataIndex = mainSource.indexOf('app.setPath("userData"');
    const nameIndex = mainSource.indexOf('app.setName("Gator")');
    const loggerIndex = mainSource.indexOf('createStartupErrorLogger(app.getPath("logs"))');
    assert.ok(userDataIndex >= 0 && userDataIndex < nameIndex);
    assert.ok(nameIndex < loggerIndex);
    assert.doesNotMatch(mainSource, /appendFileSync[\s\S]{0,200}startup-error\.log/);
});

test("writes append synchronously as timestamped lines to a private file in a private directory", t => {
    const { logs, logPath } = fixture(t);
    const log = createStartupErrorLogger(logs, { now: () => NOW });

    log("first failure");
    log("second failure");

    assert.equal(readFileSync(logPath, "utf8"), `[${timestamp}] first failure\n[${timestamp}] second failure\n`);
    assert.equal(mode(logs), 0o700, "a missing log directory is created private to the user");
    assert.equal(mode(logPath), 0o600, "the log is created readable by the user only");
    assert.deepEqual(readdirSync(logs), [STARTUP_ERROR_LOG_FILE], "no rotation happens while the cap holds");
});

test("an append that would pass the size cap rotates the log to .1 first; one at the cap does not", t => {
    const { logs, logPath, rotated } = fixture(t);
    const entry = `[${timestamp}] x\n`;
    const log = createStartupErrorLogger(logs, { now: () => NOW });
    mkdirSync(logs, { mode: 0o700 });
    writeFileSync(logPath, "a".repeat(STARTUP_ERROR_LOG_MAX_BYTES - entry.length), { mode: 0o600 });

    log("x");
    assert.equal(statSync(logPath).size, STARTUP_ERROR_LOG_MAX_BYTES, "an exact fit stays in place");
    assert.equal(existsSync(rotated), false);

    log("x");
    assert.equal(statSync(rotated).size, STARTUP_ERROR_LOG_MAX_BYTES, "the full log moved to .1");
    assert.equal(readFileSync(logPath, "utf8"), entry, "the new log holds only the latest entry");

    writeFileSync(logPath, "b".repeat(STARTUP_ERROR_LOG_MAX_BYTES), { mode: 0o600 });
    log("x");
    assert.equal(readFileSync(rotated, "utf8")[0], "b", "a second rotation replaces the earlier .1");
    assert.deepEqual(readdirSync(logs).sort(), [STARTUP_ERROR_LOG_FILE, `${STARTUP_ERROR_LOG_FILE}.1`]);
});

test("a log untouched for thirty days is rotated before the next append", t => {
    const { logs, logPath, rotated } = fixture(t);
    mkdirSync(logs, { mode: 0o700 });
    writeFileSync(logPath, "old entry\n", { mode: 0o600 });
    const stale = new Date(NOW - STARTUP_ERROR_LOG_MAX_AGE_MS);
    utimesSync(logPath, stale, stale);

    createStartupErrorLogger(logs, { now: () => NOW })("fresh entry");

    assert.equal(readFileSync(rotated, "utf8"), "old entry\n");
    assert.equal(readFileSync(logPath, "utf8"), `[${timestamp}] fresh entry\n`);
});

test("one oversized or non-string input becomes the fixed omission line", t => {
    const { logs, logPath } = fixture(t);
    const log = createStartupErrorLogger(logs, { now: () => NOW });

    log("y".repeat(STARTUP_ERROR_LOG_MAX_BYTES));
    log(/** @type {any} */ ({ not: "a string" }));

    assert.equal(readFileSync(logPath, "utf8"), STARTUP_ERROR_LOG_OMISSION_LINE.repeat(2));
});

test("symlink and FIFO log targets are left untouched and never written through", t => {
    const { root } = fixture(t);
    for (const kind of ["symlink", "fifo"]) {
        const logs = path.join(root, kind);
        const logPath = path.join(logs, STARTUP_ERROR_LOG_FILE);
        const victim = path.join(root, `${kind}-victim`);
        mkdirSync(logs, { mode: 0o700 });
        if (kind === "symlink") {
            writeFileSync(victim, "symlink victim", { mode: 0o600 });
            symlinkSync(victim, logPath);
        } else {
            execFileSync("mkfifo", [logPath]);
        }
        const before = lstatSync(logPath);

        createStartupErrorLogger(logs, { now: () => NOW })("must not be written");

        const after = lstatSync(logPath);
        assert.deepEqual([after.ino, after.mode, after.size], [before.ino, before.mode, before.size], kind);
        if (kind === "symlink") assert.equal(readFileSync(victim, "utf8"), "symlink victim");
        assert.deepEqual(readdirSync(logs), [STARTUP_ERROR_LOG_FILE], `${kind}: nothing else was created`);
    }
});

test("an unusable directory or clock is contained instead of thrown", t => {
    const { root } = fixture(t);
    const fileInTheWay = path.join(root, "not-a-directory");
    writeFileSync(fileInTheWay, "occupied", { mode: 0o600 });

    assert.doesNotThrow(() => createStartupErrorLogger(fileInTheWay)("must not throw"));
    assert.equal(readFileSync(fileInTheWay, "utf8"), "occupied");
    assert.doesNotThrow(() =>
        createStartupErrorLogger(path.join(root, "logs"), { now: () => Number.NaN })("bad clock")
    );
});
