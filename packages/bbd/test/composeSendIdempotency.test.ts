import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBbdBackend, type BackendOptions, type RunningBackend } from "../src/backend";
import type { Logger, LogLevel } from "../src/core/logger";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { IdempotencyCacheError } from "../src/messaging/IdempotencyCache";
import { composeSendIdempotency } from "../src/messaging/composeSendIdempotency";
import { TestContactsSource, TestPermissions } from "./support/TestBackendHost";

// A send-history file that cannot be opened turns off only the sends it guards, never Gator itself.

const CANARY = "SEND_HISTORY_CANARY";
const DAMAGED_CONTENTS = `not a database ${CANARY}`;
const DEGRADED = {
    ok: false,
    detail: "Send idempotency persistence is unavailable for some sends; they are refused or paused",
    classification: { state: "degraded", requirement: "required" }
} as const;
const UNHEALTHY = {
    ok: false,
    detail: "Send idempotency persistence is unavailable",
    classification: { state: "unhealthy", requirement: "required" }
} as const;
const SEND_FILE_WARNING =
    "send history: send-idempotency.db could not be opened, so sends from phones are refused " +
    "(receiving messages still works) until Gator restarts with a working file; " +
    "error=SqliteError; sqlite=SQLITE_NOTADB; details=omitted";
const SCHEDULED_FILE_WARNING =
    "send history: scheduled-send-idempotency.db could not be opened, so scheduled messages wait and stay " +
    "pending until Gator restarts with a working file; error=SqliteError; sqlite=SQLITE_NOTADB; details=omitted";

interface RecordedLog {
    level: LogLevel;
    message: string;
    args: unknown[];
}

/** Records every Logger call, so a test can check each exact line and that it got one string. */
function recordingLogger(): { logger: Logger; entries: RecordedLog[] } {
    const entries: RecordedLog[] = [];
    const record =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            entries.push({ level, message, args });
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
    return { logger, entries };
}

/** Each line is one string that holds neither the file's contents nor the data folder's path. */
function assertSafeLines(entries: readonly RecordedLog[], directory: string): void {
    for (const entry of entries) {
        assert.deepEqual(entry.args, [], "each Logger call gets exactly one string");
        assert.equal(entry.message.includes(CANARY), false, "file contents never reach the log");
        assert.equal(entry.message.includes(directory), false, "the data folder path never reaches the log");
    }
}

async function withDamagedFile(file: string, run: (directory: string) => Promise<void>): Promise<void> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-send-history-"));
    try {
        fs.writeFileSync(path.join(directory, file), DAMAGED_CONTENTS, { mode: 0o600 });
        await run(directory);
        assert.equal(
            fs.readFileSync(path.join(directory, file), "utf8"),
            DAMAGED_CONTENTS,
            "Gator never changes, replaces or deletes the damaged file"
        );
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

const refusedForUnavailableHistory = (error: unknown): boolean =>
    error instanceof IdempotencyCacheError && error.type === "idempotency_persistence_unavailable";

test("a send-idempotency.db that cannot be opened refuses phone sends instead of stopping composition", async () => {
    await withDamagedFile("send-idempotency.db", async directory => {
        const { logger, entries } = recordingLogger();
        // Before this fix composition threw here, which stopped Gator at startup (part=send-history).
        const composition = composeSendIdempotency({ directory, ttlMs: 60_000, logger });
        try {
            assert.deepEqual(composition.service.health?.(), DEGRADED);
            let calls = 0;
            await assert.rejects(
                composition.send.run("k", "f", async () => {
                    calls += 1;
                    return { guid: "never-sent" };
                }),
                refusedForUnavailableHistory
            );
            assert.equal(calls, 0, "the send is refused before its work starts");
            assert.equal(composition.send.isPersistenceAvailable(), false);

            assert.equal(composition.scheduled.isPersistenceAvailable(), true);
            assert.deepEqual(await composition.scheduled.run("s", "f", async () => ({ accepted: true })), {
                accepted: true
            });
            assert.deepEqual(
                entries.map(entry => `${entry.level}:${entry.message}`),
                [`warn:${SEND_FILE_WARNING}`]
            );
            assertSafeLines(entries, directory);
        } finally {
            assert.doesNotThrow(() => composition.close());
        }
        assert.deepEqual(composition.service.health?.(), UNHEALTHY, "a closed composition is unhealthy");
    });
});

test("a scheduled-send-idempotency.db that cannot be opened refuses scheduled sends instead of stopping composition", async () => {
    await withDamagedFile("scheduled-send-idempotency.db", async directory => {
        const { logger, entries } = recordingLogger();
        const composition = composeSendIdempotency({ directory, ttlMs: 60_000, logger });
        try {
            assert.deepEqual(composition.service.health?.(), DEGRADED);
            let calls = 0;
            await assert.rejects(
                composition.scheduled.run("scheduled:id:0:text", "f", async () => {
                    calls += 1;
                    return { accepted: true };
                }),
                refusedForUnavailableHistory
            );
            assert.equal(calls, 0, "the scheduled send is refused before its work starts");
            assert.equal(composition.scheduled.isPersistenceAvailable(), false);

            assert.equal(composition.send.isPersistenceAvailable(), true);
            assert.deepEqual(await composition.send.run("k", "f", async () => ({ guid: "sent-once" })), {
                guid: "sent-once"
            });
            assert.deepEqual(
                entries.map(entry => `${entry.level}:${entry.message}`),
                [`warn:${SCHEDULED_FILE_WARNING}`]
            );
            assertSafeLines(entries, directory);
        } finally {
            assert.doesNotThrow(() => composition.close());
        }
    });
});

test("working send-history files are healthy until closed (pinning: passes before and after)", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-send-history-"));
    try {
        const { logger, entries } = recordingLogger();
        const composition = composeSendIdempotency({ directory, ttlMs: 60_000, logger });
        assert.deepEqual(composition.service.health?.(), {
            ok: true,
            detail: "Send idempotency persistence is active",
            classification: { state: "healthy", requirement: "required" }
        });
        composition.close();
        assert.deepEqual(composition.service.health?.(), UNHEALTHY);
        assert.deepEqual(entries, [], "working files log nothing");
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

// The same isolated, fail-closed seams uploadStagingStartup.test.ts passes to the real backend.
const failClosed = (seam: string) => async (): Promise<never> => {
    throw new Error(`${seam} is disabled in this test`);
};
const ISOLATED_SEAMS: BackendOptions = {
    fcmFetch: failClosed("FCM transport"),
    firebaseSetupFetch: failClosed("Firebase setup transport"),
    webPushTestAdapter: { fetch: failClosed("Web Push transport"), resolver: failClosed("Web Push resolver") },
    urlPreviewProxy: {
        service: { name: "test-url-preview-disabled", start: () => undefined, stop: () => undefined },
        preview: failClosed("URL preview transport")
    },
    cloudflareDdnsFetch: failClosed("DDNS transport"),
    appleScriptRunner: { run: failClosed("AppleScript execution") },
    findMyRunner: failClosed("Find My execution"),
    autoStartReconciler: {
        apply: async () => undefined,
        status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
    }
};

test("damaged send-history files no longer stop Gator from starting", async () => {
    // A short /tmp root keeps the helper socket path under the macOS 104-byte limit.
    const root = fs.mkdtempSync(path.join("/tmp", "bbd-sh-"));
    const privateApiHomeDir = path.join(root, "private-api-home");
    for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
        fs.mkdirSync(path.join(privateApiHomeDir, "Library", "Containers", bundleId, "Data"), {
            recursive: true,
            mode: 0o700
        });
    }
    fs.mkdirSync(path.join(root, "messages"), { mode: 0o700 });
    const damagedFiles = ["send-idempotency.db", "scheduled-send-idempotency.db"].map(file => path.join(root, file));
    for (const file of damagedFiles) fs.writeFileSync(file, DAMAGED_CONTENTS, { mode: 0o600 });

    const { logger, entries } = recordingLogger();
    let scheduledTick: (() => Promise<number>) | undefined;
    let running: RunningBackend | undefined;
    try {
        // Before this fix startup failed here with part=send-history, so receiving messages stopped too.
        running = await startBbdBackend({
            ...ISOLATED_SEAMS,
            logger,
            userDataPath: root,
            messagesDir: path.join(root, "messages"),
            privateApiHomeDir,
            logsDir: path.join(root, "logs"),
            port: 0,
            password: `test-password-${randomUUID()}`,
            localAuthToken: `test-local-admin-${randomUUID()}`,
            schedulerIntervalMs: 60_000,
            captureScheduledMessageTick: tick => {
                scheduledTick = tick;
            },
            findMyCachePaths: {
                devices: path.join(root, "findmy-cache", "Devices.data"),
                items: path.join(root, "findmy-cache", "Items.data"),
                itemGroups: path.join(root, "findmy-cache", "ItemGroups.data"),
                localStorage: path.join(root, "findmy-cache", "LocalStorage.db"),
                fmfFriends: path.join(root, "findmy-cache", "FriendCacheData.data")
            },
            contactsSource: new TestContactsSource(),
            permissions: new TestPermissions(),
            secretStore: new InMemorySecretStore()
        });

        assert.deepEqual((await running.daemon.health())["send-idempotency"], DEGRADED);
        assert.ok(scheduledTick, "the scheduler trigger was captured");
        assert.equal(await scheduledTick(), 0);
        assert.equal(await scheduledTick(), 0);

        const lines = entries
            .filter(entry => entry.message.startsWith("send history: ") || entry.message.startsWith("scheduler: "))
            .map(entry => `${entry.level}:${entry.message}`);
        assert.deepEqual(lines, [
            `warn:${SEND_FILE_WARNING}`,
            `warn:${SCHEDULED_FILE_WARNING}`,
            "warn:scheduler: paused because scheduled-send-idempotency.db could not be opened; due messages stay pending"
        ]);
        assertSafeLines(
            entries.filter(entry => entry.message.startsWith("send history: ")),
            root
        );

        await running.stop();
        for (const file of damagedFiles) {
            assert.equal(fs.readFileSync(file, "utf8"), DAMAGED_CONTENTS, "Gator never replaces or deletes the file");
        }
    } finally {
        await running?.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
