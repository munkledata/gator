import { test } from "node:test";
import assert from "node:assert/strict";
import fs, {
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventBus } from "../src/core/bus";
import type { ConfigEvents } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import {
    AutoStartService,
    AUTO_START_LABEL,
    type AutoStartFs,
    type AutoStartRuntimeStatus
} from "../src/host-platform/autoStart";
import { composeAutoStart } from "../src/system/composeAutoStart";
import type { Logger, LogLevel } from "../src/core/logger";

const AUTO_START_PRIVATE_CANARIES = [
    "/Users/private/Applications/PRIVATE-Gator.app/Contents/MacOS/PRIVATE-Gator",
    "/Users/private/Library/LaunchAgents/PRIVATE-agent-directory",
    "PRIVATE-launch-agent-label-never-log",
    "https://private:password@example.test/launch?token=PRIVATE-token-never-log",
    "password=PRIVATE-password-never-log",
    "arbitrary helper output PRIVATE-prose-never-log"
] as const;

interface AutoStartLogEntry {
    level: LogLevel;
    message: string;
    args: unknown[];
}

interface AutoStartLogCapture {
    logger: Logger;
    entries: AutoStartLogEntry[];
    childBindings: Record<string, unknown>[];
}

function makeAutoStartLogCapture(): AutoStartLogCapture {
    const entries: AutoStartLogEntry[] = [];
    const childBindings: Record<string, unknown>[] = [];
    const write = (level: LogLevel) => (message: string, ...args: unknown[]): void => {
        entries.push({ level, message, args });
    };
    const logger: Logger = {
        trace: write("trace"),
        debug: write("debug"),
        info: write("info"),
        warn: write("warn"),
        error: write("error"),
        fatal: write("fatal"),
        child(bindings) {
            childBindings.push({ ...bindings });
            return logger;
        }
    };
    return { logger, entries, childBindings };
}

function privateAutoStartError(code: "EACCES" | "EIO"): Error {
    return Object.assign(new Error(AUTO_START_PRIVATE_CANARIES.join(" | ")), { code, errno: 5 });
}

function assertReviewedAutoStartLogs(
    capture: AutoStartLogCapture,
    expected: ReadonlyArray<{ level: LogLevel; message: string }>
): void {
    assert.deepEqual(capture.childBindings, [{ component: "AutoStartService" }]);
    assert.deepEqual(
        capture.entries,
        expected.map(entry => ({ ...entry, args: [] }))
    );
    for (const entry of capture.entries) {
        assert.equal(typeof entry.message, "string");
        assert.equal(entry.message.includes("\n"), false, "reviewed logs stay on one line");
        assert.deepEqual(entry.args, [], "each Logger call receives exactly one string");
        for (const canary of AUTO_START_PRIVATE_CANARIES) {
            assert.equal(entry.message.includes(canary), false, `private canary leaked into log: ${canary}`);
        }
    }
}

// A no-op logger whose child() returns itself — enough for the service under test.
const nullLogger: Logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return nullLogger; }
};

test("composed auto-start health classifies each fixed redacted runtime state", () => {
    let status: AutoStartRuntimeStatus = { configuredMethod: null, state: "not_reconciled" };
    let statusReads = 0;
    const composition = composeAutoStart({
        configStore: new InMemoryConfigStore(),
        configBus: new EventBus<ConfigEvents>(),
        logger: nullLogger,
        programPath: undefined,
        reconciler: {
            async apply() {},
            status: () => {
                statusReads += 1;
                return { ...status };
            }
        }
    });
    const expectedByState = {
        not_reconciled: [false, "auto-start has not reconciled", "unhealthy"],
        reconciling: [false, "auto-start reconciliation is in progress", "degraded"],
        enabled_next_login: [true, "auto-start is enabled for next login", "healthy"],
        disabled_next_login: [true, "auto-start is disabled for next login", "healthy"],
        program_unavailable: [false, "auto-start program is unavailable", "unhealthy"],
        failed: [false, "auto-start reconciliation failed", "unhealthy"],
        outcome_unconfirmed: [false, "auto-start reconciliation outcome is unconfirmed", "unhealthy"]
    } as const;
    const fixtures: AutoStartRuntimeStatus[] = [
        { configuredMethod: null, state: "not_reconciled" },
        { configuredMethod: "login-item", state: "reconciling" },
        { configuredMethod: "unset", state: "reconciling" },
        { configuredMethod: "login-item", state: "enabled_next_login" },
        { configuredMethod: "unset", state: "disabled_next_login" },
        { configuredMethod: "login-item", state: "program_unavailable" },
        { configuredMethod: "login-item", state: "failed" },
        { configuredMethod: "unset", state: "failed" },
        { configuredMethod: "login-item", state: "outcome_unconfirmed" },
        { configuredMethod: "unset", state: "outcome_unconfirmed" }
    ];

    for (const nextStatus of fixtures) {
        status = nextStatus;
        const [ok, detail, state] = expectedByState[nextStatus.state];
        const requirement = nextStatus.configuredMethod === "login-item" ? "required" : "optional";
        const readsBefore = statusReads;
        assert.deepEqual(composition.service.health?.(), {
            ok,
            detail,
            classification: { state, requirement }
        });
        assert.equal(statusReads, readsBefore + 1, `${nextStatus.state} uses one coherent snapshot`);
    }
});

/** In-memory AutoStartFs that records every call and tracks files with a Set of paths. */
function fakeFs(present: string[] = []) {
    const files = new Set(present);
    const writes: { path: string; content: string }[] = [];
    const removed: string[] = [];
    const mkdirs: string[] = [];
    const fs: AutoStartFs = {
        mkdir: async dir => void mkdirs.push(dir),
        writeFile: async (path, content) => { files.add(path); writes.push({ path, content }); },
        remove: async path => {
            if (!files.delete(path)) return false;
            removed.push(path);
            return true;
        }
    };
    return { fs, writes, removed, mkdirs, files };
}

function deferredVoid(): { promise: Promise<void>; resolve(): void } {
    let resolve!: () => void;
    const promise = new Promise<void>(done => {
        resolve = done;
    });
    return { promise, resolve };
}

const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

const AGENT_DIR = "/Users/x/Library/LaunchAgents";
const PLIST = `${AGENT_DIR}/${AUTO_START_LABEL}.plist`;

/** A real temporary LaunchAgents folder (not yet created) and a service that uses it. */
function realAutoStartFixture() {
    const root = mkdtempSync(path.join(tmpdir(), "gator-auto-start-"));
    const agentDir = path.join(root, "LaunchAgents");
    const capture = makeAutoStartLogCapture();
    const service = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: capture.logger,
        agentDir
    });
    return {
        root,
        agentDir,
        plist: path.join(agentDir, `${AUTO_START_LABEL}.plist`),
        capture,
        service,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

/** Every entry in the folder except the plist itself, such as a stage file left behind. */
function leftovers(agentDir: string): string[] {
    return readdirSync(agentDir).filter(name => name !== `${AUTO_START_LABEL}.plist`);
}

/** A failed reconciliation logs exactly one warn line, with no private value in it. */
function assertOneFailureLog(
    capture: AutoStartLogCapture,
    method: "login-item" | "disable",
    privateValues: readonly string[]
): void {
    assert.deepEqual(capture.childBindings, [{ component: "AutoStartService" }]);
    assert.equal(capture.entries.length, 1, "a failed reconciliation emits exactly one reviewed log");
    const [entry] = capture.entries;
    assert.equal(entry!.level, "warn");
    assert.ok(
        entry!.message.startsWith(`auto-start: apply failed; method=${method}; outcome=not-confirmed; `),
        entry!.message
    );
    assert.deepEqual(entry!.args, []);
    for (const value of [...AUTO_START_PRIVATE_CANARIES, ...privateValues]) {
        assert.equal(entry!.message.includes(value), false, `private value leaked into log: ${value}`);
    }
}

test("runtime status starts unreconciled and returns detached private-safe snapshots", () => {
    const f = fakeFs();
    const svc = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: nullLogger,
        agentDir: AUTO_START_PRIVATE_CANARIES[1],
        label: AUTO_START_PRIVATE_CANARIES[2],
        fs: f.fs
    });
    const snapshot = svc.status();

    assert.deepEqual(snapshot, { configuredMethod: null, state: "not_reconciled" });
    (snapshot as { configuredMethod: string | null; state: string }).configuredMethod = "private";
    (snapshot as { configuredMethod: string | null; state: string }).state = "failed";
    assert.deepEqual(svc.status(), { configuredMethod: null, state: "not_reconciled" });
    for (const canary of AUTO_START_PRIVATE_CANARIES) {
        assert.equal(JSON.stringify(svc.status()).includes(canary), false);
    }
});

test("login-item writes a plist that starts at login WITHOUT crash-restart (KeepAlive false)", async () => {
    const f = fakeFs();
    const svc = new AutoStartService({ programPath: "/Applications/Gator.app/Contents/MacOS/Gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await svc.apply("login-item");
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0]!.path, PLIST);
    assert.deepEqual(f.mkdirs, [AGENT_DIR]);
    assert.match(f.writes[0]!.content, /<string>\/Applications\/Gator\.app\/Contents\/MacOS\/Gator<\/string>/);
    assert.match(f.writes[0]!.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(f.writes[0]!.content, /<key>KeepAlive<\/key>\s*<false\/>/);
    assert.deepEqual(svc.status(), { configuredMethod: "login-item", state: "enabled_next_login" });
});

test("login-item success logs a fixed result without retaining private launch paths", async () => {
    const f = fakeFs();
    const capture = makeAutoStartLogCapture();
    const privatePlist = `${AUTO_START_PRIVATE_CANARIES[1]}/${AUTO_START_PRIVATE_CANARIES[2]}.plist`;
    const svc = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: capture.logger,
        agentDir: AUTO_START_PRIVATE_CANARIES[1],
        label: AUTO_START_PRIVATE_CANARIES[2],
        fs: f.fs
    });

    await svc.apply("login-item");

    assert.deepEqual(f.mkdirs, [AUTO_START_PRIVATE_CANARIES[1]]);
    assert.equal(f.writes[0]!.path, privatePlist);
    assert.ok(f.writes[0]!.content.includes(AUTO_START_PRIVATE_CANARIES[0]));
    assertReviewedAutoStartLogs(capture, [
        {
            level: "info",
            message: "auto-start: apply complete; method=login-item; result=enabled-next-login"
        }
    ]);
});

test("a logger failure cannot rewrite or contradict a securely observed enable result", async () => {
    const f = fakeFs();
    const loggerFailure = new Error("fixed logger failure");
    let warningCalls = 0;
    const throwingLogger: Logger = {
        trace() {},
        debug() {},
        info() {
            throw loggerFailure;
        },
        warn() {
            warningCalls += 1;
        },
        error() {},
        fatal() {},
        child() {
            return throwingLogger;
        }
    };
    const svc = new AutoStartService({
        programPath: "/Applications/Gator.app/Contents/MacOS/Gator",
        logger: throwingLogger,
        agentDir: AGENT_DIR,
        fs: f.fs
    });

    await assert.rejects(() => svc.apply("login-item"), error => {
        assert.equal(error, loggerFailure);
        return true;
    });

    assert.equal(f.files.has(PLIST), true);
    assert.deepEqual(svc.status(), { configuredMethod: "login-item", state: "enabled_next_login" });
    assert.equal(warningCalls, 0, "a logging failure is not reclassified as a reconciliation failure");
});

test("unset removes an installed plist", async () => {
    const f = fakeFs([PLIST]);
    const svc = new AutoStartService({ programPath: "/bin/gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await svc.apply("unset");
    assert.deepEqual(f.removed, [PLIST]);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(svc.status(), { configuredMethod: "unset", state: "disabled_next_login" });
});

test("an unknown private method falls back to disable without retaining the method or plist path", async () => {
    const privatePlist = `${AUTO_START_PRIVATE_CANARIES[1]}/${AUTO_START_PRIVATE_CANARIES[2]}.plist`;
    const f = fakeFs([privatePlist]);
    const capture = makeAutoStartLogCapture();
    const svc = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: capture.logger,
        agentDir: AUTO_START_PRIVATE_CANARIES[1],
        label: AUTO_START_PRIVATE_CANARIES[2],
        fs: f.fs
    });
    const privateMethod = `${AUTO_START_PRIVATE_CANARIES[3]} ${AUTO_START_PRIVATE_CANARIES[4]} ${AUTO_START_PRIVATE_CANARIES[5]}`;

    await svc.apply(privateMethod);

    assert.deepEqual(f.removed, [privatePlist]);
    assert.equal(f.writes.length, 0);
    assert.deepEqual(svc.status(), { configuredMethod: "unset", state: "disabled_next_login" });
    assert.equal(JSON.stringify(svc.status()).includes(privateMethod), false);
    assertReviewedAutoStartLogs(capture, [
        {
            level: "info",
            message: "auto-start: apply complete; method=disable; result=removed-next-login"
        }
    ]);
});

test("unset on a server that never had auto-start is a no-op (no remove, no error)", async () => {
    const f = fakeFs();
    const svc = new AutoStartService({ programPath: "/bin/gator", logger: nullLogger, agentDir: AGENT_DIR, fs: f.fs });
    await svc.apply("unset");
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(svc.status(), { configuredMethod: "unset", state: "disabled_next_login" });
});

test("no program path (headless/dev, BBD_APP_EXE unset) disables the feature — nothing is written", async () => {
    const f = fakeFs();
    const capture = makeAutoStartLogCapture();
    const svc = new AutoStartService({
        programPath: undefined,
        logger: capture.logger,
        agentDir: AUTO_START_PRIVATE_CANARIES[1],
        label: AUTO_START_PRIVATE_CANARIES[2],
        fs: f.fs
    });
    await svc.apply("login-item");
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.mkdirs, []);
    assert.deepEqual(svc.status(), { configuredMethod: "login-item", state: "program_unavailable" });
    assertReviewedAutoStartLogs(capture, [
        {
            level: "warn",
            message: "auto-start: apply skipped; method=login-item; result=program-unavailable"
        }
    ]);
});

test("enable is best-effort: a failing writeFile is swallowed, apply() never throws (daemon can't crash on config change)", async () => {
    const f = fakeFs();
    const capture = makeAutoStartLogCapture();
    const boom = privateAutoStartError("EACCES");
    f.fs.writeFile = async () => { throw boom; };
    const svc = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: capture.logger,
        agentDir: AUTO_START_PRIVATE_CANARIES[1],
        label: AUTO_START_PRIVATE_CANARIES[2],
        fs: f.fs
    });
    // Would reject if the try/catch in apply() were removed; must resolve to undefined instead.
    await assert.doesNotReject(() => svc.apply("login-item"));
    assert.deepEqual(svc.status(), { configuredMethod: "login-item", state: "failed" });
    assertReviewedAutoStartLogs(capture, [
        {
            level: "warn",
            message: "auto-start: apply failed; method=login-item; outcome=not-confirmed; code=EACCES errno=5"
        }
    ]);
});

test("disable is best-effort: a failing remove is swallowed, apply('unset') never throws", async () => {
    const privatePlist = `${AUTO_START_PRIVATE_CANARIES[1]}/${AUTO_START_PRIVATE_CANARIES[2]}.plist`;
    const f = fakeFs([privatePlist]);
    const capture = makeAutoStartLogCapture();
    f.fs.remove = async () => { throw privateAutoStartError("EIO"); };
    const svc = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: capture.logger,
        agentDir: AUTO_START_PRIVATE_CANARIES[1],
        label: AUTO_START_PRIVATE_CANARIES[2],
        fs: f.fs
    });
    await assert.doesNotReject(() => svc.apply("unset"));
    assert.deepEqual(svc.status(), { configuredMethod: "unset", state: "failed" });
    assertReviewedAutoStartLogs(capture, [
        {
            level: "warn",
            message: "auto-start: apply failed; method=disable; outcome=not-confirmed; code=EIO errno=5"
        }
    ]);
});

test("the newest admitted method owns status while an older FIFO effect settles", async () => {
    const f = fakeFs();
    const mkdirEntered = deferredVoid();
    const releaseMkdir = deferredVoid();
    const removeEntered = deferredVoid();
    const releaseRemove = deferredVoid();
    const mkdir = f.fs.mkdir;
    const remove = f.fs.remove;
    f.fs.mkdir = async dir => {
        mkdirEntered.resolve();
        await releaseMkdir.promise;
        await mkdir(dir);
    };
    f.fs.remove = async file => {
        removeEntered.resolve();
        await releaseRemove.promise;
        return remove(file);
    };
    const svc = new AutoStartService({
        programPath: "/Applications/Gator.app/Contents/MacOS/Gator",
        logger: nullLogger,
        agentDir: AGENT_DIR,
        fs: f.fs
    });

    const enabling = svc.apply("login-item");
    assert.deepEqual(svc.status(), { configuredMethod: "login-item", state: "reconciling" });
    await mkdirEntered.promise;
    const disabling = svc.apply("unset");
    assert.deepEqual(svc.status(), { configuredMethod: "unset", state: "reconciling" });

    releaseMkdir.resolve();
    await removeEntered.promise;
    await enabling;
    assert.deepEqual(
        svc.status(),
        { configuredMethod: "unset", state: "reconciling" },
        "the stale enable settlement cannot overwrite the admitted disable"
    );

    releaseRemove.resolve();
    await disabling;
    assert.deepEqual(svc.status(), { configuredMethod: "unset", state: "disabled_next_login" });
});

test("an overlapping enable then disable cannot leave a stale login item behind", async () => {
    const f = fakeFs();
    const mkdirEntered = deferredVoid();
    const releaseMkdir = deferredVoid();
    const mkdir = f.fs.mkdir;
    f.fs.mkdir = async dir => {
        mkdirEntered.resolve();
        await releaseMkdir.promise;
        await mkdir(dir);
    };
    const svc = new AutoStartService({
        programPath: "/Applications/Gator.app/Contents/MacOS/Gator",
        logger: nullLogger,
        agentDir: AGENT_DIR,
        fs: f.fs
    });

    const enabling = svc.apply("login-item");
    await mkdirEntered.promise;
    let disablingSettled = false;
    const disabling = svc.apply("unset").then(() => {
        disablingSettled = true;
    });
    await nextTurn();
    const settledBeforeEnable = disablingSettled;

    releaseMkdir.resolve();
    await Promise.all([enabling, disabling]);

    assert.equal(settledBeforeEnable, false, "the later disable must wait for the admitted enable");
    assert.equal(f.files.has(PLIST), false, "the final saved disable intent must win on disk");
    assert.deepEqual(f.removed, [PLIST]);
});

test("an overlapping disable then enable cannot remove the replacement login item", async () => {
    const f = fakeFs([PLIST]);
    const removeEntered = deferredVoid();
    const releaseRemove = deferredVoid();
    const remove = f.fs.remove;
    f.fs.remove = async file => {
        removeEntered.resolve();
        await releaseRemove.promise;
        return remove(file);
    };
    const svc = new AutoStartService({
        programPath: "/Applications/Gator.app/Contents/MacOS/Gator",
        logger: nullLogger,
        agentDir: AGENT_DIR,
        fs: f.fs
    });

    const disabling = svc.apply("unset");
    await removeEntered.promise;
    let enablingSettled = false;
    const enabling = svc.apply("login-item").then(() => {
        enablingSettled = true;
    });
    await nextTurn();
    const writesBeforeDisable = f.writes.length;
    const settledBeforeDisable = enablingSettled;

    releaseRemove.resolve();
    await Promise.all([disabling, enabling]);

    assert.equal(writesBeforeDisable, 0, "the replacement write must wait for removal to finish");
    assert.equal(settledBeforeDisable, false, "the later enable must retain its FIFO lease");
    assert.equal(f.files.has(PLIST), true, "the final saved enable intent must win on disk");
    assert.equal(f.writes.length, 1);
    assert.deepEqual(svc.status(), { configuredMethod: "login-item", state: "enabled_next_login" });
});

test("rapid enable-disable-enable reconciliation stays ordered and ends enabled", async () => {
    const f = fakeFs();
    const firstMkdirEntered = deferredVoid();
    const releaseFirstMkdir = deferredVoid();
    const operations: string[] = [];
    const mkdir = f.fs.mkdir;
    const writeFile = f.fs.writeFile;
    const remove = f.fs.remove;
    let mkdirAttempt = 0;
    let writeAttempt = 0;
    f.fs.mkdir = async dir => {
        const attempt = ++mkdirAttempt;
        operations.push(`mkdir-${attempt}-start`);
        if (attempt === 1) {
            firstMkdirEntered.resolve();
            await releaseFirstMkdir.promise;
        }
        await mkdir(dir);
        operations.push(`mkdir-${attempt}-end`);
    };
    f.fs.writeFile = async (file, content) => {
        operations.push(`write-${++writeAttempt}`);
        await writeFile(file, content);
    };
    f.fs.remove = async file => {
        operations.push("remove");
        return remove(file);
    };
    const svc = new AutoStartService({
        programPath: "/Applications/Gator.app/Contents/MacOS/Gator",
        logger: nullLogger,
        agentDir: AGENT_DIR,
        fs: f.fs
    });

    const firstEnable = svc.apply("login-item");
    await firstMkdirEntered.promise;
    const disable = svc.apply("unset");
    const finalEnable = svc.apply("login-item");
    await nextTurn();
    const operationsBeforeRelease = [...operations];

    releaseFirstMkdir.resolve();
    await Promise.all([firstEnable, disable, finalEnable]);

    assert.deepEqual(
        operationsBeforeRelease,
        ["mkdir-1-start"],
        "no later filesystem reconciliation may overlap the first admitted request"
    );
    assert.deepEqual(operations, [
        "mkdir-1-start",
        "mkdir-1-end",
        "write-1",
        "remove",
        "mkdir-2-start",
        "mkdir-2-end",
        "write-2"
    ]);
    assert.equal(f.files.has(PLIST), true);
});

test("a failed queued reconciliation does not poison the later FIFO work", async () => {
    const f = fakeFs();
    const capture = makeAutoStartLogCapture();
    const firstWriteEntered = deferredVoid();
    const releaseFirstWrite = deferredVoid();
    const writeFile = f.fs.writeFile;
    let attempts = 0;
    f.fs.writeFile = async (file, content) => {
        attempts += 1;
        if (attempts === 1) {
            firstWriteEntered.resolve();
            await releaseFirstWrite.promise;
            throw privateAutoStartError("EACCES");
        }
        await writeFile(file, content);
    };
    const svc = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: capture.logger,
        agentDir: AUTO_START_PRIVATE_CANARIES[1],
        label: AUTO_START_PRIVATE_CANARIES[2],
        fs: f.fs
    });

    const failedEnable = svc.apply("login-item");
    await firstWriteEntered.promise;
    const retryEnable = svc.apply("login-item");
    await nextTurn();
    const attemptsBeforeFailure = attempts;

    releaseFirstWrite.resolve();
    await Promise.all([failedEnable, retryEnable]);

    assert.equal(attemptsBeforeFailure, 1, "the retry cannot overtake the failing write");
    assert.equal(attempts, 2, "the neutral queue tail must admit the retry after failure");
    assert.equal(
        f.files.has(`${AUTO_START_PRIVATE_CANARIES[1]}/${AUTO_START_PRIVATE_CANARIES[2]}.plist`),
        true
    );
    assert.deepEqual(svc.status(), { configuredMethod: "login-item", state: "enabled_next_login" });
    assertReviewedAutoStartLogs(capture, [
        {
            level: "warn",
            message: "auto-start: apply failed; method=login-item; outcome=not-confirmed; code=EACCES errno=5"
        },
        {
            level: "info",
            message: "auto-start: apply complete; method=login-item; result=enabled-next-login"
        }
    ]);
});

test("an escaped rejection reaches its caller without poisoning the later FIFO operation", async () => {
    const f = fakeFs();
    const firstWriteEntered = deferredVoid();
    const releaseFirstWrite = deferredVoid();
    const writeFile = f.fs.writeFile;
    const escapedLoggerFailure = new Error("fixed logger failure");
    let attempts = 0;
    let warnCalls = 0;
    f.fs.writeFile = async (file, content) => {
        attempts += 1;
        if (attempts === 1) {
            firstWriteEntered.resolve();
            await releaseFirstWrite.promise;
            throw privateAutoStartError("EACCES");
        }
        await writeFile(file, content);
    };
    const throwingLogger: Logger = {
        trace() {},
        debug() {},
        info() {},
        warn() {
            warnCalls += 1;
            if (warnCalls === 1) throw escapedLoggerFailure;
        },
        error() {},
        fatal() {},
        child() {
            return throwingLogger;
        }
    };
    const svc = new AutoStartService({
        programPath: "/Applications/Gator.app/Contents/MacOS/Gator",
        logger: throwingLogger,
        agentDir: AGENT_DIR,
        fs: f.fs
    });

    const firstEnable = svc.apply("login-item");
    await firstWriteEntered.promise;
    let retrySettled = false;
    const retryEnable = svc.apply("login-item").then(() => {
        retrySettled = true;
    });
    await nextTurn();
    const attemptsBeforeFailure = attempts;
    const retrySettledBeforeFailure = retrySettled;
    const firstOutcome = assert.rejects(firstEnable, error => {
        assert.equal(error, escapedLoggerFailure, "the first caller observes its exact escaped rejection");
        return true;
    });

    releaseFirstWrite.resolve();
    await firstOutcome;
    await retryEnable;

    assert.equal(attemptsBeforeFailure, 1, "the later operation must not start before the rejection");
    assert.equal(retrySettledBeforeFailure, false);
    assert.equal(attempts, 2, "the rejection-neutral tail admits later work");
    assert.equal(f.files.has(PLIST), true, "the later saved enable intent reaches disk");
});

/** The plist the service writes for AUTO_START_PRIVATE_CANARIES[0], byte for byte. */
const EXPECTED_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.gator.server</string>
    <key>ProgramArguments</key>
    <array>
        <string>/Users/private/Applications/PRIVATE-Gator.app/Contents/MacOS/PRIVATE-Gator</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
</dict>
</plist>
`;

test("a real enable writes one exclusive, no-follow 0644 stage, syncs it, then renames it over the plist", async () => {
    const d = realAutoStartFixture();
    const originalOpen = fsp.open;
    const originalRename = fsp.rename;
    const mutableFsp = fsp as { open: typeof fsp.open; rename: typeof fsp.rename };
    const opened: Array<{ path: string; flags: unknown; mode: unknown }> = [];
    const events: string[] = [];
    try {
        mutableFsp.open = (async (...args: Parameters<typeof fsp.open>) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            opened.push({ path: String(args[0]), flags: args[1], mode: args[2] });
            const sync = handle.sync.bind(handle);
            const close = handle.close.bind(handle);
            Object.defineProperties(handle, {
                sync: { configurable: true, value: async () => { events.push("sync"); await sync(); } },
                close: { configurable: true, value: async () => { events.push("close"); await close(); } }
            });
            return handle;
        }) as typeof fsp.open;
        mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
            events.push("rename");
            await Reflect.apply(originalRename, fsp, args);
        }) as typeof fsp.rename;
        const info = d.capture.logger.info;
        d.capture.logger.info = (message: string, ...args: unknown[]) => {
            events.push("info");
            info(message, ...args);
        };
        // An older plist with other content is replaced.
        mkdirSync(d.agentDir);
        writeFileSync(d.plist, "PRIOR_AUTO_START_CONTENT", { mode: 0o600 });

        await d.service.apply("login-item");

        assert.equal(readFileSync(d.plist, "utf8"), EXPECTED_PLIST);
        assert.equal(lstatSync(d.plist).isFile(), true);
        assert.equal(lstatSync(d.plist).mode & 0o777, 0o644);
        assert.deepEqual(leftovers(d.agentDir), [], "no stage file is left behind");
        assert.equal(opened.length, 1, "exactly one stage file is opened");
        const stage = opened[0]!;
        assert.equal(path.dirname(stage.path), d.agentDir);
        assert.match(path.basename(stage.path), /^\.com\.gator\.server\.plist\.\d+\.[0-9a-f-]{36}\.partial$/);
        const flags = Number(stage.flags);
        for (const flag of [fs.constants.O_WRONLY, fs.constants.O_CREAT, fs.constants.O_EXCL, fs.constants.O_NOFOLLOW]) {
            assert.equal((flags & flag) !== 0, true, `stage open flag ${flag}`);
        }
        assert.equal(stage.mode, 0o644);
        assert.deepEqual(events, ["sync", "close", "rename", "info"]);
        assert.deepEqual(d.service.status(), { configuredMethod: "login-item", state: "enabled_next_login" });
        assertReviewedAutoStartLogs(d.capture, [
            { level: "info", message: "auto-start: apply complete; method=login-item; result=enabled-next-login" }
        ]);
    } finally {
        mutableFsp.open = originalOpen;
        mutableFsp.rename = originalRename;
        d.cleanup();
    }
});

test("a real disable removes the plist, and a missing folder or plist is a quiet no-op", async () => {
    const d = realAutoStartFixture();
    try {
        await d.service.apply("unset");
        assert.deepEqual(d.capture.entries, [], "no folder: nothing to remove and nothing to log");
        assert.deepEqual(d.service.status(), { configuredMethod: "unset", state: "disabled_next_login" });

        mkdirSync(d.agentDir);
        await d.service.apply("unset");
        assert.deepEqual(d.capture.entries, [], "no plist: nothing to remove and nothing to log");

        await d.service.apply("login-item");
        await d.service.apply("unset");
        assert.deepEqual(readdirSync(d.agentDir), [], "the plist is gone");
        assert.deepEqual(d.service.status(), { configuredMethod: "unset", state: "disabled_next_login" });
        assertReviewedAutoStartLogs(d.capture, [
            { level: "info", message: "auto-start: apply complete; method=login-item; result=enabled-next-login" },
            { level: "info", message: "auto-start: apply complete; method=disable; result=removed-next-login" }
        ]);
    } finally {
        d.cleanup();
    }
});

test("a symlink in place of the plist is never followed: disable refuses it, enable replaces the link", async () => {
    const d = realAutoStartFixture();
    const outside = path.join(d.root, "outside.plist");
    const canary = "PRIVATE_AUTO_START_OUTSIDE_CANARY";
    try {
        mkdirSync(d.agentDir);
        writeFileSync(outside, canary);
        symlinkSync(outside, d.plist);

        await d.service.apply("unset");
        assert.equal(lstatSync(d.plist).isSymbolicLink(), true, "disable leaves the link in place");
        assert.equal(readFileSync(outside, "utf8"), canary);
        assert.deepEqual(d.service.status(), { configuredMethod: "unset", state: "failed" });
        assertOneFailureLog(d.capture, "disable", [d.root, outside, canary]);

        await d.service.apply("login-item");
        assert.equal(lstatSync(d.plist).isSymbolicLink(), false, "enable replaces the link itself");
        assert.equal(readFileSync(d.plist, "utf8"), EXPECTED_PLIST);
        assert.equal(readFileSync(outside, "utf8"), canary, "nothing is written through the link");
        assert.deepEqual(leftovers(d.agentDir), []);
        assert.deepEqual(d.service.status(), { configuredMethod: "login-item", state: "enabled_next_login" });
    } finally {
        d.cleanup();
    }
});

test("a real enable that cannot rename keeps what was there, removes its stage, and reports failed", async () => {
    const d = realAutoStartFixture();
    try {
        // A folder where the plist belongs: the stage is written, but renaming it over the folder fails.
        mkdirSync(d.plist, { recursive: true });
        writeFileSync(path.join(d.plist, "kept"), "kept");

        await d.service.apply("login-item");

        assert.equal(readFileSync(path.join(d.plist, "kept"), "utf8"), "kept");
        assert.deepEqual(leftovers(d.agentDir), [], "the stage file is removed");
        assert.deepEqual(d.service.status(), { configuredMethod: "login-item", state: "failed" });
        assertOneFailureLog(d.capture, "login-item", [d.root]);
    } finally {
        d.cleanup();
    }
});
