import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { composeApplicationConfig } from "../src/config/composeApplicationConfig";
import { createConsoleLogger } from "../src/core/logger";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";

const silent = createConsoleLogger("credentials-startup-test", { level: "fatal" });

const KEYCHAIN_LOCKED_HEALTH = {
    ok: false,
    detail:
        "saved credentials are locked because the macOS login Keychain was unavailable when Gator started; " +
        "unlock it, then quit and reopen Gator",
    classification: { state: "degraded", requirement: "required" }
} as const;

/** Short root under /tmp, like TestBackendHost, so helper socket paths stay under the macOS limit. */
function makeRoot(): string {
    return fs.mkdtempSync(path.join("/tmp", "bbd-cs-"));
}

function removeRoot(root: string): void {
    fs.rmSync(root, { recursive: true, force: true });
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
