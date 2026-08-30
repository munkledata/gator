import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    linkSync,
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

function fixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), "gator-startup-log-test-"));
    const logs = path.join(root, "logs");
    mkdirSync(logs, { mode: 0o700 });
    return {
        root,
        logs,
        logPath: path.join(logs, STARTUP_ERROR_LOG_FILE),
        cleanup: () => rmSync(root, { recursive: true, force: true })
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

test("normal writes append synchronously to the exact private startup log", t => {
    const f = fixture();
    t.after(f.cleanup);
    const log = createStartupErrorLogger(f.logs, { now: () => NOW });

    log("first safe event");
    log("second safe event");

    assert.equal(
        readFileSync(f.logPath, "utf8"),
        `[${timestamp}] first safe event\n[${timestamp}] second safe event\n`
    );
    assert.equal(mode(f.logs), 0o700);
    assert.equal(mode(f.logPath), 0o600);
    assert.deepEqual(readdirSync(f.logs), [STARTUP_ERROR_LOG_FILE]);
});

test("startup corrects owner-controlled directory and file modes", t => {
    const f = fixture();
    t.after(f.cleanup);
    writeFileSync(f.logPath, "retained\n", { mode: 0o666 });
    chmodSync(f.logs, 0o777);
    chmodSync(f.logPath, 0o666);

    createStartupErrorLogger(f.logs, { now: () => NOW });

    assert.equal(readFileSync(f.logPath, "utf8"), "retained\n");
    assert.equal(mode(f.logs), 0o700);
    assert.equal(mode(f.logPath), 0o600);
});

test("an exact size boundary is retained, while the next byte-producing append truncates in place", t => {
    const f = fixture();
    t.after(f.cleanup);
    const entry = `[${timestamp}] boundary\n`;
    writeFileSync(f.logPath, "x".repeat(STARTUP_ERROR_LOG_MAX_BYTES - Buffer.byteLength(entry)), {
        mode: 0o600
    });
    const log = createStartupErrorLogger(f.logs, { now: () => NOW });

    log("boundary");
    assert.equal(statSync(f.logPath).size, STARTUP_ERROR_LOG_MAX_BYTES);
    assert.ok(readFileSync(f.logPath, "utf8").endsWith(entry));
    createStartupErrorLogger(f.logs, { now: () => NOW });
    assert.equal(statSync(f.logPath).size, STARTUP_ERROR_LOG_MAX_BYTES);

    log("rotated");
    assert.equal(readFileSync(f.logPath, "utf8"), `[${timestamp}] rotated\n`);
    assert.deepEqual(readdirSync(f.logs), [STARTUP_ERROR_LOG_FILE]);
});

test("startup truncates a pre-existing log above the retained-byte limit without making a backup", t => {
    const f = fixture();
    t.after(f.cleanup);
    writeFileSync(f.logPath, "x".repeat(STARTUP_ERROR_LOG_MAX_BYTES + 1), { mode: 0o600 });

    createStartupErrorLogger(f.logs, { now: () => NOW });

    assert.equal(readFileSync(f.logPath, "utf8"), "");
    assert.deepEqual(readdirSync(f.logs), [STARTUP_ERROR_LOG_FILE]);
});

test("exactly thirty-day-old content expires at startup and at write time", t => {
    const first = fixture();
    const second = fixture();
    t.after(first.cleanup);
    t.after(second.cleanup);

    writeFileSync(first.logPath, "expired at startup\n", { mode: 0o600 });
    utimesSync(first.logPath, new Date(NOW), new Date(NOW));
    const firstMtime = statSync(first.logPath).mtimeMs;
    createStartupErrorLogger(first.logs, { now: () => firstMtime + STARTUP_ERROR_LOG_MAX_AGE_MS });
    assert.equal(readFileSync(first.logPath, "utf8"), "");

    writeFileSync(second.logPath, "expired at write\n", { mode: 0o600 });
    utimesSync(second.logPath, new Date(NOW), new Date(NOW));
    const secondMtime = statSync(second.logPath).mtimeMs;
    let clock = secondMtime + STARTUP_ERROR_LOG_MAX_AGE_MS - 1;
    const log = createStartupErrorLogger(second.logs, { now: () => clock });
    assert.equal(readFileSync(second.logPath, "utf8"), "expired at write\n");

    clock += 1;
    log("fresh event");
    assert.equal(readFileSync(second.logPath, "utf8"), `[${new Date(clock).toISOString()}] fresh event\n`);
});

test("one oversized input becomes the fixed bounded omission line", t => {
    const f = fixture();
    t.after(f.cleanup);
    const log = createStartupErrorLogger(f.logs, { now: () => NOW });

    log("x".repeat(STARTUP_ERROR_LOG_MAX_BYTES + 1));

    assert.equal(readFileSync(f.logPath, "utf8"), STARTUP_ERROR_LOG_OMISSION_LINE);
    assert.ok(statSync(f.logPath).size < STARTUP_ERROR_LOG_MAX_BYTES);
});

test("symlink, hardlink, and FIFO log targets are rejected without changing their targets", t => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gator-startup-log-unsafe-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const cases = ["symlink", "hardlink", "fifo"];
    for (const kind of cases) {
        const logs = path.join(root, kind);
        const logPath = path.join(logs, STARTUP_ERROR_LOG_FILE);
        const victim = path.join(root, `${kind}-victim`);
        mkdirSync(logs, { mode: 0o700 });
        if (kind === "symlink") {
            writeFileSync(victim, "symlink victim", { mode: 0o600 });
            symlinkSync(victim, logPath);
        } else if (kind === "hardlink") {
            writeFileSync(victim, "hardlink victim", { mode: 0o600 });
            linkSync(victim, logPath);
        } else {
            execFileSync("mkfifo", [logPath]);
        }
        const beforeTarget = kind === "fifo" ? lstatSync(logPath) : statSync(victim);

        const log = createStartupErrorLogger(logs, { now: () => NOW });
        log("must not be written");

        if (kind === "fifo") {
            const afterTarget = lstatSync(logPath);
            assert.ok(afterTarget.isFIFO());
            assert.deepEqual(
                [afterTarget.dev, afterTarget.ino, afterTarget.mode, afterTarget.nlink],
                [beforeTarget.dev, beforeTarget.ino, beforeTarget.mode, beforeTarget.nlink]
            );
        } else {
            const afterTarget = statSync(victim);
            assert.equal(readFileSync(victim, "utf8"), `${kind} victim`);
            assert.deepEqual(
                [afterTarget.dev, afterTarget.ino, afterTarget.mode, afterTarget.nlink],
                [beforeTarget.dev, beforeTarget.ino, beforeTarget.mode, beforeTarget.nlink]
            );
            assert.equal(
                kind === "symlink" ? lstatSync(logPath).isSymbolicLink() : statSync(victim).nlink,
                kind === "symlink" ? true : 2
            );
        }
    }
});

test("a linked parent or mismatched current user is rejected without creating a log", t => {
    const root = mkdtempSync(path.join(os.tmpdir(), "gator-startup-log-parent-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const realLogs = path.join(root, "real-logs");
    const linkedLogs = path.join(root, "linked-logs");
    mkdirSync(realLogs, { mode: 0o700 });
    symlinkSync(realLogs, linkedLogs);

    createStartupErrorLogger(linkedLogs, { now: () => NOW })("must not be written");
    assert.deepEqual(readdirSync(realLogs), []);

    const getEuid = process.geteuid;
    assert.equal(typeof getEuid, "function");
    createStartupErrorLogger(realLogs, {
        now: () => NOW,
        getCurrentUid: () => getEuid.call(process) + 1
    })("must not be written either");
    assert.deepEqual(readdirSync(realLogs), []);
});
