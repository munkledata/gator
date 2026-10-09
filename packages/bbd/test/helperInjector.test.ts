import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import {
    HelperInjector,
    MacHelperProcessRunner,
    helperChildProcessEnv,
    type HelperLaunchMaterial,
    type HelperProcessRunner
} from "../src/host-platform/HelperInjector";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });

class CapturingLogger implements Logger {
    readonly calls: { level: string; args: unknown[] }[] = [];

    #record(level: string, msg: string, args: unknown[]): void {
        this.calls.push({ level, args: [msg, ...args] });
    }

    trace(msg: string, ...args: unknown[]): void {
        this.#record("trace", msg, args);
    }
    debug(msg: string, ...args: unknown[]): void {
        this.#record("debug", msg, args);
    }
    info(msg: string, ...args: unknown[]): void {
        this.#record("info", msg, args);
    }
    warn(msg: string, ...args: unknown[]): void {
        this.#record("warn", msg, args);
    }
    error(msg: string, ...args: unknown[]): void {
        this.#record("error", msg, args);
    }
    fatal(msg: string, ...args: unknown[]): void {
        this.#record("fatal", msg, args);
    }
    child(_bindings: Record<string, unknown>): Logger {
        return this;
    }
}

function assertSafeInjectorLogs(logger: CapturingLogger, privateCanaries: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the hostile input must traverse a retained injector log");
    for (const call of logger.calls) {
        assert.equal(call.args.length, 1, `${call.level} must receive exactly one reviewed argument`);
        assert.equal(typeof call.args[0], "string", `${call.level} must receive one reviewed string`);
    }
    const text = logger.calls.map(call => String(call.args[0])).join("\n");
    for (const canary of privateCanaries) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
    return text;
}

/** Let queued macrotasks (the loop's setTimeout(0) backoff) drain. */
const flush = async (n = 12): Promise<void> => {
    for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0));
};

async function waitFor(check: () => boolean, message: string, timeoutMs = 1_000): Promise<void> {
    // Real child exits need a wall-clock allowance under the parallel workspace suite;
    // counting fifty event-loop turns can expire before the fifth process has exited.
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
        if (check()) return;
        await flush(1);
    }
    assert.fail(message);
}

async function rejectedError(promise: Promise<unknown>): Promise<Error> {
    return promise.then(
        () => {
            throw new Error("expected promise to reject");
        },
        error => {
            assert.ok(error instanceof Error);
            return error;
        }
    );
}

function tmpDylib(tag: string, contents = "x"): string {
    const p = path.join(os.tmpdir(), `bb-injtest-${tag}-${process.pid}.dylib`);
    fs.writeFileSync(p, contents);
    return p;
}

function dylibSha256(filePath: string): string {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeLoadableTestDylib(filePath: string): void {
    if (process.platform !== "darwin") {
        fs.writeFileSync(filePath, "non-darwin DYLD fixture");
        return;
    }
    execFileSync("/usr/bin/clang", ["-dynamiclib", "-x", "c", "-", "-o", filePath], {
        input: "void gator_helper_runner_fixture(void) {}\n",
        stdio: ["pipe", "ignore", "pipe"]
    });
}

function writeRunnerFdProbe(binaryPath: string, markerPath: string): void {
    const sourcePath = `${binaryPath}.c`;
    const expectedCredential = `${helperSecret}:${process.pid}`;
    const expectedCredentialLiteral = JSON.stringify(expectedCredential);
    const expectedSocket = JSON.stringify(helperSocketPath);
    const marker = JSON.stringify(markerPath);
    fs.writeFileSync(
        sourcePath,
        `#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
int main(void) {
    const char *loader = getenv("DYLD_INSERT_LIBRARIES");
    const char *socket_path = getenv("GATOR_HELPER_SOCKET_PATH");
    if (loader == NULL || strcmp(loader, "/dev/fd/3") != 0) return 31;
    if (socket_path == NULL || strcmp(socket_path, ${expectedSocket}) != 0) return 32;
    struct stat helper;
    if (fstat(3, &helper) != 0 || !S_ISREG(helper.st_mode) || helper.st_nlink != 0) return 33;
    char credential[64];
    size_t total = 0;
    while (total < sizeof(credential)) {
        ssize_t count = read(4, credential + total, sizeof(credential) - total);
        if (count < 0) return 34;
        if (count == 0) break;
        total += (size_t)count;
    }
    if (total != ${expectedCredential.length} ||
        memcmp(credential, ${expectedCredentialLiteral}, ${expectedCredential.length}) != 0) return 35;
    int marker = open(${marker}, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (marker < 0) return 36;
    return close(marker) == 0 ? 0 : 37;
}
`
    );
    execFileSync("/usr/bin/clang", [sourcePath, "-o", binaryPath], { stdio: "ignore" });
}

const unavailableDylibSha256 = "0".repeat(64);
const helperSecret = "a".repeat(48);
const helperSocketPath = path.join(os.tmpdir(), "bb-helper-test.sock");

test("helper child environments retain session values without inheriting daemon secrets", () => {
    const source = {
        HOME: "/Users/tester",
        PATH: "/usr/bin:/bin",
        TMPDIR: "/tmp/helper-test",
        LANG: "en_US.UTF-8",
        BBD_PASSWORD: "server-password",
        BBD_LOCAL_AUTH_TOKEN: "local-auth",
        AWS_SECRET_ACCESS_KEY: "cloud-secret",
        GH_TOKEN: "github-token",
        CSC_KEY_PASSWORD: "signing-password",
        SSH_AUTH_SOCK: "/tmp/ssh-agent",
        NODE_OPTIONS: "--require malicious.js",
        DYLD_INSERT_LIBRARIES: "/tmp/untrusted.dylib",
        GATOR_HELPER_SOCKET_PATH: "/tmp/untrusted.sock"
    };

    const ordinary = helperChildProcessEnv(source);
    assert.deepEqual(ordinary, {
        HOME: "/Users/tester",
        PATH: "/usr/bin:/bin",
        TMPDIR: "/tmp/helper-test",
        LANG: "en_US.UTF-8"
    });

    const injected = helperChildProcessEnv(source, "/dev/fd/3", helperSocketPath);
    assert.deepEqual(injected, {
        HOME: "/Users/tester",
        PATH: "/usr/bin:/bin",
        TMPDIR: "/tmp/helper-test",
        LANG: "en_US.UTF-8",
        DYLD_INSERT_LIBRARIES: "/dev/fd/3",
        GATOR_HELPER_SOCKET_PATH: helperSocketPath
    });
});

test("MacHelperProcessRunner rejects a signaled or nonzero exit with fixed path-free metadata", async () => {
    const runner = new MacHelperProcessRunner();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-helper-runner-exit-"));
    const dylib = path.join(directory, "fixture.dylib");
    try {
        writeLoadableTestDylib(dylib);
        const launch = {
            dylibPath: dylib,
            expectedSha256: dylibSha256(dylib),
            secret: helperSecret,
            socketPath: helperSocketPath
        };
        const error = await rejectedError(runner.spawnInjected("/usr/bin/false", launch));

        assert.equal(error.name, "HelperProcessExitError");
        assert.equal(error.message, "injected helper process exited unsuccessfully");
        assert.ok(
            (error as Error & { exitCode?: number | null }).exitCode === null ||
                (error as Error & { exitCode?: number | null }).exitCode === 1
        );
        assert.equal(error.message.includes("/usr/bin/false"), false);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test(
    "MacHelperProcessRunner gives the child only anonymous helper and exact secret:launcher-PID credential",
    { skip: process.platform !== "darwin" },
    async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-helper-runner-fds-"));
        const dylib = path.join(directory, "fixture.dylib");
        const binary = path.join(directory, "probe");
        const marker = path.join(directory, "probe-ran");
        try {
            writeLoadableTestDylib(dylib);
            writeRunnerFdProbe(binary, marker);
            const launch: HelperLaunchMaterial = {
                dylibPath: dylib,
                expectedSha256: "0".repeat(64),
                secret: helperSecret,
                socketPath: helperSocketPath
            };
            const rejected = await rejectedError(new MacHelperProcessRunner().spawnInjected(binary, launch));
            assert.equal(rejected.name, "HelperLaunchMaterialError");
            assert.equal(rejected.message, "helper launch material was rejected");
            assert.equal(fs.existsSync(marker), false, "a wrong snapshot digest never starts the child");

            launch.expectedSha256 = dylibSha256(dylib);
            await new MacHelperProcessRunner().spawnInjected(binary, launch);
            assert.equal(fs.existsSync(marker), true, "the child verified both anonymous descriptors");
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    }
);

/**
 * A faithful mock of the OS runner: `spawnInjected` returns a promise that stays pending
 * (the "app is running") until the test calls `exitOne()`, `killApp` is invoked, or the exact
 * child signal is aborted — the three ways the production lifecycle observes process exit.
 */
class MockRunner implements HelperProcessRunner {
    resolves: string[] = [];
    spawns: Array<{
        binary: string;
        dylib: string;
        expectedSha256: string;
        secret: string;
        socketPath: string;
    }> = [];
    kills: string[] = [];
    hides: string[] = [];
    #pending: Array<{ settle: () => void }> = [];

    /** When set (even to null), overrides what resolveAppBinary returns. */
    binaryOverride?: string | null;
    /** When true, spawnInjected rejects immediately (the app failed to launch). */
    rejectSpawn = false;
    spawnError: unknown = new Error("spawn failed to launch");
    killError: unknown;
    /** Invoked with the running spawn count on every spawnInjected call. */
    onSpawn?: (n: number) => void;

    resolveAppBinary(appName: string): string | null {
        this.resolves.push(appName);
        if (this.binaryOverride !== undefined) return this.binaryOverride;
        return `/Apps/${appName}`;
    }
    async killApp(appName: string): Promise<void> {
        this.kills.push(appName);
        if (this.killError !== undefined) throw this.killError;
        this.#pending[0]?.settle();
    }
    async hideApp(appName: string): Promise<void> {
        this.hides.push(appName);
    }
    spawnInjected(binary: string, launch: HelperLaunchMaterial, signal?: AbortSignal): Promise<void> {
        this.spawns.push({
            binary,
            dylib: launch.dylibPath,
            expectedSha256: launch.expectedSha256,
            secret: launch.secret,
            socketPath: launch.socketPath
        });
        this.onSpawn?.(this.spawns.length);
        if (this.rejectSpawn) return Promise.reject(this.spawnError);
        return new Promise<void>(resolve => {
            let settled = false;
            const pending = {
                settle: (): void => {
                    if (settled) return;
                    settled = true;
                    signal?.removeEventListener("abort", pending.settle);
                    const index = this.#pending.indexOf(pending);
                    if (index >= 0) this.#pending.splice(index, 1);
                    resolve();
                }
            };
            this.#pending.push(pending);
            signal?.addEventListener("abort", pending.settle, { once: true });
            if (signal?.aborted) pending.settle();
        });
    }
    exitOne(): void {
        this.#pending[0]?.settle();
    }
}

interface DeferredSpawn {
    readonly signal: AbortSignal | undefined;
    settled: boolean;
    resolve(): void;
    reject(error: unknown): void;
}

/** Indexed runner used for ownership races; unlike MockRunner, old and new runs never share a queue slot. */
class DeferredLifecycleRunner implements HelperProcessRunner {
    readonly spawns: DeferredSpawn[] = [];
    readonly kills: string[] = [];
    readonly hides: string[] = [];
    settleOnAbort = false;
    rejectOnAbort: unknown;
    killSettlesActive = false;
    readonly #killGates: Promise<void>[] = [];
    readonly #hideGates: Array<{ started: () => void; wait: Promise<void> }> = [];

    resolveAppBinary(appName: string): string {
        return `/Apps/${appName}`;
    }

    async killApp(appName: string): Promise<void> {
        this.kills.push(appName);
        const gate = this.#killGates.shift();
        if (gate) await gate;
        if (this.killSettlesActive) this.spawns.find(spawned => !spawned.settled)?.resolve();
    }

    async hideApp(appName: string): Promise<void> {
        this.hides.push(appName);
        const gate = this.#hideGates.shift();
        if (gate) {
            gate.started();
            await gate.wait;
        }
    }

    spawnInjected(_binary: string, _launch: HelperLaunchMaterial, signal?: AbortSignal): Promise<void> {
        let resolvePromise!: () => void;
        let rejectPromise!: (error: unknown) => void;
        const promise = new Promise<void>((resolve, reject) => {
            resolvePromise = resolve;
            rejectPromise = reject;
        });
        const spawned: DeferredSpawn = {
            signal,
            settled: false,
            resolve: () => {
                if (spawned.settled) return;
                spawned.settled = true;
                resolvePromise();
            },
            reject: error => {
                if (spawned.settled) return;
                spawned.settled = true;
                rejectPromise(error);
            }
        };
        this.spawns.push(spawned);
        signal?.addEventListener(
            "abort",
            () => {
                if (this.rejectOnAbort !== undefined) spawned.reject(this.rejectOnAbort);
                else if (this.settleOnAbort) spawned.resolve();
            },
            { once: true }
        );
        return promise;
    }

    settle(index: number): void {
        const spawned = this.spawns[index];
        assert.ok(spawned, `spawn ${index} must exist`);
        spawned.resolve();
    }

    holdNextKill(): () => void {
        let release!: () => void;
        this.#killGates.push(
            new Promise<void>(resolve => {
                release = resolve;
            })
        );
        return release;
    }

    holdNextHide(): { started: Promise<void>; release: () => void } {
        let markStarted!: () => void;
        const started = new Promise<void>(resolve => {
            markStarted = resolve;
        });
        let release!: () => void;
        const wait = new Promise<void>(resolve => {
            release = resolve;
        });
        this.#hideGates.push({ started: markStarted, wait });
        return { started, release };
    }
}

test("injects an enabled target with DYLD_INSERT and relaunches when it exits", async () => {
    const runner = new MockRunner();
    const privateBinary = "/private/HELPER_BINARY_SUCCESS_CANARY_e3a1/Messages";
    runner.binaryOverride = privateBinary;
    const dylib = tmpDylib("HELPER_DYLIB_SUCCESS_CANARY_a64d");
    const logger = new CapturingLogger();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 1, "spawned once on start");
    assert.deepEqual(runner.spawns[0], {
        binary: privateBinary,
        dylib,
        expectedSha256: dylibSha256(dylib),
        secret: helperSecret,
        socketPath: helperSocketPath
    });

    runner.exitOne(); // the app quit on its own
    await flush();
    assert.equal(runner.spawns.length, 2, "relaunched after the app exited");

    const logs = assertSafeInjectorLogs(logger, [privateBinary, dylib]);
    assert.deepEqual(logs.split("\n"), [
        "helper injection started; target=messages attempt=1 result=spawn_requested",
        "helper injection process exited; target=messages result=relaunching",
        "helper injection started; target=messages attempt=1 result=spawn_requested"
    ]);

    await injector.stop();
    fs.unlinkSync(dylib);
});

test("skips a disabled target (and reinject reports injected vs skipped)", async () => {
    const runner = new MockRunner();
    const msg = tmpDylib("HELPER_REINJECT_MESSAGE_DYLIB_CANARY_f73e");
    const ft = tmpDylib("HELPER_REINJECT_FACETIME_DYLIB_CANARY_15d0");
    const logger = new CapturingLogger();
    let ftEnabled = false;
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "Messages",
                dylibPath: msg,
                expectedSha256: dylibSha256(msg),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            },
            {
                appName: "FaceTime",
                dylibPath: ft,
                expectedSha256: dylibSha256(ft),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => ftEnabled
            }
        ]
    });

    await injector.start();
    await flush();
    assert.deepEqual(
        runner.spawns.map(s => s.binary),
        ["/Apps/Messages"],
        "only the enabled target is injected"
    );

    // Enable FaceTime, then reinject: both should be injected; nothing skipped.
    ftEnabled = true;
    const result = await injector.reinject();
    await flush();
    assert.deepEqual(result.injected.sort(), ["FaceTime", "Messages"]);
    assert.deepEqual(result.skipped, []);
    assert.ok(
        runner.spawns.some(s => s.binary === "/Apps/FaceTime"),
        "FaceTime injected after reinject"
    );
    const logs = assertSafeInjectorLogs(logger, [msg, ft]);
    assert.match(logs, /helper reinject requested; result=scheduled injected_count=2 skipped_count=0/);

    await injector.stop();
    assert.ok(
        runner.kills.includes("Messages") && runner.kills.includes("FaceTime"),
        "lifecycle control reached both enabled apps before stop completed"
    );
    fs.unlinkSync(msg);
    fs.unlinkSync(ft);
});

test("no targets (resources dir unset) is a no-op", async () => {
    const runner = new MockRunner();
    const logger = new CapturingLogger();
    const injector = new HelperInjector({ runner, logger, targets: [], backoffMs: 0, hideDelayMs: 0 });
    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 0);
    assert.equal(assertSafeInjectorLogs(logger, []), "helper injection unavailable; target_count=0 result=disabled");
    await injector.stop();
});

test("retries then gives up after MAX_FAILURES consecutive spawn failures", async () => {
    const runner = new MockRunner();
    runner.rejectSpawn = true; // every launch attempt fails
    const privateBinary = "/private/HELPER_BINARY_RETRY_CANARY_af20/Messages";
    const privateUrl = "https://helper.invalid/HELPER_URL_RETRY_CANARY_9b78?credential=secret";
    const privateToken = "HELPER_TOKEN_RETRY_CANARY_cb44";
    runner.binaryOverride = privateBinary;
    runner.spawnError = Object.assign(new Error(`spawn output ${privateUrl} token=${privateToken}`), {
        code: "ECONNREFUSED",
        path: privateBinary,
        stdout: `private helper output ${privateToken}`
    });
    const dylib = tmpDylib("HELPER_DYLIB_RETRY_CANARY_41e5");
    const logger = new CapturingLogger();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    await injector.start();
    await flush(40);
    // It retries after each failure but stops once it hits MAX_FAILURES (5) in a row.
    // If the give-up guard (`failures < MAX_FAILURES`) were removed, this would spin forever.
    assert.equal(runner.spawns.length, 5, "retried and gave up at exactly MAX_FAILURES");
    assert.ok(runner.spawns.every(spawned => spawned.binary === privateBinary && spawned.dylib === dylib));
    const logs = assertSafeInjectorLogs(logger, [
        privateBinary,
        privateUrl,
        privateToken,
        dylib,
        (runner.spawnError as Error).message
    ]);
    assert.equal(logger.calls.length, 11, "five starts, five failures, and one cap log are retained");
    for (let attempt = 1; attempt <= 5; attempt++) {
        assert.match(
            logs,
            new RegExp(`helper injection started; target=messages attempt=${attempt} result=spawn_requested`)
        );
        assert.match(
            logs,
            new RegExp(
                `helper injection failed; target=messages attempt=${attempt} max_attempts=5 result=retrying; code=ECONNREFUSED`
            )
        );
    }
    assert.match(logs, /helper injection stopped; target=messages attempts=5 result=failure_cap/);

    await injector.stop();
    fs.unlinkSync(dylib);
});

/** A Messages injector whose every launch fails, with opt-in retries after the crash cap. */
function crashingInjector(tag: string, failureCapRetryDelaysMs: readonly number[]) {
    const runner = new MockRunner();
    runner.rejectSpawn = true;
    const dylib = tmpDylib(tag);
    const logger = new CapturingLogger();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        failureCapRetryDelaysMs,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });
    const linesContaining = (text: string): string[] =>
        logger.calls.map(call => String(call.args[0])).filter(line => line.includes(text));
    return { runner, dylib, logger, injector, linesContaining };
}

test("after the crash cap, delayed retry rounds restart the helper and then give up", async () => {
    const { runner, dylib, logger, injector, linesContaining } = crashingInjector("cap-retry", [5, 5, 5]);
    try {
        await injector.start();
        await waitFor(
            () => linesContaining("result=retries_exhausted").length > 0,
            "the injector gives up after its last retry round"
        );
        // Five launches before the first cap, then five more in each of the three retry rounds.
        assert.equal(runner.spawns.length, 20);
        assert.equal(linesContaining("result=failure_cap").length, 4);
        assert.deepEqual(linesContaining("helper injection paused after repeated crashes"), [
            "helper injection paused after repeated crashes; target=messages retries=3"
        ]);
        assert.deepEqual(linesContaining("result=retries_exhausted"), [
            "helper injection disabled for this run; target=messages result=retries_exhausted; restart Gator to try again"
        ]);
        assertSafeInjectorLogs(logger, [dylib, (runner.spawnError as Error).message]);

        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(runner.spawns.length, 20, "nothing is launched after the retries run out");
        assert.equal(injector.status().messagesLoopOwned, false);
    } finally {
        await injector.stop();
        fs.unlinkSync(dylib);
    }
});

test("stop() during a crash-cap pause cancels the pending retry", async () => {
    const { runner, dylib, injector, linesContaining } = crashingInjector("cap-retry-stop", [100]);
    try {
        await injector.start();
        await waitFor(
            () => linesContaining("helper injection paused after repeated crashes").length > 0,
            "the injector pauses after the crash cap"
        );
        assert.equal(runner.spawns.length, 5);
        assert.equal(injector.status().messagesLoopOwned, false, "no loop is owned while paused");

        await injector.stop();
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal(runner.spawns.length, 5, "stop() cancelled the pending retry");
        assert.equal(linesContaining("result=retries_exhausted").length, 0);
    } finally {
        await injector.stop();
        fs.unlinkSync(dylib);
    }
});

test("production spawnInjected feeds unsuccessful exits into the bounded failure cap", { timeout: 5_000 }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bb-helper-real-exit-"));
    const privateBinaryCanary = "HELPER_REAL_BINARY_PATH_CANARY_52bc";
    const privateDylibCanary = "HELPER_REAL_DYLIB_PATH_CANARY_f18a";
    const binary = path.join(directory, privateBinaryCanary);
    const dylib = path.join(directory, `${privateDylibCanary}.dylib`);
    fs.symlinkSync("/usr/bin/false", binary);
    writeLoadableTestDylib(dylib);

    let enabled = true;
    class BoundedProductionRunner extends MacHelperProcessRunner {
        killCalls = 0;

        override resolveAppBinary(): string {
            return binary;
        }

        override async killApp(): Promise<void> {
            this.killCalls += 1;
            // Safety valve for the red implementation, which misclassifies each nonzero exit
            // as success and would otherwise relaunch forever.
            if (this.killCalls >= 8) enabled = false;
        }

        override async hideApp(): Promise<void> {}

        override spawnInjected(binaryPath: string, launch: HelperLaunchMaterial, signal?: AbortSignal): Promise<void> {
            return super.spawnInjected(binaryPath, launch, signal);
        }
    }

    const runner = new BoundedProductionRunner();
    const logger = new CapturingLogger();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 60_000,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => enabled
            }
        ]
    });

    try {
        await injector.start();
        await waitFor(
            () =>
                runner.killCalls >= 8 || logger.calls.some(call => String(call.args[0]).includes("result=failure_cap")),
            "the production runner neither reached the cap nor hit the red-test safety valve"
        );

        assert.equal(runner.killCalls, 5, "five consecutive numeric exits stop at MAX_FAILURES");
        const logs = assertSafeInjectorLogs(logger, [privateBinaryCanary, privateDylibCanary, binary, dylib]);
        const failureLogs = logs.split("\n").filter(line => line.includes("helper injection failed;"));
        assert.equal(failureLogs.length, 5);
        assert.ok(
            failureLogs.every(line => /(?:exitCode=\d+|details=omitted)/.test(line)),
            "every failure keeps only reviewed exit metadata"
        );
        assert.equal(logs.includes("helper injection process exited"), false, "nonzero exits are never success");
        assert.match(logs, /helper injection stopped; target=messages attempts=5 result=failure_cap/);
        assert.equal(logger.calls.length, 11, "five attempts, five failures, and one cap log prove no runaway");
    } finally {
        enabled = false;
        await injector.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("runner kill failures retry to the same cap without leaking process or error details", async () => {
    const runner = new MockRunner();
    const privateBinary = "/private/HELPER_KILL_BINARY_CANARY_809f/FaceTime";
    const privateUrl = "https://helper.invalid/HELPER_KILL_URL_CANARY_d363?token=secret";
    const privateToken = "HELPER_KILL_TOKEN_CANARY_01c4";
    runner.binaryOverride = privateBinary;
    runner.killError = Object.assign(new Error(`kill command ${privateUrl} token=${privateToken}`), {
        code: "EACCES",
        path: privateBinary,
        command: `killall --private ${privateToken}`
    });
    const dylib = tmpDylib("HELPER_KILL_DYLIB_CANARY_c7bf");
    const logger = new CapturingLogger();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "FaceTime",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    await injector.start();
    await flush(40);
    assert.equal(runner.kills.length, 5, "kill failure retries stop at MAX_FAILURES");
    assert.equal(runner.spawns.length, 0, "a failed pre-launch kill never dispatches the app binary");
    const logs = assertSafeInjectorLogs(logger, [
        privateBinary,
        privateUrl,
        privateToken,
        dylib,
        (runner.killError as Error).message
    ]);
    assert.equal(logger.calls.length, 6, "five runner failures and one cap log are retained");
    for (let attempt = 1; attempt <= 5; attempt++) {
        assert.match(
            logs,
            new RegExp(
                `helper injection failed; target=facetime attempt=${attempt} max_attempts=5 result=retrying; code=EACCES`
            )
        );
    }
    assert.match(logs, /helper injection stopped; target=facetime attempts=5 result=failure_cap/);

    await injector.stop();
    fs.unlinkSync(dylib);
});

test("a spawn failure past the failure window resets the consecutive-failure counter", async () => {
    const runner = new MockRunner();
    runner.rejectSpawn = true;
    const dylib = tmpDylib("window");
    let enabled = true;
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
        runner.onSpawn = (n): void => {
            fakeNow += 15_001; // each failure lands well past FAILURE_WINDOW_MS -> counter resets
            if (n >= 8) enabled = false; // bound the test; the loop breaks on the next catch
        };
        const injector = new HelperInjector({
            runner,
            logger: silent,
            backoffMs: 0,
            hideDelayMs: 0,
            targets: [
                {
                    appName: "Messages",
                    dylibPath: dylib,
                    expectedSha256: dylibSha256(dylib),
                    secret: helperSecret,
                    socketPath: helperSocketPath,
                    isEnabled: () => enabled
                }
            ]
        });

        await injector.start();
        await flush(60);
        // Without the failure-window reset, the counter would reach MAX_FAILURES and the loop
        // would give up at 5 spawns. Because every failure is past the window, the counter keeps
        // resetting and it keeps retrying until we disable it at the 8th attempt.
        assert.equal(runner.spawns.length, 8, "counter reset let it retry past MAX_FAILURES");

        await injector.stop();
    } finally {
        Date.now = realNow;
    }
    fs.unlinkSync(dylib);
});

test("does not spawn when the app binary cannot be located", async () => {
    const runner = new MockRunner();
    runner.binaryOverride = null; // resolveAppBinary returns null
    const privateTarget = "HELPER_UNKNOWN_TARGET_CANARY_f891";
    const dylib = tmpDylib("HELPER_MISSING_BINARY_DYLIB_CANARY_9ab0");
    const logger = new CapturingLogger();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        // Deliberately cross the typed composition boundary to exercise runtime log redaction for
        // an unsupported target supplied by a hostile or stale caller.
        targets: [
            {
                appName: privateTarget as never,
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 0, "no spawn when the binary is missing");
    assert.deepEqual(runner.resolves, [privateTarget], "the private runtime target reaches the resolver seam");
    assert.equal(
        assertSafeInjectorLogs(logger, [privateTarget, dylib]),
        "helper injection skipped; target=unsupported result=binary_missing"
    );

    await injector.stop();
    fs.unlinkSync(dylib);
});

test("does not spawn when the helper dylib file is missing", async () => {
    const runner = new MockRunner();
    const missing = path.join(os.tmpdir(), `HELPER_MISSING_DYLIB_PATH_CANARY_48c0-${process.pid}.dylib`);
    const logger = new CapturingLogger();
    try {
        fs.unlinkSync(missing);
    } catch {
        /* already absent */
    }
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "FaceTime",
                dylibPath: missing,
                expectedSha256: unavailableDylibSha256,
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    assert.equal(injector.isAvailable("FaceTime"), false, "missing baseline is not advertised as available");
    await injector.start();
    await flush();
    assert.deepEqual(runner.resolves, [], "rejected helper never reaches the runner");
    assert.deepEqual(runner.kills, [], "rejected helper does not kill the app");
    assert.equal(runner.spawns.length, 0, "no spawn when the dylib file is absent");
    assert.deepEqual(runner.hides, [], "rejected helper does not hide the app");
    assert.equal(
        assertSafeInjectorLogs(logger, [missing]),
        "helper injection skipped; target=facetime result=dylib_integrity_rejected"
    );

    await injector.stop();
});

test("rejects a helper whose bytes do not match the shell-verified digest", async () => {
    const dylib = tmpDylib("HELPER_SHA_MISMATCH_PATH_CANARY_20f1", "reviewed helper bytes");
    const runner = new MockRunner();
    const logger = new CapturingLogger();
    const wrongSha256 = createHash("sha256").update("different helper bytes").digest("hex");
    assert.notEqual(dylibSha256(dylib), wrongSha256);
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: wrongSha256,
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    try {
        assert.equal(injector.isAvailable("Messages"), false);
        await injector.start();
        await flush();
        assert.deepEqual(runner.resolves, []);
        assert.deepEqual(runner.kills, []);
        assert.deepEqual(runner.spawns, []);
        assert.deepEqual(runner.hides, []);
        assert.equal(
            assertSafeInjectorLogs(logger, [dylib]),
            "helper injection skipped; target=messages result=dylib_integrity_rejected"
        );
    } finally {
        await injector.stop();
        fs.unlinkSync(dylib);
    }
});

test("a planted FIFO cannot block helper baseline, start, or reinject", { timeout: 2_000 }, async () => {
    const fifo = path.join(os.tmpdir(), `HELPER_FIFO_PATH_CANARY_47cb-${process.pid}`);
    try {
        fs.unlinkSync(fifo);
    } catch {
        /* already absent */
    }
    execFileSync("/usr/bin/mkfifo", [fifo]);
    const runner = new MockRunner();
    const logger = new CapturingLogger();
    const startedAt = Date.now();

    try {
        const injector = new HelperInjector({
            runner,
            logger,
            backoffMs: 0,
            hideDelayMs: 0,
            targets: [
                {
                    appName: "Messages",
                    dylibPath: fifo,
                    expectedSha256: unavailableDylibSha256,
                    secret: helperSecret,
                    socketPath: helperSocketPath,
                    isEnabled: () => true
                }
            ]
        });
        assert.equal(injector.isAvailable("Messages"), false);

        await injector.start();
        await flush();
        assert.deepEqual(await injector.reinject(), { injected: [], skipped: ["Messages"] });
        assert.ok(Date.now() - startedAt < 1_000, "FIFO rejection returns promptly");
        assert.deepEqual(runner.resolves, [], "FIFO never reaches binary resolution");
        assert.deepEqual(runner.kills, [], "FIFO never triggers a kill");
        assert.deepEqual(runner.spawns, [], "FIFO never reaches spawn");
        assert.deepEqual(runner.hides, [], "FIFO never schedules hide");

        assert.deepEqual(assertSafeInjectorLogs(logger, [fifo]).split("\n"), [
            "helper injection skipped; target=messages result=dylib_integrity_rejected",
            "helper injection skipped; target=messages result=dylib_integrity_rejected",
            "helper reinject requested; result=scheduled injected_count=0 skipped_count=1"
        ]);
    } finally {
        fs.unlinkSync(fifo);
    }
});

test("an oversized sparse regular file is rejected before helper hashing", async () => {
    const oversized = tmpDylib("HELPER_OVERSIZED_PATH_CANARY_c251");
    fs.truncateSync(oversized, 16 * 1024 * 1024 + 1);
    const runner = new MockRunner();
    const logger = new CapturingLogger();
    const startedAt = Date.now();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "FaceTime",
                dylibPath: oversized,
                expectedSha256: unavailableDylibSha256,
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    try {
        assert.equal(injector.isAvailable("FaceTime"), false);
        assert.ok(Date.now() - startedAt < 1_000, "oversized sparse baseline is rejected promptly");
        await injector.start();
        await flush();
        assert.deepEqual(runner.resolves, []);
        assert.deepEqual(runner.kills, []);
        assert.deepEqual(runner.spawns, []);
        assert.deepEqual(runner.hides, []);
        assert.equal(
            assertSafeInjectorLogs(logger, [oversized]),
            "helper injection skipped; target=facetime result=dylib_integrity_rejected"
        );
    } finally {
        fs.unlinkSync(oversized);
    }
});

test("rejects changed, replaced, linked, and deleted helpers before runner side effects", async () => {
    const cases: Array<{
        name: string;
        mutate: (dylib: string, cleanup: string[]) => void;
    }> = [
        {
            name: "same-inode equal-size byte overwrite",
            mutate: dylib => fs.writeFileSync(dylib, "SAFE_HELPER_BYTES_b", { flag: "r+" })
        },
        {
            name: "atomic replacement with identical bytes",
            mutate: (dylib, cleanup) => {
                const replacement = `${dylib}.HELPER_REPLACEMENT_PATH_CANARY_3f17`;
                cleanup.push(replacement);
                fs.writeFileSync(replacement, "SAFE_HELPER_BYTES_a");
                fs.renameSync(replacement, dylib);
            }
        },
        {
            name: "symlink replacement",
            mutate: (dylib, cleanup) => {
                const target = `${dylib}.HELPER_SYMLINK_TARGET_CANARY_a9e2`;
                cleanup.push(target);
                fs.writeFileSync(target, "SAFE_HELPER_BYTES_a");
                fs.unlinkSync(dylib);
                fs.symlinkSync(target, dylib);
            }
        },
        {
            name: "new hardlink",
            mutate: (dylib, cleanup) => {
                const alias = `${dylib}.HELPER_HARDLINK_PATH_CANARY_21da`;
                cleanup.push(alias);
                fs.linkSync(dylib, alias);
            }
        },
        {
            name: "deletion",
            mutate: dylib => fs.unlinkSync(dylib)
        }
    ];

    for (const [index, testCase] of cases.entries()) {
        const privateTag = `HELPER_INTEGRITY_PATH_CANARY_${index}_7c19`;
        const dylib = tmpDylib(privateTag, "SAFE_HELPER_BYTES_a");
        const cleanup = [dylib];
        const runner = new MockRunner();
        const logger = new CapturingLogger();
        const injector = new HelperInjector({
            runner,
            logger,
            backoffMs: 0,
            hideDelayMs: 0,
            targets: [
                {
                    appName: "Messages",
                    dylibPath: dylib,
                    expectedSha256: dylibSha256(dylib),
                    secret: helperSecret,
                    socketPath: helperSocketPath,
                    isEnabled: () => true
                }
            ]
        });

        try {
            assert.equal(injector.isAvailable("Messages"), true, `${testCase.name}: baseline accepted`);
            testCase.mutate(dylib, cleanup);

            await injector.start();
            await flush();

            assert.deepEqual(runner.resolves, [], `${testCase.name}: no binary lookup`);
            assert.deepEqual(runner.kills, [], `${testCase.name}: no kill`);
            assert.deepEqual(runner.spawns, [], `${testCase.name}: no spawn`);
            assert.deepEqual(runner.hides, [], `${testCase.name}: no hide`);
            assert.equal(
                assertSafeInjectorLogs(logger, [dylib, privateTag, "SAFE_HELPER_BYTES_b"]),
                "helper injection skipped; target=messages result=dylib_integrity_rejected"
            );
        } finally {
            await injector.stop();
            for (const candidate of cleanup.reverse()) {
                try {
                    fs.unlinkSync(candidate);
                } catch {
                    /* already absent */
                }
            }
        }
    }
});

test("revalidates before automatic relaunch and manual reinject", async () => {
    const dylib = tmpDylib("HELPER_REVALIDATION_PATH_CANARY_6d42", "ORIGINAL_HELPER_BYTES");
    const runner = new MockRunner();
    const logger = new CapturingLogger();
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => true
            }
        ]
    });

    try {
        await injector.start();
        await flush();
        assert.equal(runner.spawns.length, 1, "trusted baseline spawned once");

        fs.writeFileSync(dylib, "MUTATED_HELPER_BYTES!", { flag: "r+" });
        runner.exitOne();
        await flush();
        assert.equal(runner.kills.length, 1, "automatic relaunch rejected before another kill");
        assert.equal(runner.spawns.length, 1, "automatic relaunch rejected before another spawn");
        assert.equal(runner.hides.length, 1, "automatic relaunch did not schedule another hide");

        const beforeManual = {
            kills: runner.kills.length,
            spawns: runner.spawns.length,
            hides: runner.hides.length
        };
        const result = await injector.reinject();
        await flush();
        assert.deepEqual(result, { injected: [], skipped: ["Messages"] });
        assert.equal(runner.kills.length, beforeManual.kills, "manual reinject rejected before kill");
        assert.equal(runner.spawns.length, beforeManual.spawns, "manual reinject rejected before spawn");
        assert.equal(runner.hides.length, beforeManual.hides, "manual reinject rejected before hide");

        const logs = assertSafeInjectorLogs(logger, [dylib, "ORIGINAL_HELPER_BYTES", "MUTATED_HELPER_BYTES!"]);
        assert.equal(
            logs.split("\n").filter(line => line.includes("result=dylib_integrity_rejected")).length,
            2,
            "automatic and manual paths each retain one fixed rejection"
        );
        assert.match(logs, /helper reinject requested; result=scheduled injected_count=0 skipped_count=1/);
    } finally {
        await injector.stop();
        fs.unlinkSync(dylib);
    }
});

test("refresh() kills a running app whose target was disabled and stops relaunching", async () => {
    const runner = new MockRunner();
    const dylib = tmpDylib("HELPER_REFRESH_DYLIB_CANARY_5f77");
    const logger = new CapturingLogger();
    let enabled = true;
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 0,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => enabled
            }
        ]
    });

    await injector.start();
    await flush();
    assert.equal(runner.spawns.length, 1, "running after start");

    // Config toggle: disable the target, then refresh().
    enabled = false;
    await injector.refresh();
    await flush();
    assert.ok(runner.kills.includes("Messages"), "refresh killed the now-disabled app");
    assert.equal(runner.spawns.length, 1, "did not relaunch after being disabled");
    const logs = assertSafeInjectorLogs(logger, [dylib]);
    assert.match(logs, /helper injection target disabled; target=messages result=stopping/);

    await injector.stop();
    fs.unlinkSync(dylib);
});

test("stop is exact single-flight and a clean restart owns a fresh non-aborted generation", async () => {
    const runner = new DeferredLifecycleRunner();
    const abortCanary = "HELPER_ABORT_REJECTION_CANARY_840a /Users/private/helper.dylib";
    runner.rejectOnAbort = new Error(abortCanary);
    const logger = new CapturingLogger();
    const dylib = tmpDylib("HELPER_CLEAN_RESTART_DYLIB_CANARY_7d31");
    let enabled = true;
    const injector = new HelperInjector({
        runner,
        logger,
        backoffMs: 0,
        hideDelayMs: 60_000,
        stopDrainTimeoutMs: 20,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => enabled
            }
        ]
    });

    try {
        await injector.start();
        await waitFor(() => runner.spawns.length === 1, "generation A did not spawn");
        const firstSignal = runner.spawns[0]!.signal;
        assert.equal(firstSignal?.aborted, false);
        const killsBeforeStop = runner.kills.length;

        const firstStop = injector.stop();
        const secondStop = injector.stop();
        const sameStopPromise = firstStop === secondStop;
        await Promise.all([firstStop, secondStop]);
        assert.equal(sameStopPromise, true, "concurrent stops share the exact Promise object");
        assert.equal(
            runner.kills.length - killsBeforeStop,
            0,
            "concurrent stops abort the exact child without issuing a name-wide target kill"
        );
        assert.equal(firstSignal?.aborted, true, "generation A is aborted");
        const stoppedLogs = assertSafeInjectorLogs(logger, [abortCanary, dylib]);
        assert.equal(
            stoppedLogs.includes("helper injection failed"),
            false,
            "A's abort rejection cannot log as a retry"
        );
        assert.equal(
            stoppedLogs.includes("result=relaunching"),
            false,
            "A's abort rejection cannot announce a relaunch"
        );

        await injector.start();
        await waitFor(() => runner.spawns.length === 2, "generation B did not spawn");
        assert.notEqual(runner.spawns[1]!.signal, firstSignal, "restart owns a fresh AbortController");
        assert.equal(runner.spawns[1]!.signal?.aborted, false, "generation B starts with an open signal");

        await injector.start();
        await injector.refresh();
        await flush();
        assert.equal(runner.spawns.length, 2, "repeated start/refresh cannot create a duplicate loop");

        runner.killSettlesActive = true;
        const finalStop = injector.stop();
        await finalStop;
    } finally {
        enabled = false;
        for (const spawned of runner.spawns) spawned.resolve();
        await flush();
        fs.unlinkSync(dylib);
    }
});

test(
    "a timed-out stop retains fail-closed ownership until the exact late loop settles",
    { timeout: 8_000 },
    async () => {
        const runner = new DeferredLifecycleRunner();
        const logger = new CapturingLogger();
        const dylib = tmpDylib("HELPER_RETAINED_OWNER_DYLIB_CANARY_44f8");
        let enabled = true;
        const injector = new HelperInjector({
            runner,
            logger,
            backoffMs: 0,
            hideDelayMs: 25,
            stopDrainTimeoutMs: 5,
            targets: [
                {
                    appName: "Messages",
                    dylibPath: dylib,
                    expectedSha256: dylibSha256(dylib),
                    secret: helperSecret,
                    socketPath: helperSocketPath,
                    isEnabled: () => enabled
                }
            ]
        });

        try {
            await injector.start();
            await waitFor(() => runner.spawns.length === 1, "generation A did not spawn");
            const firstSignal = runner.spawns[0]!.signal;

            const failedStop = injector.stop();
            const stopFailure = await rejectedError(failedStop);
            assert.equal(stopFailure.message, "helper injection shutdown did not complete");
            assert.equal(stopFailure.message.includes(dylib), false, "the fixed failure contains no helper path");
            assert.equal(firstSignal?.aborted, true);
            const killsAfterFailedStop = runner.kills.length;
            const repeatedStop = injector.stop();
            assert.equal(repeatedStop, failedStop, "the rejected stop remains the exact admission fence");
            assert.equal((await rejectedError(repeatedStop)).message, stopFailure.message);
            assert.equal(runner.kills.length, killsAfterFailedStop, "the retained stop never signals the target twice");

            await new Promise(resolve => setTimeout(resolve, 35));
            assert.deepEqual(runner.hides, [], "a closed generation cannot fire its stale hide callback");
            for (const action of [
                () => injector.start(),
                () => injector.refresh(),
                () => injector.reinject().then(() => undefined)
            ]) {
                const blocked = await rejectedError(action());
                assert.equal(blocked.message, "helper injection shutdown did not complete");
            }
            assert.equal(runner.spawns.length, 1, "the retained owner blocks every overlapping start path");

            const logsBeforeLateExit = logger.calls.length;
            runner.settle(0);
            await flush();
            assert.equal(
                logger.calls.length,
                logsBeforeLateExit,
                "late A settlement has no stale relaunch or failure log"
            );

            await injector.start();
            await waitFor(() => runner.spawns.length === 2, "explicit retry did not start generation B");
            assert.equal(runner.spawns[1]!.signal?.aborted, false, "generation B owns a fresh open signal");
            await injector.start();
            await injector.refresh();
            await flush();
            assert.equal(runner.spawns.length, 2, "late A cleanup cannot erase B and admit a duplicate C");

            runner.settleOnAbort = true;
            await injector.stop();
            const retainedLogs = assertSafeInjectorLogs(logger, [dylib]);
            assert.match(retainedLogs, /helper injection shutdown deadline expired; result=ownership_retained/);
        } finally {
            enabled = false;
            runner.killSettlesActive = true;
            for (const spawned of runner.spawns) spawned.resolve();
            await flush();
            fs.unlinkSync(dylib);
        }
    }
);

test("stop aborts the exact child without issuing a name-wide kill before restart", async () => {
    const runner = new DeferredLifecycleRunner();
    runner.settleOnAbort = true;
    const dylib = tmpDylib("HELPER_LATE_KILL_OWNER_DYLIB_CANARY_29bd");
    let enabled = true;
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 60_000,
        stopDrainTimeoutMs: 5,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => enabled
            }
        ]
    });

    try {
        await injector.start();
        await waitFor(() => runner.spawns.length === 1, "generation A did not spawn");
        const killsBeforeStop = runner.kills.length;
        await injector.stop();
        assert.equal(runner.spawns[0]!.settled, true, "A's exact loop has already settled from abort");
        assert.equal(
            runner.kills.length,
            killsBeforeStop,
            "stop does not target a possibly unrelated replacement by application name"
        );

        await injector.start();
        await waitFor(() => runner.spawns.length === 2, "generation B did not start after the exact child settled");
        assert.equal(runner.spawns[1]!.signal?.aborted, false);

        await injector.stop();
    } finally {
        enabled = false;
        for (const spawned of runner.spawns) spawned.resolve();
        await flush();
        fs.unlinkSync(dylib);
    }
});

test("an admitted hide remains owned so an old generation cannot hide its replacement", async () => {
    const runner = new DeferredLifecycleRunner();
    runner.settleOnAbort = true;
    const dylib = tmpDylib("HELPER_LATE_HIDE_OWNER_DYLIB_CANARY_661c");
    let enabled = true;
    const injector = new HelperInjector({
        runner,
        logger: silent,
        backoffMs: 0,
        hideDelayMs: 0,
        stopDrainTimeoutMs: 5,
        targets: [
            {
                appName: "Messages",
                dylibPath: dylib,
                expectedSha256: dylibSha256(dylib),
                secret: helperSecret,
                socketPath: helperSocketPath,
                isEnabled: () => enabled
            }
        ]
    });

    try {
        const hideGate = runner.holdNextHide();
        await injector.start();
        await waitFor(() => runner.spawns.length === 1, "generation A did not spawn");
        await hideGate.started;
        assert.deepEqual(runner.hides, ["Messages"], "A's hide operation is physically admitted");

        const failedStop = injector.stop();
        assert.equal((await rejectedError(failedStop)).message, "helper injection shutdown did not complete");
        assert.equal(runner.spawns[0]!.settled, true, "A's process loop settled while its hide remained pending");
        assert.equal((await rejectedError(injector.start())).message, "helper injection shutdown did not complete");
        assert.equal(runner.spawns.length, 1, "the admitted A hide prevents generation B overlap");

        hideGate.release();
        await flush();
        await injector.start();
        await waitFor(() => runner.spawns.length === 2, "generation B did not start after A's hide settled");
        assert.equal(runner.spawns[1]!.signal?.aborted, false);

        await injector.stop();
    } finally {
        enabled = false;
        for (const spawned of runner.spawns) spawned.resolve();
        await flush();
        fs.unlinkSync(dylib);
    }
});
