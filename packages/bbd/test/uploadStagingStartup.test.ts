import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { startBbdBackend, type BackendOptions, type RunningBackend } from "../src/backend";
import { createConsoleLogger } from "../src/core/logger";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { TestContactsSource, TestPermissions } from "./support/TestBackendHost";

// The same isolated, fail-closed seams TestBackendHost passes. TestBackendHost boots at once, so it
// cannot plant the bad staging path first; this test does that itself.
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
    },
    logger: createConsoleLogger("upload-staging-startup", { level: "fatal" })
};

test("a staging path that is a regular file no longer stops Gator from starting", async () => {
    // A short /tmp root keeps the helper socket path under the macOS 104-byte limit.
    const root = fs.mkdtempSync(path.join("/tmp", "bbd-us-"));
    const privateApiHomeDir = path.join(root, "private-api-home");
    const messagesContainer = path.join(privateApiHomeDir, "Library", "Containers", "com.apple.MobileSMS", "Data");
    const stagingPath = path.join(
        messagesContainer,
        "Library",
        "Application Support",
        "bluebubbles-helper",
        "uploads",
        "gator-server"
    );
    fs.mkdirSync(path.dirname(stagingPath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(privateApiHomeDir, "Library", "Containers", "com.apple.FaceTime", "Data"), {
        recursive: true,
        mode: 0o700
    });
    fs.writeFileSync(stagingPath, "a file where the upload staging folder belongs");
    fs.mkdirSync(path.join(root, "messages"), { mode: 0o700 });

    let running: RunningBackend | undefined;
    try {
        running = await startBbdBackend({
            ...ISOLATED_SEAMS,
            userDataPath: root,
            messagesDir: path.join(root, "messages"),
            privateApiHomeDir,
            logsDir: path.join(root, "logs"),
            port: 0,
            password: `test-password-${randomUUID()}`,
            localAuthToken: `test-local-admin-${randomUUID()}`,
            schedulerIntervalMs: 60_000,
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

        const health = await running.daemon.health();
        assert.deepEqual(health["upload-staging-sweeper"], {
            ok: false,
            detail: "upload staging check failed; attachment sends may be refused until the staging folder is fixed",
            classification: { state: "degraded", requirement: "required" }
        });
        assert.equal(fs.statSync(stagingPath).isFile(), true, "Gator never replaces or deletes the file");
    } finally {
        await running?.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
