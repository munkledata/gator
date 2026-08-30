import { test } from "node:test";
import assert from "node:assert/strict";
import { readShellSettings } from "../src/host-platform/shellSettings";

const readUntypedShellSettings = (config: Record<string, unknown>) =>
    readShellSettings(config as Parameters<typeof readShellSettings>[0]);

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
    // Exercise the runtime boundary through an explicit untyped adapter: a stray "true" string
    // or 1 must NOT flip shell behavior on even if a caller bypasses the typed config store.
    const s = readUntypedShellSettings({ hideDockIcon: "true", startMinimized: 1, autoLockMac: {} });
    assert.equal(s.hideDockIcon, false);
    assert.equal(s.startMinimized, false);
    assert.equal(s.autoLockMac, false);
});

test("readShellSettings preserves canonical-only Hide Dock behavior for boot and live reads", () => {
    assert.equal(
        readUntypedShellSettings({ hide_dock_icon: true }).hideDockIcon,
        false,
        "an alias-only persisted value remains dashboard data, not a shell fallback"
    );
    assert.equal(
        readUntypedShellSettings({ hideDockIcon: true, hide_dock_icon: false }).hideDockIcon,
        true,
        "canonical true hides the Dock even when the dashboard projects the opposing alias"
    );
    assert.equal(
        readUntypedShellSettings({ hideDockIcon: false, hide_dock_icon: true }).hideDockIcon,
        false,
        "canonical false shows the Dock even when the dashboard projects the opposing alias"
    );
});

test("readShellSettings preserves the canonical-only start-minimized boot behavior", () => {
    assert.equal(
        readUntypedShellSettings({ start_minimized: true }).startMinimized,
        false,
        "a persisted legacy alias remains dashboard compatibility data, not a shell fallback"
    );
    assert.equal(
        readUntypedShellSettings({ startMinimized: true, start_minimized: false }).startMinimized,
        true,
        "the shell keeps reading canonical even when the dashboard projects an opposing alias"
    );
    assert.equal(
        readUntypedShellSettings({ startMinimized: false, start_minimized: true }).startMinimized,
        false,
        "the canonical false remains authoritative for the shell"
    );
});

test("readShellSettings preserves the canonical-only Auto Lock boot behavior", () => {
    assert.equal(
        readUntypedShellSettings({ auto_lock_mac: true }).autoLockMac,
        false,
        "a persisted legacy alias remains dashboard compatibility data, not a shell fallback"
    );
    assert.equal(
        readUntypedShellSettings({ autoLockMac: true, auto_lock_mac: false }).autoLockMac,
        true,
        "the shell keeps reading canonical even when the dashboard projects an opposing alias"
    );
    assert.equal(
        readUntypedShellSettings({ autoLockMac: false, auto_lock_mac: true }).autoLockMac,
        false,
        "the canonical false remains authoritative for the shell"
    );
});

test("readShellSettings ignores unrelated config keys", () => {
    const s = readUntypedShellSettings({ password: "secret", socketPort: 1234, hideDockIcon: true });
    assert.deepEqual(s, { hideDockIcon: true, startMinimized: false, autoLockMac: false });
});
