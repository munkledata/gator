import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { startBbdBackend, type BackendOptions } from "../src/backend";
import { composeApplicationConfig } from "../src/config/composeApplicationConfig";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { LogBuffer } from "../src/core/logBuffer";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { DrizzleWebhookStore } from "../src/webhooks/DrizzleWebhookStore";
import { TestContactsSource, TestPermissions } from "./support/TestBackendHost";

const silent = createConsoleLogger("credentials-startup-test", { level: "fatal" });

const KEYCHAIN_LOCKED_HEALTH = {
    ok: false,
    detail:
        "saved credentials are locked because the macOS login Keychain was unavailable when Gator started; " +
        "unlock it, then quit and reopen Gator",
    classification: { state: "degraded", requirement: "required" }
} as const;

function refuse(feature: string): never {
    throw new Error(`credentials startup test: ${feature} is disabled`);
}

/** Short root under /tmp, like TestBackendHost, so helper socket paths stay under the macOS limit. */
function makeRoot(): string {
    return fs.mkdtempSync(path.join("/tmp", "bbd-cs-"));
}

function removeRoot(root: string): void {
    fs.rmSync(root, { recursive: true, force: true });
}

/**
 * The same isolated seams TestBackendHost passes, so nothing touches the real Keychain, Messages
 * or network. Unlike TestBackendHost, the caller owns the folder and the Keychain double, so two
 * boots can share them.
 */
function isolatedBackendOptions(root: string, secretStore: InMemorySecretStore, logger: Logger = silent): BackendOptions {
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
        password: "startup-test-pass",
        localAuthToken: "startup-local-token",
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
        secretStore,
        autoStartReconciler: {
            apply: async () => undefined,
            status: () => ({ configuredMethod: "unset", state: "disabled_next_login" })
        },
        logger
    };
}

/** Start once and stop again, so the data folder holds a real config.db and Keychain data key. */
async function bootOnce(root: string, secretStore: InMemorySecretStore): Promise<void> {
    const running = await startBbdBackend(isolatedBackendOptions(root, secretStore));
    await running.stop();
}

function recordingLogger(): { logger: Logger; warnings: string[] } {
    const warnings: string[] = [];
    const ignore = (): void => undefined;
    const logger: Logger = {
        trace: ignore,
        debug: ignore,
        info: ignore,
        warn: (message: string) => {
            warnings.push(message);
        },
        error: ignore,
        fatal: ignore,
        child: () => logger
    };
    return { logger, warnings };
}

test("a locked Keychain at startup marks the application database Degraded", async () => {
    const root = makeRoot();
    try {
        const locked = await composeApplicationConfig({
            directory: root,
            secretStore: new InMemorySecretStore(false),
            logger: silent
        });
        try {
            assert.deepEqual(await locked.databaseService.health!(), KEYCHAIN_LOCKED_HEALTH);
        } finally {
            locked.close();
        }

        const unlocked = await composeApplicationConfig({
            directory: root,
            secretStore: new InMemorySecretStore(),
            logger: silent
        });
        try {
            assert.deepEqual(await unlocked.databaseService.health!(), {
                ok: true,
                detail: "application database is open",
                classification: { state: "healthy", requirement: "required" }
            });
        } finally {
            unlocked.close();
        }
    } finally {
        removeRoot(root);
    }
});

test("a locked Keychain with a saved webhook signing secret no longer stops Gator from starting", async () => {
    const root = makeRoot();
    const secrets = new InMemorySecretStore();
    try {
        await bootOnce(root, secrets);

        // Save a webhook with a signing secret while Gator is not running.
        const config = await composeApplicationConfig({ directory: root, secretStore: secrets, logger: silent });
        try {
            await new DrizzleWebhookStore(config.connection, config.configStore.secretEnvelopeVault).create({
                url: "https://hooks.example.com/startup",
                events: ["*"],
                secret: "PRIVATE_STARTUP_WEBHOOK_SECRET"
            });
        } finally {
            config.close();
        }

        // The next start finds the login Keychain locked.
        secrets.setAvailable(false);
        const { logger, warnings } = recordingLogger();
        const running = await startBbdBackend(isolatedBackendOptions(root, secrets, logger));
        try {
            const health = await running.daemon.health();
            assert.deepEqual(health["webhook-dispatcher"], {
                ok: false,
                detail: "webhook startup checks did not finish; webhooks may not send until Gator restarts",
                classification: { state: "degraded", requirement: "optional" }
            });
            assert.deepEqual(health["application-database"], KEYCHAIN_LOCKED_HEALTH);
            assert.equal(
                warnings.filter(warning => warning.startsWith("webhooks: startup checks did not finish")).length,
                1,
                "bbd.log gets one fixed line that says why webhooks are off"
            );
        } finally {
            await running.stop();
        }
    } finally {
        removeRoot(root);
    }
});

test("a damaged server installation id no longer stops Gator from starting", async () => {
    const root = makeRoot();
    const secrets = new InMemorySecretStore();
    try {
        await bootOnce(root, secrets);

        const config = await composeApplicationConfig({ directory: root, secretStore: secrets, logger: silent });
        try {
            config.connection.sqlite
                .prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)")
                .run("server-installation-id-v1", "not-a-uuid");
        } finally {
            config.close();
        }

        // The id is used only to encrypt V3 pushes, so a damaged row must not block startup.
        await bootOnce(root, secrets);
    } finally {
        removeRoot(root);
    }
});

test("the saved persistLogs setting decides whether bbd.log keeps info lines", async () => {
    for (const persistLogs of [false, true]) {
        const root = makeRoot();
        const secrets = new InMemorySecretStore();
        try {
            // Save the setting before Gator starts: the bbd.log level filter is chosen once, at startup.
            const config = await composeApplicationConfig({ directory: root, secretStore: secrets, logger: silent });
            try {
                await config.configStore.setConfig({ persistLogs });
            } finally {
                config.close();
            }

            const logBuffer = new LogBuffer(10);
            const running = await startBbdBackend({ ...isolatedBackendOptions(root, secrets), logBuffer });
            try {
                logBuffer.push("warn", "persist-logs-warn-canary");
                logBuffer.push("info", "persist-logs-info-canary");
                const written = fs.readFileSync(path.join(root, "logs", "bbd.log"), "utf8");
                assert.match(written, /persist-logs-warn-canary/, "warnings always reach bbd.log");
                assert.equal(
                    written.includes("persist-logs-info-canary"),
                    persistLogs,
                    `with persistLogs=${persistLogs}, info lines reach bbd.log only when the setting is on`
                );
            } finally {
                await running.stop();
            }
        } finally {
            removeRoot(root);
        }
    }
});
