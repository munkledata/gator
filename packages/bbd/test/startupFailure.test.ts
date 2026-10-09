import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";

import { startBbdBackend, type BackendOptions } from "../src/backend";
import { reportDaemonEntryStartupFailure, type DaemonEntryParentMessage } from "../src/bootstrap/daemon";
import { BackendStartupError, formatStartupCause } from "../src/bootstrap/startupFailure";
import { LogBuffer, bufferedConsoleSink } from "../src/core/logBuffer";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { TestBackendHost, TestContactsSource, TestPermissions } from "./support/TestBackendHost";

// When Gator cannot start, its logs must name the part that failed with a fixed id, never error text.

const silent = createConsoleLogger("startup-failure-test", { level: "fatal" });

function refuse(feature: string): never {
    throw new Error(`startup failure test: ${feature} is disabled`);
}

/** Short root under /tmp, like TestBackendHost, so helper socket paths stay under the macOS limit. */
function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join("/tmp", prefix));
}

/**
 * The same isolated seams TestBackendHost passes, so nothing touches the real Keychain, Messages or
 * network. TestBackendHost boots at once, so it cannot plant the bad state first; these tests do.
 */
function isolatedBackendOptions(root: string, logger: Logger = silent): BackendOptions {
    const messagesDir = path.join(root, "messages");
    const privateApiHomeDir = path.join(root, "private-api-home");
    fs.mkdirSync(messagesDir, { recursive: true, mode: 0o700 });
    for (const bundleId of ["com.apple.MobileSMS", "com.apple.FaceTime"]) {
        fs.mkdirSync(path.join(privateApiHomeDir, "Library", "Containers", bundleId, "Data"), {
            recursive: true,
            mode: 0o700
        });
    }
    return {
        userDataPath: root,
        messagesDir,
        privateApiHomeDir,
        logsDir: path.join(root, "logs"),
        port: 0,
        password: "example-startup-failure-password",
        localAuthToken: "example-startup-failure-local-token",
        schedulerIntervalMs: 60_000,
        fcmFetch: async () => refuse("FCM"),
        firebaseSetupFetch: async () => refuse("Firebase setup"),
        webPushTestAdapter: {
            fetch: async () => refuse("Web Push"),
            resolver: async () => refuse("Web Push DNS")
        },
        urlPreviewProxy: {
            service: { name: "test-url-preview-disabled", start: () => undefined, stop: () => undefined },
            preview: async () => refuse("URL preview")
        },
        cloudflareDdnsFetch: async () => refuse("DDNS"),
        appleScriptRunner: { run: async () => refuse("AppleScript") },
        findMyRunner: async () => refuse("Find My"),
        findMyCachePaths: {
            devices: path.join(root, "findmy-cache", "Devices.data"),
            items: path.join(root, "findmy-cache", "Items.data"),
            itemGroups: path.join(root, "findmy-cache", "ItemGroups.data"),
            localStorage: path.join(root, "findmy-cache", "LocalStorage.db"),
            fmfFriends: path.join(root, "findmy-cache", "FriendCacheData.data")
        },
        contactsSource: new TestContactsSource(),
        permissions: new TestPermissions(),
        secretStore: new InMemorySecretStore(),
        autoStartReconciler: {
            apply: async () => undefined,
            status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
        },
        logger
    };
}

/** Start the backend and return what it threw; fail the test if it started instead. */
async function startupError(start: () => Promise<unknown>): Promise<unknown> {
    try {
        await start();
    } catch (error) {
        return error;
    }
    assert.fail("startup was expected to stop");
}

/** Keeps every log message so a test can check exactly what was written. */
function recordingLogger(): { logger: Logger; messages: string[] } {
    const messages: string[] = [];
    const record = (message: string): void => {
        messages.push(message);
    };
    const logger: Logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    return { logger, messages };
}

test("a linked cache folder stops startup at data-folders, and bbd.log in the separate log folder says so", async () => {
    const root = makeTempDir("bbd-sf-");
    const elsewhere = makeTempDir("bbd-sf-cache-");
    const logsDir = makeTempDir("bbd-sf-logs-");
    // A common real cause: moving cache to another disk and leaving a link in its place.
    fs.symlinkSync(elsewhere, path.join(root, "cache"));
    // The same logger and buffer daemon-entry hands to the backend and to the failure report.
    const logBuffer = new LogBuffer(500);
    const logger = createConsoleLogger("bbd", { sink: bufferedConsoleSink(logBuffer) });
    try {
        const error = await startupError(() =>
            startBbdBackend({ ...isolatedBackendOptions(root, logger), logsDir, logBuffer })
        );
        assert.ok(error instanceof BackendStartupError, "startup failures are wrapped with the part that failed");
        assert.equal(error.part, "data-folders");

        const messages: DaemonEntryParentMessage[] = [];
        const exits: number[] = [];
        reportDaemonEntryStartupFailure(error, { logger, postMessage: message => messages.push(message) }, code =>
            exits.push(code)
        );

        const bbdLog = fs.readFileSync(path.join(logsDir, "bbd.log"), "utf8");
        assert.ok(
            bbdLog.includes(
                "bbd backend failed to start; result=exiting; part=data-folders; error=Error; details=omitted"
            ),
            "bbd.log names the failed part even though the data folder could not be prepared"
        );
        assert.deepEqual(messages, [{ type: "error", message: "backend failed to start", part: "data-folders" }]);
        assert.deepEqual(exits, [1]);
        for (const privatePath of [root, elsewhere, logsDir, fs.realpathSync(root), fs.realpathSync(elsewhere)]) {
            assert.equal(bbdLog.includes(privatePath), false, "bbd.log never names a folder path");
        }
    } finally {
        for (const directory of [root, elsewhere, logsDir]) fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("a config.db that is not a database stops startup at settings and names the SQLite code", async () => {
    const root = makeTempDir("bbd-sf-");
    fs.writeFileSync(path.join(root, "config.db"), "not a database", { mode: 0o600 });
    try {
        const error = await startupError(() => startBbdBackend(isolatedBackendOptions(root)));
        assert.ok(error instanceof BackendStartupError);
        assert.equal(error.part, "settings");
        assert.equal(formatStartupCause(error.cause), "error=SqliteError; sqlite=SQLITE_NOTADB; details=omitted");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a port that is already in use stops startup at services, and the rollback line names http", async t => {
    const blocker = createServer();
    await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen({ host: "127.0.0.1", port: 0 }, () => {
            blocker.off("error", reject);
            resolve();
        });
    });
    t.after(
        () =>
            new Promise<void>((resolve, reject) => {
                blocker.close(error => (error ? reject(error) : resolve()));
            })
    );
    const address = blocker.address();
    assert.ok(address && typeof address === "object");
    const { logger, messages } = recordingLogger();

    const error = await startupError(() => TestBackendHost.create({ port: address.port, logger }));

    assert.ok(error instanceof BackendStartupError);
    assert.equal(error.part, "services");
    assert.equal((error.cause as NodeJS.ErrnoException).code, "EADDRINUSE");
    const rollback = messages.filter(message => message.includes("outcome=failed-rollback"));
    assert.equal(rollback.length, 1, "one service failed to start");
    assert.match(rollback[0]!, /; service=http; code=EADDRINUSE/);
});

test("formatStartupCause keeps only a class name that looks like one and a real SQLite code", () => {
    const privatePath = "/Users/private/STARTUP_CAUSE_PATH_CANARY_4e1a/config.db";
    const fakeClass = { constructor: { name: `Error ${privatePath}` }, code: `SQLITE_BUSY ${privatePath}` };
    assert.equal(formatStartupCause(fakeClass), "error=unnamed; details=omitted");
    const throwing = new Proxy(
        {},
        {
            get() {
                throw new Error(privatePath);
            }
        }
    );
    assert.equal(formatStartupCause(throwing), "error=unnamed; details=omitted");
    assert.equal(formatStartupCause("SQLITE_BUSY"), "error=unnamed; details=omitted");
    assert.equal(formatStartupCause(undefined), "error=unnamed; details=omitted");
    const extended = Object.assign(new Error(privatePath), { code: "SQLITE_IOERR_SHORT_READ", errno: 522 });
    assert.equal(formatStartupCause(extended), "error=Error; sqlite=SQLITE_IOERR_SHORT_READ; errno=522");
});
