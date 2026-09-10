import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { excludeFromBackups, type BackupExclusionRunner } from "../src/host-platform/backupExclusion";
import { composeBackendEnvironment } from "../src/bootstrap/composeBackendEnvironment";
import type { Logger, LogLevel } from "../src/core/logger";

type RecordedLog = { level: LogLevel; args: unknown[] };

function recordingLogger(): { logger: Logger; calls: RecordedLog[] } {
    const calls: RecordedLog[] = [];
    const record =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            calls.push({ level, args: [message, ...args] });
        };
    const logger: Logger = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => logger
    };
    return { logger, calls };
}

test("backup exclusion prepares, deduplicates, and invokes bounded sticky tmutil safely", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-exclusion-"));
    const canonicalTempRoot = fs.realpathSync(tempRoot);
    const privateCanary = "PRIVATE_BACKUP_PATH_d17f";
    const privateRoot = path.join(tempRoot, privateCanary);
    const nestedRoot = path.join(privateRoot, "logs");
    const siblingRoot = path.join(tempRoot, "separate-logs");
    const canonicalPrivateRoot = path.join(canonicalTempRoot, privateCanary);
    const canonicalSiblingRoot = path.join(canonicalTempRoot, "separate-logs");
    const invocations: Array<{
        command: string;
        args: string[];
        timeout: number;
        env: NodeJS.ProcessEnv;
    }> = [];
    let activeRunners = 0;
    let maximumActiveRunners = 0;
    const run: BackupExclusionRunner = async (command, args, options) => {
        invocations.push({ command, args, timeout: options.timeout, env: options.env });
        activeRunners += 1;
        maximumActiveRunners = Math.max(maximumActiveRunners, activeRunners);
        await new Promise<void>(resolve => setImmediate(resolve));
        activeRunners -= 1;
    };
    const { logger, calls } = recordingLogger();

    fs.mkdirSync(privateRoot, { mode: 0o755 });
    try {
        await excludeFromBackups([nestedRoot, privateRoot, siblingRoot, privateRoot], logger, {
            platform: () => "darwin",
            run,
            isExcluded: async () => false
        });

        assert.equal(fs.statSync(privateRoot).mode & 0o777, 0o700);
        assert.equal(fs.statSync(nestedRoot).mode & 0o777, 0o700);
        assert.equal(fs.statSync(siblingRoot).mode & 0o777, 0o700);
        assert.deepEqual(
            invocations.map(({ command, args, timeout }) => ({ command, args, timeout })),
            [
                {
                    command: "/usr/bin/tmutil",
                    args: ["addexclusion", canonicalPrivateRoot],
                    timeout: 5_000
                },
                {
                    command: "/usr/bin/tmutil",
                    args: ["addexclusion", canonicalSiblingRoot],
                    timeout: 5_000
                }
            ]
        );
        assert.equal(maximumActiveRunners, 1, "tmutil requests must be serialized");
        assert.ok(
            invocations.every(call => !call.args.includes("-p")),
            "the unprivileged exclusion stays sticky"
        );
        assert.ok(
            invocations.every(call => call.env !== process.env),
            "child processes receive a fresh allowlisted env"
        );
        assert.deepEqual(
            calls,
            Array.from({ length: 2 }, () => ({
                level: "debug" as const,
                args: ["excluded sensitive runtime directory from Time Machine backups"]
            }))
        );
        assert.ok(!JSON.stringify(calls).includes(privateCanary));
        assert.ok(!JSON.stringify(calls).includes(canonicalPrivateRoot));
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("backup exclusion skips mutation when the current directory is already excluded", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-already-excluded-"));
    const excludedRoot = path.join(tempRoot, "excluded-root");
    const canonicalExcludedRoot = path.join(fs.realpathSync(tempRoot), "excluded-root");
    const statusChecks: string[] = [];
    let mutations = 0;
    const { logger, calls } = recordingLogger();

    try {
        await excludeFromBackups([excludedRoot], logger, {
            platform: () => "darwin",
            isExcluded: async directory => {
                statusChecks.push(directory);
                return true;
            },
            run: async () => {
                mutations += 1;
            }
        });

        assert.deepEqual(statusChecks, [canonicalExcludedRoot]);
        assert.equal(mutations, 0);
        assert.deepEqual(calls, [
            {
                level: "debug",
                args: ["excluded sensitive runtime directory from Time Machine backups"]
            }
        ]);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("backup exclusion isolates runner failures and logs only safe metadata", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-failure-"));
    const canonicalTempRoot = fs.realpathSync(tempRoot);
    const privateCanary = "PRIVATE_BACKUP_ERROR_6f8a";
    const failingRoot = path.join(tempRoot, privateCanary);
    const successfulRoot = path.join(tempRoot, "successful-root");
    const canonicalFailingRoot = path.join(canonicalTempRoot, privateCanary);
    const invokedPaths: string[] = [];
    const run: BackupExclusionRunner = async (_command, args) => {
        invokedPaths.push(args[1]!);
        if (args[1] !== canonicalFailingRoot) return;
        const error = new Error(`Bearer ${privateCanary} ${args[1]}`) as Error & { code: string };
        error.code = "EACCES";
        throw error;
    };
    const { logger, calls } = recordingLogger();

    try {
        await assert.doesNotReject(
            excludeFromBackups([failingRoot, successfulRoot], logger, {
                platform: () => "darwin",
                run,
                isExcluded: async () => false
            })
        );

        assert.deepEqual(invokedPaths, [canonicalFailingRoot, path.join(canonicalTempRoot, "successful-root")]);
        assert.deepEqual(
            calls.filter(call => call.level === "warn"),
            [
                {
                    level: "warn",
                    args: ["sensitive runtime backup exclusion failed; non-fatal; code=EACCES"]
                }
            ]
        );
        assert.equal(calls.filter(call => call.level === "debug").length, 1);
        assert.ok(!JSON.stringify(calls).includes(privateCanary));
        assert.ok(!JSON.stringify(calls).includes(canonicalFailingRoot));
        assert.ok(calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"));
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("backup exclusion classifies execFile timeouts without logging private data", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-timeout-"));
    const privateCanary = "PRIVATE_BACKUP_TIMEOUT_954b";
    const timeoutRoot = path.join(tempRoot, privateCanary);
    const { logger, calls } = recordingLogger();

    try {
        await excludeFromBackups([timeoutRoot], logger, {
            platform: () => "darwin",
            isExcluded: async () => false,
            run: async () => {
                const error = new Error(privateCanary) as Error & {
                    code: null;
                    killed: boolean;
                    signal: string;
                };
                error.code = null;
                error.killed = true;
                error.signal = "SIGTERM";
                throw error;
            }
        });

        assert.deepEqual(calls, [
            {
                level: "warn",
                args: ["sensitive runtime backup exclusion failed; non-fatal; code=ETIMEDOUT"]
            }
        ]);
        assert.ok(!JSON.stringify(calls).includes(privateCanary));
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("backup exclusion rejects final and ancestor symlinks without touching their targets", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-symlink-"));
    const ancestorTarget = path.join(tempRoot, "ancestor-target");
    const ancestorLink = path.join(tempRoot, "ancestor-link");
    const finalTarget = path.join(tempRoot, "final-target");
    const finalLink = path.join(tempRoot, "final-link");
    let runs = 0;
    const { logger, calls } = recordingLogger();

    fs.mkdirSync(ancestorTarget, { mode: 0o755 });
    fs.mkdirSync(finalTarget, { mode: 0o755 });
    fs.symlinkSync(ancestorTarget, ancestorLink);
    fs.symlinkSync(finalTarget, finalLink);
    try {
        await excludeFromBackups([path.join(ancestorLink, "child"), finalLink], logger, {
            platform: () => "darwin",
            run: async () => {
                runs += 1;
            }
        });

        assert.equal(runs, 0);
        assert.equal(fs.existsSync(path.join(ancestorTarget, "child")), false);
        assert.equal(fs.statSync(ancestorTarget).mode & 0o777, 0o755);
        assert.equal(fs.statSync(finalTarget).mode & 0o777, 0o755);
        assert.equal(calls.filter(call => call.level === "warn").length, 2);
        assert.ok(calls.every(call => !JSON.stringify(call).includes(tempRoot)));
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("backup exclusion is a silent no-op without filesystem changes off macOS", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-nondarwin-"));
    const missingRoot = path.join(tempRoot, "must-not-exist");
    let runs = 0;
    const { logger, calls } = recordingLogger();
    try {
        await excludeFromBackups([missingRoot], logger, {
            platform: () => "linux",
            run: async () => {
                runs += 1;
            }
        });
        assert.equal(runs, 0);
        assert.equal(fs.existsSync(missingRoot), false);
        assert.deepEqual(calls, []);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("both production entrypoints explicitly opt into backup exclusions", () => {
    for (const relativePath of ["../src/main.ts", "../src/daemon-entry.ts"]) {
        const source = fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");
        assert.match(source, /import \{ excludeFromBackups \} from "\.\/host-platform\/backupExclusion";/);
        assert.match(source, /backupExcluder:\s*excludeFromBackups/);
    }
});

test("backend environment inventories every current Gator-owned backup root", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-backup-roots-"));
    const userDataPath = path.join(tempRoot, "state");
    const logsDir = path.join(tempRoot, "logs");
    const privateApiHomeDir = path.join(tempRoot, "home");

    try {
        const environment = composeBackendEnvironment({
            userDataPath,
            logsDir,
            privateApiHomeDir,
            messagesDir: path.join(privateApiHomeDir, "Library", "Messages")
        });
        const canonicalUserDataPath = fs.realpathSync(userDataPath);

        assert.deepEqual(environment.backupExclusionRoots, [
            canonicalUserDataPath,
            logsDir,
            path.join(canonicalUserDataPath, "FindMyKeys"),
            path.join(canonicalUserDataPath, "cache", "private-temp"),
            path.join(
                privateApiHomeDir,
                "Library",
                "Containers",
                "com.apple.MobileSMS",
                "Data",
                "Library",
                "Application Support",
                "bluebubbles-helper",
                "uploads",
                "gator-server"
            )
        ]);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
