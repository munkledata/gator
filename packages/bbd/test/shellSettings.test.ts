import { test } from "node:test";
import assert from "node:assert/strict";
import { readShellSettings } from "../src/host-platform/shellSettings";

const readUntypedShellSettings = (config: Record<string, unknown>) =>
    readShellSettings(config as Parameters<typeof readShellSettings>[0]);

test("readShellSettings reads the two shell flags, defaulting each to false", () => {
    assert.deepEqual(readShellSettings({}), {
        hideDockIcon: false,
        startMinimized: false
    });
    assert.deepEqual(
        readShellSettings({ hideDockIcon: true, startMinimized: true }),
        { hideDockIcon: true, startMinimized: true }
    );
});

test("readShellSettings only treats a strict boolean true as on (not truthy junk)", () => {
    // Exercise the runtime boundary through an explicit untyped adapter: a stray "true" string
    // or 1 must NOT flip shell behavior on even if a caller bypasses the typed config store.
    const s = readUntypedShellSettings({ hideDockIcon: "true", startMinimized: 1 });
    assert.equal(s.hideDockIcon, false);
    assert.equal(s.startMinimized, false);
});

test("readShellSettings no longer reports the removed Auto Lock setting", () => {
    // The shell ignores Auto Lock (macOS no longer ships the lock tool it used), so the daemon
    // stops sending it, whichever spelling an old config still holds.
    const s = readUntypedShellSettings({ autoLockMac: true, auto_lock_mac: true });
    assert.equal(Object.hasOwn(s, "autoLockMac"), false);
    assert.deepEqual(s, { hideDockIcon: false, startMinimized: false });
});

test("readShellSettings ignores unrelated config keys", () => {
    const s = readUntypedShellSettings({ password: "secret", socketPort: 1234, hideDockIcon: true });
    assert.deepEqual(s, { hideDockIcon: true, startMinimized: false });
});
