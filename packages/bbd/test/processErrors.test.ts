import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createFatalProcessErrorHandlers } from "../src/bootstrap/processErrors";
import { BackendStartupError, handleBbdStartupFailure } from "../src/bootstrap/startupFailure";

const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli");
const fixture = fileURLToPath(new URL("./fixtures/processErrorFixture.ts", import.meta.url));
const PRIVATE_ERROR_TEXT =
    "the violet otter left at midnight password=stderr-secret /Users/alice/Library/private-message.txt";

function runFatalFixture(mode: string, logFile: string): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [tsxCli, fixture, mode, logFile], {
            stdio: ["ignore", "ignore", "pipe"]
        });
        let stderr = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
        });
        child.once("error", reject);
        child.once("exit", (code) => resolve({ code, stderr }));
    });
}

test("an unhandled rejection is durably logged before requesting exit 1", () => {
    const order: string[] = [];
    const rejection = Object.assign(new Error(PRIVATE_ERROR_TEXT), { code: "EIO", errno: -5 });
    const handlers = createFatalProcessErrorHandlers({
        logger: {
            fatal(message, ...args) {
                order.push(`log:${message}:args=${args.length}`);
            }
        },
        exit: (code) => order.push(`exit:${code}`)
    });

    handlers.unhandledRejection(rejection);

    assert.deepEqual(order, [
        "log:fatal unhandled rejection; exiting because process state is unknown; code=EIO errno=-5:args=0",
        "exit:1"
    ]);
    assert.doesNotMatch(order.join("\n"), /violet otter|stderr-secret|alice|private-message/);
});

test("an uncaught exception exits once even if another fatal event follows", () => {
    const logged: string[] = [];
    const exits: number[] = [];
    const handlers = createFatalProcessErrorHandlers({
        logger: { fatal: (message) => logged.push(message) },
        exit: (code) => exits.push(code)
    });

    handlers.uncaughtException(new Error("first"));
    handlers.unhandledRejection(new Error("second"));

    assert.deepEqual(logged, ["fatal uncaught exception; exiting because process state is unknown; details=omitted"]);
    assert.deepEqual(exits, [1]);
});

test("a broken fatal logger cannot prevent process exit", () => {
    const exits: number[] = [];
    const originalError = console.error;
    const fallback: unknown[][] = [];
    console.error = (...args: unknown[]) => fallback.push(args);
    try {
        const handlers = createFatalProcessErrorHandlers({
            logger: {
                fatal() {
                    throw Object.assign(new Error(`disk unavailable ${PRIVATE_ERROR_TEXT}`), {
                        code: "EACCES",
                        errno: -13
                    });
                }
            },
            exit: (code) => exits.push(code)
        });

        assert.doesNotThrow(() =>
            handlers.uncaughtException(Object.assign(new Error(PRIVATE_ERROR_TEXT), { code: "EPRIVATE" }))
        );
        assert.deepEqual(exits, [1]);
        assert.equal(fallback.length, 1);
        assert.equal(fallback[0]?.length, 1, "stderr receives one already-formatted string, not Error objects");
        const stderr = String(fallback[0]?.[0]);
        assert.match(stderr, /fatal uncaught exception; durable logging failed/);
        assert.match(stderr, /code=EACCES/);
        assert.match(stderr, /errno=-13/);
        assert.doesNotMatch(stderr, /violet otter|stderr-secret|alice|private-message/);
    } finally {
        console.error = originalError;
    }
});

test("the headless startup fallback keeps safe error codes but omits arbitrary prose", () => {
    const exits: number[] = [];
    const originalError = console.error;
    const fallback: unknown[][] = [];
    console.error = (...args: unknown[]) => fallback.push(args);
    try {
        handleBbdStartupFailure(
            Object.assign(new Error(PRIVATE_ERROR_TEXT), { code: "EADDRINUSE", status: 503 }),
            (code) => exits.push(code)
        );
    } finally {
        console.error = originalError;
    }

    assert.deepEqual(exits, [1]);
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]?.length, 1);
    const stderr = String(fallback[0]?.[0]);
    assert.match(stderr, /backend failed to start/);
    assert.match(stderr, /code=EADDRINUSE/);
    assert.match(stderr, /status=503/);
    assert.doesNotMatch(stderr, /violet otter|stderr-secret|alice|private-message/);
});

test("the headless startup fallback names the failed part and a reviewed SQLite code", () => {
    class SqliteError extends Error {}
    const exits: number[] = [];
    const originalError = console.error;
    const fallback: unknown[][] = [];
    console.error = (...args: unknown[]) => fallback.push(args);
    try {
        handleBbdStartupFailure(
            new BackendStartupError("settings", Object.assign(new SqliteError(PRIVATE_ERROR_TEXT), { code: "SQLITE_BUSY" })),
            (code) => exits.push(code)
        );
    } finally {
        console.error = originalError;
    }

    assert.deepEqual(exits, [1]);
    assert.equal(fallback.length, 1);
    assert.deepEqual(fallback[0], [
        "[bbd] backend failed to start; part=settings; error=SqliteError; sqlite=SQLITE_BUSY; details=omitted"
    ]);
    assert.doesNotMatch(String(fallback[0]?.[0]), /violet otter|stderr-secret|alice|private-message/);
});

test("the fallback rejects an identifier-shaped private value in error.code", () => {
    const exits: number[] = [];
    const originalError = console.error;
    const fallback: unknown[][] = [];
    console.error = (...args: unknown[]) => fallback.push(args);
    try {
        handleBbdStartupFailure(
            Object.assign(new Error(PRIVATE_ERROR_TEXT), { code: "PRIVATE_MESSAGE_CANARY" }),
            (code) => exits.push(code)
        );
    } finally {
        console.error = originalError;
    }

    assert.deepEqual(exits, [1]);
    const stderr = String(fallback[0]?.[0]);
    assert.match(stderr, /details=omitted/);
    assert.doesNotMatch(stderr, /PRIVATE_MESSAGE_CANARY|violet otter|stderr-secret|alice|private-message/);
});

test("a broken Electron startup logger cannot prevent process exit", async () => {
    const { createShellFatalProcessErrorHandlers } = await import("../../server/src/processErrors");
    const exits: number[] = [];
    const handlers = createShellFatalProcessErrorHandlers({
        log() {
            throw new Error("startup log unavailable");
        },
        exit: (code) => exits.push(code)
    });

    assert.doesNotThrow(() => handlers.unhandledRejection(new Error("fatal")));
    assert.deepEqual(exits, [1]);
});

test("Electron startup-log formatters omit private prose and identifier-shaped fake codes", async () => {
    const { formatSafeShellError } = await import("../../server/src/processErrors");
    const error = Object.assign(new Error(PRIVATE_ERROR_TEXT), {
        code: "PRIVATE_MESSAGE_CANARY",
        status: 503
    });

    for (const context of ["autoLockFailed", "backendRespawnFailed", "backendStartupFailed"] as const) {
        const diagnostic = formatSafeShellError(context, error);
        assert.match(diagnostic, /(?:auto-lock failed|backend (?:respawn failed|failed to start))/);
        assert.match(diagnostic, /status=503/);
        assert.doesNotMatch(diagnostic, /PRIVATE_MESSAGE_CANARY|violet otter|stderr-secret|alice|private-message/);
    }
});

test("daemon and Electron fatal policies persist only their reviewed diagnostics and terminate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-fatal-policy-"));
    try {
        for (const mode of ["bbd-rejection", "bbd-exception", "shell-rejection", "shell-exception"]) {
            const logFile = path.join(dir, `${mode}.log`);
            const result = await runFatalFixture(mode, logFile);
            assert.equal(result.code, 1, `${mode} must terminate with failure; stderr=${result.stderr}`);
            const diagnostic = fs.readFileSync(logFile, "utf8");
            const expectedKind = mode.endsWith("rejection")
                ? mode.startsWith("bbd-")
                    ? /unhandled rejection/
                    : /unhandledRejection/
                : mode.startsWith("bbd-")
                ? /uncaught exception/
                : /uncaughtException/;
            assert.match(diagnostic, expectedKind);
            assert.match(diagnostic, /code=EIO/);
            assert.match(diagnostic, /errno=-5/);
            assert.doesNotMatch(
                diagnostic,
                /(?:bbd|shell)-(?:rejection|exception)|sentinel|violet otter|shell-secret|alice|private\.txt/
            );
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
