import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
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
    "/Users/private/Library/Logs/PRIVATE-auto-start.stdout.log",
    "/Users/private/Library/Logs/PRIVATE-auto-start.stderr.log",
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

function nativeAutoStartFixture() {
    const root = mkdtempSync(path.join(tmpdir(), "gator-auto-start-"));
    const agentDir = path.join(root, "LaunchAgents");
    const plist = path.join(agentDir, `${AUTO_START_LABEL}.plist`);
    const capture = makeAutoStartLogCapture();
    const service = new AutoStartService({
        programPath: AUTO_START_PRIVATE_CANARIES[0],
        logger: capture.logger,
        agentDir
    });
    return {
        root,
        agentDir,
        plist,
        capture,
        service,
        cleanup: () => rmSync(root, { recursive: true, force: true })
    };
}

function isRandomAgentStage(filePath: unknown, finalName = `${AUTO_START_LABEL}.plist`): boolean {
    if (typeof filePath !== "string") return false;
    const base = path.basename(filePath);
    return base.startsWith(`.${finalName}.`) && base.endsWith(".partial");
}

function randomAgentStages(agentDir: string): string[] {
    if (!existsSync(agentDir)) return [];
    return readdirSync(agentDir).filter(name => isRandomAgentStage(name));
}

function assertNativeInstallFailure(
    capture: AutoStartLogCapture,
    options: { commitPhase?: boolean; privateValues?: readonly string[] } = {}
): void {
    assert.deepEqual(capture.childBindings, [{ component: "AutoStartService" }]);
    assert.equal(capture.entries.length, 1, "a failed install emits exactly one reviewed log");
    const [entry] = capture.entries;
    assert.equal(entry!.level, "warn");
    assert.match(
        entry!.message,
        /^auto-start: apply failed; method=login-item; outcome=not-confirmed; /
    );
    assert.equal(entry!.message.includes("result=enabled-next-login"), false);
    assert.equal(entry!.message.includes("phase=commit"), options.commitPhase === true);
    assert.equal(entry!.message.includes("\n"), false);
    assert.deepEqual(entry!.args, []);
    for (const value of [...AUTO_START_PRIVATE_CANARIES, ...(options.privateValues ?? [])]) {
        assert.equal(entry!.message.includes(value), false, `private value leaked into log: ${value}`);
    }
}

function assertNativeDisableFailure(
    capture: AutoStartLogCapture,
    options: { commitPhase?: boolean; privateValues?: readonly string[] } = {}
): void {
    assert.deepEqual(capture.childBindings, [{ component: "AutoStartService" }]);
    assert.equal(capture.entries.length, 1, "a failed removal emits exactly one reviewed log");
    const [entry] = capture.entries;
    assert.equal(entry!.level, "warn");
    assert.match(entry!.message, /^auto-start: apply failed; method=disable; outcome=not-confirmed; /);
    assert.equal(entry!.message.includes("result=removed-next-login"), false);
    assert.equal(entry!.message.includes("phase=commit"), options.commitPhase === true);
    assert.equal(entry!.message.includes("\n"), false);
    assert.deepEqual(entry!.args, []);
    for (const value of [...AUTO_START_PRIVATE_CANARIES, ...(options.privateValues ?? [])]) {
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
        stdoutPath: AUTO_START_PRIVATE_CANARIES[3],
        stderrPath: AUTO_START_PRIVATE_CANARIES[4],
        fs: f.fs
    });

    await svc.apply("login-item");

    assert.deepEqual(f.mkdirs, [AUTO_START_PRIVATE_CANARIES[1]]);
    assert.equal(f.writes[0]!.path, privatePlist);
    assert.ok(f.writes[0]!.content.includes(AUTO_START_PRIVATE_CANARIES[0]));
    assert.ok(f.writes[0]!.content.includes(AUTO_START_PRIVATE_CANARIES[3]));
    assert.ok(f.writes[0]!.content.includes(AUTO_START_PRIVATE_CANARIES[4]));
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
    const privateMethod = `${AUTO_START_PRIVATE_CANARIES[5]} ${AUTO_START_PRIVATE_CANARIES[6]} ${AUTO_START_PRIVATE_CANARIES[7]}`;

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

test("native disable rejects a symlinked agent directory without deleting its outside plist", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-auto-start-disable-dir-link-"));
    const outside = path.join(root, "outside");
    const agentDir = path.join(root, "LaunchAgents");
    const outsidePlist = path.join(outside, `${AUTO_START_LABEL}.plist`);
    const canary = "PRIVATE_AUTO_START_DISABLE_OUTSIDE_CANARY";
    const capture = makeAutoStartLogCapture();
    try {
        mkdirSync(outside);
        writeFileSync(outsidePlist, canary, { mode: 0o644 });
        symlinkSync(outside, agentDir);
        const service = new AutoStartService({
            programPath: "/bin/gator",
            logger: capture.logger,
            agentDir
        });

        await service.apply("unset");

        assert.equal(existsSync(outsidePlist), true, "disable must not follow the agent-directory symlink");
        assert.equal(readFileSync(outsidePlist, "utf8"), canary);
        assert.equal(lstatSync(agentDir).isSymbolicLink(), true);
        assert.equal(capture.entries.some(entry => entry.level === "info"), false, "unsafe removal cannot log success");
        assert.equal(capture.entries.length, 1);
        assert.equal(capture.entries[0]?.level, "warn");
        assert.match(capture.entries[0]?.message ?? "", /method=disable; outcome=not-confirmed/);
        for (const privateValue of [root, outside, agentDir, outsidePlist, canary]) {
            assert.equal(JSON.stringify(capture.entries).includes(privateValue), false);
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("native disable treats only a missing directory or plist as a quiet no-op", async () => {
    const d = nativeAutoStartFixture();
    try {
        await d.service.apply("unset");
        assert.deepEqual(d.capture.entries, []);

        mkdirSync(d.agentDir);
        await d.service.apply("unset");
        assert.deepEqual(d.capture.entries, []);
    } finally {
        d.cleanup();
    }
});

test("native disable rejects unsafe final entries without deleting them or their targets", async t => {
    for (const kind of ["symlink", "hardlink", "fifo", "directory"] as const) {
        await t.test(kind, async () => {
            const d = nativeAutoStartFixture();
            const outside = path.join(d.root, `disable-outside-${kind}`);
            const canary = `PRIVATE_AUTO_START_DISABLE_${kind.toUpperCase()}_CANARY`;
            try {
                mkdirSync(d.agentDir);
                if (kind === "symlink") {
                    writeFileSync(outside, canary, { mode: 0o640 });
                    symlinkSync(outside, d.plist);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary, { mode: 0o640 });
                    linkSync(outside, d.plist);
                } else if (kind === "fifo") {
                    const made = spawnSync("mkfifo", [d.plist]);
                    assert.equal(made.status, 0, made.stderr.toString());
                } else {
                    mkdirSync(d.plist);
                    writeFileSync(path.join(d.plist, "canary"), canary, { mode: 0o640 });
                }

                await d.service.apply("unset");

                if (kind === "symlink") {
                    assert.equal(lstatSync(d.plist).isSymbolicLink(), true);
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else if (kind === "hardlink") {
                    assert.equal(statSync(d.plist).nlink, 2);
                    assert.equal(readFileSync(d.plist, "utf8"), canary);
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else if (kind === "fifo") {
                    assert.equal(lstatSync(d.plist).isFIFO(), true);
                } else {
                    assert.equal(readFileSync(path.join(d.plist, "canary"), "utf8"), canary);
                }
                assertNativeDisableFailure(d.capture, {
                    privateValues: [d.root, d.agentDir, d.plist, outside, canary]
                });
            } finally {
                d.cleanup();
            }
        });
    }
});

test("native disable does not misclassify inspection errors as a missing login item", async t => {
    for (const code of ["EACCES", "EIO"] as const) {
        await t.test(code, async () => {
            const d = nativeAutoStartFixture();
            const prior = `PRIVATE_AUTO_START_DISABLE_${code}_PRIOR`;
            const originalLstat = fsp.lstat;
            const mutableFsp = fsp as { lstat: typeof fsp.lstat };
            let injected = false;
            try {
                mkdirSync(d.agentDir);
                writeFileSync(d.plist, prior, { mode: 0o644 });
                mutableFsp.lstat = (async (...args: Parameters<typeof fsp.lstat>) => {
                    if (!injected && path.resolve(String(args[0])) === path.resolve(d.agentDir)) {
                        injected = true;
                        throw privateAutoStartError(code);
                    }
                    return Reflect.apply(originalLstat, fsp, args);
                }) as typeof fsp.lstat;

                await d.service.apply("unset");

                assert.equal(injected, true);
                assert.equal(readFileSync(d.plist, "utf8"), prior);
                assertNativeDisableFailure(d.capture, {
                    privateValues: [d.root, d.agentDir, d.plist, prior]
                });
            } finally {
                mutableFsp.lstat = originalLstat;
                d.cleanup();
            }
        });
    }
});

test("native disable rejects final and directory identity swaps before unlink", async t => {
    await t.test("same-size final replacement after descriptor open", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIVATE_AUTO_START_DISABLE_FINAL_PRIOR";
        const decoy = "PRIVATE_AUTO_START_DISABLE_FINAL_DECOY";
        const movedPrior = `${d.plist}.owned`;
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let swapped = false;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            const canonicalPlist = path.join(realpathSync(d.agentDir), path.basename(d.plist));
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (path.resolve(String(args[0])) === canonicalPlist) {
                    const originalStat = handle.stat.bind(handle);
                    Object.defineProperty(handle, "stat", {
                        configurable: true,
                        value: async (...statArgs: unknown[]) => {
                            if (!swapped) {
                                swapped = true;
                                renameSync(d.plist, movedPrior);
                                writeFileSync(d.plist, decoy.padEnd(prior.length, "x").slice(0, prior.length), { mode: 0o640 });
                            }
                            return Reflect.apply(originalStat, handle, statArgs);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("unset");

            assert.equal(swapped, true);
            assert.equal(readFileSync(movedPrior, "utf8"), prior);
            assert.equal(readFileSync(d.plist, "utf8"), decoy.padEnd(prior.length, "x").slice(0, prior.length));
            assert.equal(lstatSync(d.plist).mode & 0o777, 0o640);
            assertNativeDisableFailure(d.capture, {
                privateValues: [d.root, d.plist, movedPrior, prior, decoy]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("agent directory replacement after target open", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIVATE_AUTO_START_DISABLE_DIRECTORY_PRIOR";
        const replacementCanary = "PRIVATE_AUTO_START_DISABLE_DIRECTORY_REPLACEMENT";
        const movedDirectory = path.join(d.root, "LaunchAgents-owned");
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let swapped = false;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            const canonicalPlist = path.join(realpathSync(d.agentDir), path.basename(d.plist));
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (path.resolve(String(args[0])) === canonicalPlist) {
                    const originalStat = handle.stat.bind(handle);
                    Object.defineProperty(handle, "stat", {
                        configurable: true,
                        value: async (...statArgs: unknown[]) => {
                            if (!swapped) {
                                swapped = true;
                                renameSync(d.agentDir, movedDirectory);
                                mkdirSync(d.agentDir);
                                writeFileSync(path.join(d.agentDir, "canary"), replacementCanary, { mode: 0o640 });
                            }
                            return Reflect.apply(originalStat, handle, statArgs);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("unset");

            assert.equal(swapped, true);
            assert.equal(readFileSync(path.join(movedDirectory, path.basename(d.plist)), "utf8"), prior);
            assert.equal(readFileSync(path.join(d.agentDir, "canary"), "utf8"), replacementCanary);
            assertNativeDisableFailure(d.capture, {
                privateValues: [d.root, d.agentDir, movedDirectory, d.plist, prior, replacementCanary]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });
});

test("native disable classifies every ambiguous post-unlink result without deleting a replacement", async t => {
    await t.test("unlink commits and then rejects", async () => {
        const d = nativeAutoStartFixture();
        const privateCanary = "PRIVATE_AUTO_START_DISABLE_UNLINK_REJECTION";
        const originalUnlink = fsp.unlink;
        const mutableFsp = fsp as { unlink: typeof fsp.unlink };
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, "installed", { mode: 0o644 });
            mutableFsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
                await Reflect.apply(originalUnlink, fsp, args);
                throw new Error(privateCanary);
            }) as typeof fsp.unlink;

            await d.service.apply("unset");

            assert.equal(existsSync(d.plist), false);
            assert.deepEqual(d.service.status(), {
                configuredMethod: "unset",
                state: "outcome_unconfirmed"
            });
            assertNativeDisableFailure(d.capture, {
                commitPhase: true,
                privateValues: [d.root, d.plist, privateCanary]
            });
        } finally {
            mutableFsp.unlink = originalUnlink;
            d.cleanup();
        }
    });

    await t.test("another file appears after unlink", async () => {
        const d = nativeAutoStartFixture();
        const decoy = "PRIVATE_AUTO_START_DISABLE_POST_UNLINK_DECOY";
        const originalUnlink = fsp.unlink;
        const mutableFsp = fsp as { unlink: typeof fsp.unlink };
        let replaced = false;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, "installed", { mode: 0o644 });
            mutableFsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
                await Reflect.apply(originalUnlink, fsp, args);
                if (!replaced) {
                    replaced = true;
                    writeFileSync(d.plist, decoy, { mode: 0o640 });
                }
            }) as typeof fsp.unlink;

            await d.service.apply("unset");

            assert.equal(replaced, true);
            assert.equal(readFileSync(d.plist, "utf8"), decoy);
            assert.equal(lstatSync(d.plist).mode & 0o777, 0o640);
            assertNativeDisableFailure(d.capture, {
                commitPhase: true,
                privateValues: [d.root, d.plist, decoy]
            });
        } finally {
            mutableFsp.unlink = originalUnlink;
            d.cleanup();
        }
    });

    for (const failurePoint of ["directory-sync", "target-close", "directory-close"] as const) {
        await t.test(failurePoint, async () => {
            const d = nativeAutoStartFixture();
            const privateCanary = `PRIVATE_AUTO_START_DISABLE_${failurePoint.toUpperCase()}_ERROR`;
            const originalOpen = fsp.open;
            const mutableFsp = fsp as { open: typeof fsp.open };
            let injectedCalls = 0;
            try {
                mkdirSync(d.agentDir);
                writeFileSync(d.plist, "installed", { mode: 0o644 });
                const canonicalDirectory = realpathSync(d.agentDir);
                const canonicalPlist = path.join(canonicalDirectory, path.basename(d.plist));
                mutableFsp.open = (async (...args: unknown[]) => {
                    const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                    const openedPath = path.resolve(String(args[0]));
                    if (failurePoint === "directory-sync" && openedPath === canonicalDirectory) {
                        Object.defineProperty(handle, "sync", {
                            configurable: true,
                            value: async () => {
                                injectedCalls += 1;
                                throw new Error(privateCanary);
                            }
                        });
                    }
                    if (
                        (failurePoint === "target-close" && openedPath === canonicalPlist) ||
                        (failurePoint === "directory-close" && openedPath === canonicalDirectory)
                    ) {
                        const originalClose = handle.close.bind(handle);
                        Object.defineProperty(handle, "close", {
                            configurable: true,
                            value: async () => {
                                injectedCalls += 1;
                                await originalClose();
                                throw new Error(privateCanary);
                            }
                        });
                    }
                    return handle;
                }) as typeof fsp.open;

                await d.service.apply("unset");

                assert.equal(injectedCalls, 1);
                assert.equal(existsSync(d.plist), false);
                assertNativeDisableFailure(d.capture, {
                    commitPhase: true,
                    privateValues: [d.root, d.plist, privateCanary]
                });
            } finally {
                mutableFsp.open = originalOpen;
                d.cleanup();
            }
        });
    }
});

test("native disable verifies and syncs the exact opened plist before logging success", async () => {
    const d = nativeAutoStartFixture();
    const originalOpen = fsp.open;
    const originalUnlink = fsp.unlink;
    const mutableFsp = fsp as { open: typeof fsp.open; unlink: typeof fsp.unlink };
    const events: string[] = [];
    let targetFlags = 0;
    let targetMode: unknown;
    let targetCloseCalls = 0;
    let directoryCloseCalls = 0;
    let directorySyncCalls = 0;
    let targetLinksBeforeClose: bigint | undefined;
    try {
        mkdirSync(d.agentDir);
        writeFileSync(d.plist, "installed", { mode: 0o644 });
        const canonicalDirectory = realpathSync(d.agentDir);
        const canonicalPlist = path.join(canonicalDirectory, path.basename(d.plist));
        const originalInfo = d.capture.logger.info.bind(d.capture.logger);
        d.capture.logger.info = (message: string, ...args: unknown[]) => {
            events.push("info");
            originalInfo(message, ...args);
        };
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const openedPath = path.resolve(String(args[0]));
            const originalClose = handle.close.bind(handle);
            if (openedPath === canonicalPlist) {
                targetFlags = Number(args[1]);
                targetMode = args[2];
                Object.defineProperty(handle, "close", {
                    configurable: true,
                    value: async () => {
                        targetCloseCalls += 1;
                        targetLinksBeforeClose = (await handle.stat({ bigint: true })).nlink;
                        await originalClose();
                        events.push("target-close");
                    }
                });
            } else if (openedPath === canonicalDirectory) {
                const originalSync = handle.sync.bind(handle);
                Object.defineProperties(handle, {
                    sync: {
                        configurable: true,
                        value: async () => {
                            directorySyncCalls += 1;
                            await originalSync();
                            events.push("directory-sync");
                        }
                    },
                    close: {
                        configurable: true,
                        value: async () => {
                            directoryCloseCalls += 1;
                            await originalClose();
                            events.push("directory-close");
                        }
                    }
                });
            }
            return handle;
        }) as typeof fsp.open;
        mutableFsp.unlink = (async (...args: Parameters<typeof fsp.unlink>) => {
            await Reflect.apply(originalUnlink, fsp, args);
            events.push("unlink");
        }) as typeof fsp.unlink;

        await d.service.apply("unset");

        assert.equal(existsSync(d.plist), false);
        assert.equal((targetFlags & fs.constants.O_NONBLOCK) !== 0, true);
        const expectedNoFollow = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;
        assert.equal((targetFlags & expectedNoFollow) !== 0, true);
        assert.equal((targetFlags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0, true);
        assert.equal(targetMode, undefined, "a read-only verification open never mutates plist mode");
        assert.equal(targetLinksBeforeClose, 0n, "the held inode is proven unlinked before close");
        assert.equal(targetCloseCalls, 1);
        assert.equal(directorySyncCalls, 1);
        assert.equal(directoryCloseCalls, 1);
        assert.deepEqual(events, ["unlink", "directory-sync", "target-close", "directory-close", "info"]);
        assertReviewedAutoStartLogs(d.capture, [
            {
                level: "info",
                message: "auto-start: apply complete; method=disable; result=removed-next-login"
            }
        ]);
    } finally {
        mutableFsp.open = originalOpen;
        mutableFsp.unlink = originalUnlink;
        d.cleanup();
    }
});

test("native install rejects unsafe final entries without touching their targets", async t => {
    for (const kind of ["symlink", "hardlink", "fifo", "directory"] as const) {
        await t.test(kind, async () => {
            const d = nativeAutoStartFixture();
            const outside = path.join(d.root, `outside-${kind}`);
            const canary = `PRIVATE_AUTO_START_${kind.toUpperCase()}_CANARY`;
            let fifoReader: Awaited<ReturnType<typeof fsp.open>> | undefined;
            try {
                mkdirSync(d.agentDir);
                if (kind === "symlink") {
                    writeFileSync(outside, canary, { mode: 0o600 });
                    symlinkSync(outside, d.plist);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary, { mode: 0o600 });
                    linkSync(outside, d.plist);
                } else if (kind === "fifo") {
                    const made = spawnSync("mkfifo", [d.plist]);
                    assert.equal(made.status, 0, made.stderr.toString());
                    fifoReader = await fsp.open(d.plist, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
                } else {
                    mkdirSync(d.plist);
                    writeFileSync(path.join(d.plist, "canary"), canary);
                }

                await d.service.apply("login-item");

                if (kind === "symlink" || kind === "hardlink") {
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else if (kind === "fifo") {
                    assert.equal(lstatSync(d.plist).isFIFO(), true);
                } else {
                    assert.equal(readFileSync(path.join(d.plist, "canary"), "utf8"), canary);
                }
                assert.deepEqual(randomAgentStages(d.agentDir), []);
                assertNativeInstallFailure(d.capture, {
                    privateValues: [d.root, d.agentDir, d.plist, outside, canary]
                });
            } finally {
                if (fifoReader) await fifoReader.close();
                d.cleanup();
            }
        });
    }
});

test("native install rejects a planted agent-directory symlink without writing through it", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "gator-auto-start-dir-link-"));
    const outside = path.join(root, "outside");
    const agentDir = path.join(root, "LaunchAgents");
    const outsideCanary = path.join(outside, "canary");
    const capture = makeAutoStartLogCapture();
    try {
        mkdirSync(outside);
        writeFileSync(outsideCanary, "PRIVATE_AUTO_START_AGENT_DIR_CANARY");
        symlinkSync(outside, agentDir);
        const service = new AutoStartService({
            programPath: AUTO_START_PRIVATE_CANARIES[0],
            logger: capture.logger,
            agentDir
        });

        await service.apply("login-item");

        assert.equal(readFileSync(outsideCanary, "utf8"), "PRIVATE_AUTO_START_AGENT_DIR_CANARY");
        assert.equal(existsSync(path.join(outside, `${AUTO_START_LABEL}.plist`)), false);
        assertNativeInstallFailure(capture, {
            privateValues: [root, outside, agentDir, "PRIVATE_AUTO_START_AGENT_DIR_CANARY"]
        });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("legacy predictable partial entries stay inert while the random stage commits", async t => {
    for (const kind of ["symlink", "hardlink", "fifo"] as const) {
        await t.test(kind, async () => {
            const d = nativeAutoStartFixture();
            const legacyPartial = `${d.plist}.partial`;
            const outside = path.join(d.root, `legacy-outside-${kind}`);
            const canary = `PRIVATE_AUTO_START_LEGACY_${kind.toUpperCase()}_CANARY`;
            try {
                mkdirSync(d.agentDir);
                if (kind === "symlink") {
                    writeFileSync(outside, canary, { mode: 0o600 });
                    symlinkSync(outside, legacyPartial);
                } else if (kind === "hardlink") {
                    writeFileSync(outside, canary, { mode: 0o600 });
                    linkSync(outside, legacyPartial);
                } else {
                    const made = spawnSync("mkfifo", [legacyPartial]);
                    assert.equal(made.status, 0, made.stderr.toString());
                }

                await d.service.apply("login-item");

                if (kind === "symlink" || kind === "hardlink") {
                    assert.equal(readFileSync(outside, "utf8"), canary);
                } else {
                    assert.equal(lstatSync(legacyPartial).isFIFO(), true);
                }
                assert.ok(lstatSync(legacyPartial));
                assert.match(readFileSync(d.plist, "utf8"), /<key>RunAtLoad<\/key>\s*<true\/>/);
                assert.deepEqual(randomAgentStages(d.agentDir), []);
                assertReviewedAutoStartLogs(d.capture, [
                    {
                        level: "info",
                        message: "auto-start: apply complete; method=login-item; result=enabled-next-login"
                    }
                ]);
            } finally {
                d.cleanup();
            }
        });
    }
});

test("native install completes short writes and rejects zero progress before replacement", async t => {
    await t.test("short positive write", async () => {
        const d = nativeAutoStartFixture();
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let writeCalls = 0;
        try {
            mkdirSync(d.agentDir);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomAgentStage(args[0])) {
                    const originalWrite = handle.write.bind(handle);
                    Object.defineProperty(handle, "write", {
                        configurable: true,
                        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
                            writeCalls += 1;
                            const bounded = writeCalls === 1 ? Math.max(1, Math.floor(length / 2)) : length;
                            return originalWrite(buffer, offset, bounded, position);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.ok(writeCalls >= 2, "a short descriptor write is completed by another write");
            assert.match(readFileSync(d.plist, "utf8"), /<key>RunAtLoad<\/key>\s*<true\/>/);
            assert.deepEqual(randomAgentStages(d.agentDir), []);
            assertReviewedAutoStartLogs(d.capture, [
                {
                    level: "info",
                    message: "auto-start: apply complete; method=login-item; result=enabled-next-login"
                }
            ]);
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("zero write", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIOR_AUTO_START_ZERO_WRITE_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let stageCloseCalls = 0;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomAgentStage(args[0])) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperties(handle, {
                        write: {
                            configurable: true,
                            value: async (buffer: Uint8Array) => ({ bytesWritten: 0, buffer })
                        },
                        close: {
                            configurable: true,
                            value: async () => {
                                stageCloseCalls += 1;
                                await originalClose();
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.equal(readFileSync(d.plist, "utf8"), prior);
            assert.equal(stageCloseCalls, 1);
            assert.deepEqual(randomAgentStages(d.agentDir), []);
            assertNativeInstallFailure(d.capture, { privateValues: [d.root, d.plist, prior] });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });
});

test("pre-commit descriptor and identity failures preserve the prior login item", async t => {
    await t.test("staged file sync failure", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIOR_AUTO_START_STAGE_SYNC_CANARY";
        const privateCanary = "PRIVATE_AUTO_START_STAGE_SYNC_ERROR";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let stageCloseCalls = 0;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomAgentStage(args[0])) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperties(handle, {
                        sync: {
                            configurable: true,
                            value: async () => {
                                throw new Error(privateCanary);
                            }
                        },
                        close: {
                            configurable: true,
                            value: async () => {
                                stageCloseCalls += 1;
                                await originalClose();
                            }
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.equal(readFileSync(d.plist, "utf8"), prior);
            assert.equal(stageCloseCalls, 1);
            assert.deepEqual(randomAgentStages(d.agentDir), []);
            assertNativeInstallFailure(d.capture, {
                privateValues: [d.root, d.plist, prior, privateCanary]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("stage close rejects after closing", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIOR_AUTO_START_STAGE_CLOSE_CANARY";
        const privateCanary = "PRIVATE_AUTO_START_STAGE_CLOSE_ERROR";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let stageCloseCalls = 0;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomAgentStage(args[0])) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperty(handle, "close", {
                        configurable: true,
                        value: async () => {
                            stageCloseCalls += 1;
                            await originalClose();
                            throw new Error(privateCanary);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.equal(readFileSync(d.plist, "utf8"), prior);
            assert.equal(stageCloseCalls, 1, "the rejected close is never retried");
            assert.deepEqual(randomAgentStages(d.agentDir), []);
            assertNativeInstallFailure(d.capture, {
                privateValues: [d.root, d.plist, prior, privateCanary]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("agent directory swaps after stage sync", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIOR_AUTO_START_ROOT_SWAP_CANARY";
        const replacementCanary = "PRIVATE_AUTO_START_ROOT_REPLACEMENT_CANARY";
        const movedAgentDir = path.join(d.root, "LaunchAgents-owned");
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let swapped = false;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomAgentStage(args[0])) {
                    const originalSync = handle.sync.bind(handle);
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            await originalSync();
                            if (swapped) return;
                            swapped = true;
                            renameSync(d.agentDir, movedAgentDir);
                            mkdirSync(d.agentDir);
                            writeFileSync(path.join(d.agentDir, "canary"), replacementCanary);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.equal(swapped, true);
            assert.equal(readFileSync(path.join(movedAgentDir, path.basename(d.plist)), "utf8"), prior);
            assert.equal(readFileSync(path.join(d.agentDir, "canary"), "utf8"), replacementCanary);
            assert.equal(existsSync(d.plist), false);
            assert.equal(
                randomAgentStages(movedAgentDir).length,
                1,
                "a whole-directory move may strand only the random owned stage"
            );
            assertNativeInstallFailure(d.capture, {
                privateValues: [d.root, d.agentDir, movedAgentDir, prior, replacementCanary]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("same-size staged path swap", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIOR_AUTO_START_STAGE_SWAP_CANARY";
        const decoyCanary = "PRIVATE_AUTO_START_STAGE_DECOY_CANARY";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let movedStage = "";
        let decoyStage = "";
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? args[0] : "";
                if (isRandomAgentStage(openedPath)) {
                    const originalSync = handle.sync.bind(handle);
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            await originalSync();
                            if (movedStage) return;
                            movedStage = `${openedPath}.owned`;
                            decoyStage = openedPath;
                            renameSync(openedPath, movedStage);
                            const size = lstatSync(movedStage).size;
                            const decoy = Buffer.alloc(size, 0x71);
                            decoy.write(decoyCanary, 0, "utf8");
                            writeFileSync(decoyStage, decoy, { mode: 0o640 });
                            fs.chmodSync(decoyStage, 0o640);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.equal(readFileSync(d.plist, "utf8"), prior);
            assert.ok(movedStage && existsSync(movedStage));
            assert.ok(readFileSync(decoyStage).subarray(0, decoyCanary.length).equals(Buffer.from(decoyCanary)));
            assert.equal(lstatSync(decoyStage).mode & 0o777, 0o640);
            assertNativeInstallFailure(d.capture, {
                privateValues: [d.root, d.plist, prior, decoyCanary]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });

    await t.test("same-size existing final replacement before rename", async () => {
        const d = nativeAutoStartFixture();
        const prior = "PRIOR_AUTO_START_FINAL_SWAP_CANARY";
        const decoyCanary = "PRIVATE_AUTO_START_FINAL_DECOY_CANARY";
        const movedPrior = `${d.plist}.prior`;
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let swapped = false;
        try {
            mkdirSync(d.agentDir);
            writeFileSync(d.plist, prior, { mode: 0o644 });
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                if (isRandomAgentStage(args[0])) {
                    const originalClose = handle.close.bind(handle);
                    Object.defineProperty(handle, "close", {
                        configurable: true,
                        value: async () => {
                            await originalClose();
                            if (swapped) return;
                            swapped = true;
                            renameSync(d.plist, movedPrior);
                            const decoy = Buffer.alloc(Buffer.byteLength(prior), 0x72);
                            decoy.write(decoyCanary.slice(0, decoy.length), 0, "utf8");
                            writeFileSync(d.plist, decoy, { mode: 0o644 });
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.equal(swapped, true);
            assert.equal(readFileSync(movedPrior, "utf8"), prior);
            assert.ok(
                readFileSync(d.plist)
                    .subarray(0, Math.min(decoyCanary.length, prior.length))
                    .equals(Buffer.from(decoyCanary.slice(0, prior.length)))
            );
            assert.deepEqual(randomAgentStages(d.agentDir), []);
            assertNativeInstallFailure(d.capture, {
                privateValues: [d.root, d.plist, prior, decoyCanary]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });
});

test("a rename that commits and then rejects is logged as outcome not confirmed", async () => {
    const d = nativeAutoStartFixture();
    const prior = "PRIOR_AUTO_START_RENAME_CANARY";
    const privateCanary = "PRIVATE_AUTO_START_RENAME_ERROR_CANARY";
    const originalRename = fsp.rename;
    const mutableFsp = fsp as { rename: typeof fsp.rename };
    let renameCalls = 0;
    try {
        mkdirSync(d.agentDir);
        writeFileSync(d.plist, prior, { mode: 0o644 });
        mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
            renameCalls += 1;
            await Reflect.apply(originalRename, fsp, args);
            throw new Error(privateCanary);
        }) as typeof fsp.rename;

        await d.service.apply("login-item");

        assert.equal(renameCalls, 1);
        assert.match(readFileSync(d.plist, "utf8"), /<key>RunAtLoad<\/key>\s*<true\/>/);
        assert.deepEqual(randomAgentStages(d.agentDir), []);
        assert.deepEqual(d.service.status(), {
            configuredMethod: "login-item",
            state: "outcome_unconfirmed"
        });
        assertNativeInstallFailure(d.capture, {
            commitPhase: true,
            privateValues: [d.root, d.plist, prior, privateCanary]
        });
    } finally {
        mutableFsp.rename = originalRename;
        d.cleanup();
    }
});

test("post-rename identity and directory-sync failures are outcome not confirmed", async t => {
    await t.test("final path swapped after rename", async () => {
        const d = nativeAutoStartFixture();
        const committedPath = `${d.plist}.committed`;
        const decoyCanary = "PRIVATE_AUTO_START_POST_RENAME_DECOY";
        const originalRename = fsp.rename;
        const mutableFsp = fsp as { rename: typeof fsp.rename };
        let swapped = false;
        try {
            mkdirSync(d.agentDir);
            const canonicalPlist = path.join(realpathSync(d.agentDir), path.basename(d.plist));
            const canonicalCommitted = `${canonicalPlist}.committed`;
            mutableFsp.rename = (async (...args: Parameters<typeof fsp.rename>) => {
                await Reflect.apply(originalRename, fsp, args);
                if (String(args[1]) === canonicalPlist && !swapped) {
                    swapped = true;
                    renameSync(canonicalPlist, canonicalCommitted);
                    const size = lstatSync(canonicalCommitted).size;
                    const decoy = Buffer.alloc(size, 0x73);
                    decoy.write(decoyCanary, 0, "utf8");
                    writeFileSync(canonicalPlist, decoy, { mode: 0o644 });
                }
            }) as typeof fsp.rename;

            await d.service.apply("login-item");

            assert.equal(swapped, true);
            assert.ok(readFileSync(d.plist).subarray(0, decoyCanary.length).equals(Buffer.from(decoyCanary)));
            assert.match(readFileSync(committedPath, "utf8"), /<key>RunAtLoad<\/key>\s*<true\/>/);
            assertNativeInstallFailure(d.capture, {
                commitPhase: true,
                privateValues: [d.root, d.plist, committedPath, decoyCanary]
            });
        } finally {
            mutableFsp.rename = originalRename;
            d.cleanup();
        }
    });

    await t.test("agent directory sync failure", async () => {
        const d = nativeAutoStartFixture();
        const privateCanary = "PRIVATE_AUTO_START_DIRECTORY_SYNC_ERROR";
        const originalOpen = fsp.open;
        const mutableFsp = fsp as { open: typeof fsp.open };
        let directorySyncCalls = 0;
        try {
            mkdirSync(d.agentDir);
            const canonicalDir = realpathSync(d.agentDir);
            mutableFsp.open = (async (...args: unknown[]) => {
                const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
                const openedPath = typeof args[0] === "string" ? path.resolve(args[0]) : "";
                if (openedPath === canonicalDir) {
                    Object.defineProperty(handle, "sync", {
                        configurable: true,
                        value: async () => {
                            directorySyncCalls += 1;
                            throw new Error(privateCanary);
                        }
                    });
                }
                return handle;
            }) as typeof fsp.open;

            await d.service.apply("login-item");

            assert.equal(directorySyncCalls, 1);
            assert.match(readFileSync(d.plist, "utf8"), /<key>RunAtLoad<\/key>\s*<true\/>/);
            assertNativeInstallFailure(d.capture, {
                commitPhase: true,
                privateValues: [d.root, d.plist, privateCanary]
            });
        } finally {
            mutableFsp.open = originalOpen;
            d.cleanup();
        }
    });
});

test("native install uses one random private synced stage and closes descriptors before success", async () => {
    const d = nativeAutoStartFixture();
    const originalOpen = fsp.open;
    const mutableFsp = fsp as { open: typeof fsp.open };
    const opened: Array<{
        path: string;
        flags: unknown;
        mode: unknown;
        closeCalls: number;
        syncCalls: number;
    }> = [];
    const events: string[] = [];
    try {
        mkdirSync(d.agentDir);
        const canonicalDir = realpathSync(d.agentDir);
        const originalInfo = d.capture.logger.info.bind(d.capture.logger);
        d.capture.logger.info = (message: string, ...args: unknown[]) => {
            events.push("info");
            originalInfo(message, ...args);
        };
        mutableFsp.open = (async (...args: unknown[]) => {
            const handle = (await Reflect.apply(originalOpen, fsp, args)) as Awaited<ReturnType<typeof fsp.open>>;
            const record = {
                path: typeof args[0] === "string" ? path.resolve(args[0]) : "",
                flags: args[1],
                mode: args[2],
                closeCalls: 0,
                syncCalls: 0
            };
            opened.push(record);
            const originalClose = handle.close.bind(handle);
            const originalSync = handle.sync.bind(handle);
            Object.defineProperties(handle, {
                close: {
                    configurable: true,
                    value: async () => {
                        record.closeCalls += 1;
                        await originalClose();
                        events.push(isRandomAgentStage(record.path) ? "stage-close" : "directory-close");
                    }
                },
                sync: {
                    configurable: true,
                    value: async () => {
                        record.syncCalls += 1;
                        await originalSync();
                        events.push(isRandomAgentStage(record.path) ? "stage-sync" : "directory-sync");
                    }
                }
            });
            return handle;
        }) as typeof fsp.open;

        await d.service.apply("login-item");

        const stages = opened.filter(record => isRandomAgentStage(record.path));
        assert.equal(stages.length, 1);
        const stage = stages[0]!;
        assert.equal(path.dirname(stage.path), canonicalDir);
        const flags = Number(stage.flags);
        assert.equal((flags & fs.constants.O_CREAT) !== 0, true);
        assert.equal((flags & fs.constants.O_EXCL) !== 0, true);
        assert.equal((flags & fs.constants.O_NONBLOCK) !== 0, true);
        const expectedNoFollow = process.platform === "darwin" ? 0x20000000 : fs.constants.O_NOFOLLOW;
        assert.equal((flags & expectedNoFollow) !== 0, true);
        assert.equal(stage.mode, 0o644);
        assert.equal(stage.syncCalls, 1);
        assert.equal(lstatSync(d.plist).mode & 0o777, 0o644);
        assert.equal(statSync(d.plist).nlink, 1);
        const directoryHandle = opened.find(record => record.path === canonicalDir);
        assert.ok(directoryHandle);
        assert.equal(directoryHandle!.syncCalls, 1);
        assert.ok(opened.every(record => record.closeCalls === 1));
        assert.deepEqual(events, ["stage-sync", "stage-close", "directory-sync", "directory-close", "info"]);
        assert.deepEqual(randomAgentStages(d.agentDir), []);
        assert.equal(existsSync(`${d.plist}.partial`), false);
        assertReviewedAutoStartLogs(d.capture, [
            {
                level: "info",
                message: "auto-start: apply complete; method=login-item; result=enabled-next-login"
            }
        ]);
    } finally {
        mutableFsp.open = originalOpen;
        d.cleanup();
    }
});
