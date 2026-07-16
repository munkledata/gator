import { test } from "node:test";
import assert from "node:assert/strict";
import { readShellSettings } from "../src/host-platform/shellSettings";

test("readShellSettings reads the three shell flags, defaulting each to false", () => {
    assert.deepEqual(readShellSettings({}), {
        hideDockIcon: false,
        startMinimized: false,
        autoLockMac: false
    });
    assert.deepEqual(
        readShellSettings({ hideDockIcon: true, startMinimized: true, autoLockMac: true }),
        { hideDockIcon: true, startMinimized: true, autoLockMac: true }
    );
});

test("readShellSettings only treats a strict boolean true as on (not truthy junk)", () => {
    // The config store is passthrough, so these keys arrive as unknown — a stray "true"
    // string or 1 must NOT flip a shell behavior on.
    const s = readShellSettings({ hideDockIcon: "true", startMinimized: 1, autoLockMac: {} });
    assert.equal(s.hideDockIcon, false);
    assert.equal(s.startMinimized, false);
    assert.equal(s.autoLockMac, false);
});

test("readShellSettings ignores unrelated config keys", () => {
    const s = readShellSettings({ password: "secret", socketPort: 1234, hideDockIcon: true });
    assert.deepEqual(s, { hideDockIcon: true, startMinimized: false, autoLockMac: false });
});
