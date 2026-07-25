import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBackupOperations } from "../src/api/operations/backupOperations";
import { InMemoryBackupStore } from "../src/backups/Backup";
import { executeOperation } from "../src/api/execute";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

function setup() {
    const store = new InMemoryBackupStore();
    const events: Array<{ event: string; data: unknown }> = [];
    const ops = buildBackupOperations({ store, emit: (event, data) => events.push({ event, data }) });
    return { store, events, by: (n: string) => ops.find(o => o.name === n)! };
}

test("saving a theme backup emits created, re-saving emits updated, and stores opaque JSON", async () => {
    const { events, by } = setup();

    const created = await executeOperation(
        by("create-theme-backup"),
        { input: { name: "Dark", data: { bg: "#000" } }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(created.status, 200);
    assert.equal((created.data as { name: string }).name, "Dark");
    assert.deepEqual((created.data as { data: unknown }).data, { bg: "#000" }, "JSON data round-trips as an object");
    assert.deepEqual(events.at(-1), { event: "theme-backup-created", data: { name: "Dark" } });

    // Same name again → updated event, not created.
    await executeOperation(by("create-theme-backup"), { input: { name: "Dark", data: { bg: "#111" } }, credential: "pw" }, ctx, auth);
    assert.deepEqual(events.at(-1), { event: "theme-backup-updated", data: { name: "Dark" } });
});

test("listing returns saved backups; deleting emits deleted (and is scoped by kind)", async () => {
    const { events, by } = setup();
    await executeOperation(by("create-theme-backup"), { input: { name: "A", data: "x" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("create-settings-backup"), { input: { name: "A", data: "y" }, credential: "pw" }, ctx, auth);

    const themeList = await executeOperation(by("get-theme-backups"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((themeList.data as { backups: unknown[] }).backups.length, 1, "theme list is scoped to theme");

    const del = await executeOperation(by("delete-theme-backup"), { input: { name: "A" }, credential: "pw" }, ctx, auth);
    assert.equal((del.data as { removed: boolean }).removed, true);
    assert.deepEqual(events.at(-1), { event: "theme-backup-deleted", data: { name: "A" } });

    // The settings backup with the same name is untouched.
    const settingsList = await executeOperation(by("get-settings-backups"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((settingsList.data as { backups: unknown[] }).backups.length, 1);
});

test("deleting an unknown backup returns removed:false and emits NOTHING", async () => {
    const { events, by } = setup();
    const del = await executeOperation(by("delete-settings-backup"), { input: { name: "ghost" }, credential: "pw" }, ctx, auth);
    assert.equal((del.data as { removed: boolean }).removed, false);
    assert.equal(events.length, 0, "no deleted event for a no-op delete");
});

test("backup operations require auth and a non-empty name", async () => {
    const { by } = setup();
    assert.equal((await executeOperation(by("get-theme-backups"), { input: {} }, ctx, auth)).status, 401);
    assert.equal(
        (await executeOperation(by("create-theme-backup"), { input: { data: "x" }, credential: "pw" }, ctx, auth)).status,
        400
    );
    // Empty-string name is the specific boundary z.string().min(1) rejects — distinct from an omitted key.
    assert.equal(
        (await executeOperation(by("create-theme-backup"), { input: { name: "", data: "x" }, credential: "pw" }, ctx, auth)).status,
        400,
        "empty name is rejected on create (min(1))"
    );
    assert.equal(
        (await executeOperation(by("delete-theme-backup"), { input: { name: "" }, credential: "pw" }, ctx, auth)).status,
        400,
        "empty name is rejected on delete (min(1))"
    );
});
