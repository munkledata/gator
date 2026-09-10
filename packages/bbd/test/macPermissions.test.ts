import { test } from "node:test";
import assert from "node:assert/strict";
import { createConsoleLogger } from "../src/core/logger";
import { MacPermissions } from "../src/host-platform/MacPermissions";

test("native addon load failures are reported as unavailable instead of permission denial", () => {
    const lines: string[] = [];
    const permissions = new MacPermissions({
        logger: createConsoleLogger("test", {
            level: "trace",
            sink: (_level, line) => lines.push(line)
        }),
        load: () => {
            throw new Error(
                "dlopen(/Users/private-user/Gator.app/permissions.node): missing LC_UUID load command PRIVATE_CANARY"
            );
        }
    });

    assert.throws(() => permissions.list(), /macOS permission status is unavailable/);
    assert.throws(() => permissions.contactStatus(), /macOS permission status is unavailable/);
    assert.equal(lines.length, 1, "the cached load failure should be logged once");
    assert.match(lines[0]!, /reason=missing_lc_uuid/);
    assert.doesNotMatch(lines[0]!, /private-user|PRIVATE_CANARY|missing LC_UUID load command/);
});

test("loaded native permission statuses remain available to callers", async () => {
    const permissions = new MacPermissions({
        load: () => ({
            getAuthStatus: type => (type === "contacts" ? "denied" : "authorized"),
            askForContactsAccess: async () => "authorized"
        })
    });

    assert.deepEqual(permissions.list(), [
        { name: "Full Disk Access", pass: true },
        { name: "Accessibility", pass: true },
        { name: "Contacts", pass: false }
    ]);
    assert.equal(await permissions.requestContacts(), "authorized");
});
