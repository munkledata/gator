import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FaceTimeService } from "../src/facetime/FaceTimeService";
import { FindMyService } from "../src/findmy/FindMyService";
import { FindMyDevicesReader } from "../src/findmy/FindMyDevicesReader";
import { FindMyItemsReader } from "../src/findmy/FindMyItemsReader";
import { FindMyItemGroupsReader } from "../src/findmy/FindMyItemGroupsReader";
import { FindMyLauncher } from "../src/findmy/FindMyLauncher";
import { buildFaceTimeOperations } from "../src/api/operations/facetimeOperations";
import { buildFindMyOperations } from "../src/api/operations/findmyOperations";
import { executeOperation } from "../src/api/execute";
import type { PrivateApiTransport, TransportRequest, TransportResponse } from "../src/private-api/PrivateApiTransport";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

class FakeTransport implements PrivateApiTransport {
    connected = true;
    requests: TransportRequest[] = [];
    response: TransportResponse = {};
    async send(req: TransportRequest): Promise<TransportResponse> {
        this.requests.push(req);
        return this.response;
    }
    isConnected(): boolean {
        return this.connected;
    }
    onEvent(): void {}
    async stop(): Promise<void> {}
}

test("FaceTime answer/leave/createLink route to the right actions", async () => {
    const t = new FakeTransport();
    t.response = { data: { link: "https://facetime.apple.com/abc" } };
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const by = (n: string) => ft.find(o => o.name === n)!;

    await executeOperation(by("answer-facetime"), { input: { uuid: "u1" }, credential: "pw" }, ctx, auth);
    await executeOperation(by("leave-facetime"), { input: { uuid: "u1" }, credential: "pw" }, ctx, auth);
    const link = await executeOperation(by("create-facetime-link"), { input: {}, credential: "pw" }, ctx, auth);

    assert.deepEqual(t.requests.map(r => r.action), ["answer-facetime", "leave-facetime", "create-facetime-link"]);
    assert.equal((link.data as { link: string }).link, "https://facetime.apple.com/abc");
});

test("start-facetime passes call_uuid/link through and keeps snake_case wire keys", async () => {
    const t = new FakeTransport();
    t.response = { data: { call_uuid: "call-123", link: "https://facetime.apple.com/xyz" } };
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(
        ft.find(o => o.name === "start-facetime")!,
        { input: { addresses: ["+15551234567"], video: true }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(t.requests[0]!.action, "start-facetime");
    assert.deepEqual(r.data, { call_uuid: "call-123", link: "https://facetime.apple.com/xyz" });
});

test("start-facetime coerces a helper response that omits call_uuid/link to nulls (snake_case)", async () => {
    const t = new FakeTransport();
    t.response = { data: {} }; // dial succeeded but the helper minted neither field
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(
        ft.find(o => o.name === "start-facetime")!,
        { input: { addresses: ["+15551234567"], video: false }, credential: "pw" },
        ctx,
        auth
    );
    // Both fields present on the wire as explicit nulls (never dropped, never undefined).
    assert.deepEqual(r.data, { call_uuid: null, link: null });
    assert.ok(r.data && "call_uuid" in (r.data as object) && "link" in (r.data as object));
});

test("create-facetime-link returns { link: null } when the helper omits a link", async () => {
    const t = new FakeTransport();
    t.response = { data: {} }; // no `link` field in the helper response
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(
        ft.find(o => o.name === "create-facetime-link")!,
        { input: {}, credential: "pw" },
        ctx,
        auth
    );
    assert.deepEqual(r.data, { link: null });
});

test("FaceTime errors cleanly when the helper isn't connected", async () => {
    const t = new FakeTransport();
    t.connected = false;
    const ft = buildFaceTimeOperations({ facetime: new FaceTimeService(t, silent) });
    const r = await executeOperation(ft.find(o => o.name === "answer-facetime")!, { input: { uuid: "u" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 500);
    assert.match(r.error?.message ?? "", /requires the Private API/);
});

test("FindMy refresh caches friends; get returns the cache", async () => {
    const t = new FakeTransport();
    t.response = { data: { locations: [{ handle: "alice", coordinates: [1, 2] }] } };
    // `false` = Private API path (the host may be macOS 14.4+, where the default gate decrypts).
    const svc = new FindMyService(t, silent, false);
    const devices = new FindMyDevicesReader("/nonexistent/Devices.data", false);
    const items = new FindMyItemsReader("/nonexistent/Items.data", false);
    const itemGroups = new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false);
    const fm = buildFindMyOperations({ findmy: svc, devices, items, itemGroups });
    const by = (n: string) => fm.find(o => o.name === n)!;

    assert.deepEqual((await executeOperation(by("get-findmy-friends"), { input: {}, credential: "pw" }, ctx, auth)).data, {
        friends: []
    });
    const refreshed = await executeOperation(by("refresh-findmy-friends"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((refreshed.data as { friends: unknown[] }).friends.length, 1);
    const cached = await executeOperation(by("get-findmy-friends"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal((cached.data as { friends: unknown[] }).friends.length, 1);
});

test("FindMy refresh degrades to [] when the helper response has no locations array", async () => {
    const t = new FakeTransport();
    t.response = { data: {} }; // helper connected but returned no `locations`
    const svc = new FindMyService(t, silent, false);
    const fm = buildFindMyOperations({
        findmy: svc,
        devices: new FindMyDevicesReader("/nonexistent/Devices.data", false),
        items: new FindMyItemsReader("/nonexistent/Items.data", false),
        itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false)
    });
    const refreshed = await executeOperation(
        fm.find(o => o.name === "refresh-findmy-friends")!,
        { input: {}, credential: "pw" },
        ctx,
        auth
    );
    assert.deepEqual(refreshed.data, { friends: [] });
    assert.deepEqual(svc.getFriends(), []);
});

test("FindMy devices reader degrades to [] on a corrupt (non-JSON) cache file", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-corrupt-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, "this is not json {{{");
    try {
        assert.deepEqual(await new FindMyDevicesReader(file, false).read(), []);
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FindMy start() warms the cache before any GET, then stop() halts refreshes", async () => {
    const t = new FakeTransport();
    t.response = { data: { locations: [{ handle: "bob", coordinates: [5, 6] }] } };
    // `false` = Private API path; tiny interval so the re-arm is observable.
    const svc = new FindMyService(t, silent, false, 10_000);
    assert.deepEqual(svc.getFriends(), []); // cold — nothing fetched yet

    svc.start();
    // start() kicks an immediate refresh (a microtask); let it settle.
    await new Promise(r => setTimeout(r, 0));
    assert.equal(svc.getFriends().length, 1); // warmed WITHOUT any client POST
    const afterWarm = t.requests.length;

    svc.stop();
    // A refresh after stop() must be ignored (no further private-api calls queued).
    await new Promise(r => setTimeout(r, 0));
    assert.equal(t.requests.length, afterWarm);

    svc.start(); // idempotent-ish: restart works
    svc.stop();
});

test("FindMy devices reader parses the plaintext cache file and degrades to [] on absence", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(
        file,
        JSON.stringify([{ name: "iPhone", deviceModel: "iPhone15,2", batteryLevel: 0.8, location: { latitude: 1, longitude: 2 } }])
    );
    try {
        // `false` = plaintext path (the host may be macOS 14.4+, where the default gate would decrypt).
        const devices = await new FindMyDevicesReader(file, false).read();
        assert.equal(devices.length, 1);
        assert.equal(devices[0]!.name, "iPhone");
        assert.deepEqual(devices[0]!.coordinates, [1, 2]);
    } finally {
        fs.rmSync(file, { force: true });
    }
    assert.deepEqual(await new FindMyDevicesReader("/definitely/missing.json", false).read(), []);
});

test("FindMy items reader parses Items.data (AirTags) incl. address passthrough", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-items-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify([{ name: "Keys", location: { latitude: 3, longitude: 4 }, address: { label: "Home" } }]));
    try {
        const items = await new FindMyItemsReader(file, false).read();
        assert.equal(items.length, 1);
        assert.equal(items[0]!.name, "Keys");
        assert.deepEqual(items[0]!.coordinates, [3, 4]);
        assert.deepEqual(items[0]!.address, { label: "Home" });
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FindMy reader surfaces richer fields (battery status, fix timestamp/accuracy, staleness)", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-rich-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(
        file,
        JSON.stringify([
            {
                name: "iPhone", deviceModel: "iPhone15,2", batteryLevel: 0.8, batteryStatus: "high", id: "abc-123",
                location: { latitude: 1, longitude: 2, timeStamp: 1_700_000_000_000, horizontalAccuracy: 12, isInaccurate: false, isOld: true }
            }
        ])
    );
    try {
        const [d] = await new FindMyDevicesReader(file, false).read();
        assert.equal(d!.batteryStatus, "high");
        assert.equal(d!.id, "abc-123");
        assert.equal(d!.locationTimestamp, 1_700_000_000_000);
        assert.equal(d!.horizontalAccuracy, 12);
        assert.equal(d!.isInaccurate, false);
        assert.equal(d!.isOld, true);
        // Older caches lacking these fields → nulls, never undefined (additive wire shape).
        const bare = path.join(os.tmpdir(), `bbd-findmy-bare-${process.pid}-${Date.now()}.json`);
        fs.writeFileSync(bare, JSON.stringify([{ name: "iPad", location: { latitude: 1, longitude: 2 } }]));
        const [b] = await new FindMyDevicesReader(bare, false).read();
        assert.equal(b!.batteryStatus, null);
        assert.equal(b!.locationTimestamp, null);
        assert.equal(b!.isOld, null);
        fs.rmSync(bare, { force: true });
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FindMy item-groups reader returns raw group objects (name/role/emoji), degrades to []", async () => {
    const file = path.join(os.tmpdir(), `bbd-findmy-groups-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify([{ name: "Keys", role: { emoji: "🔑", name: "Keys" }, items: ["airtag-1"] }]));
    try {
        const groups = await new FindMyItemGroupsReader(file, false).read();
        assert.equal(groups.length, 1);
        assert.equal(groups[0]!.name, "Keys");
        assert.deepEqual(groups[0]!.role, { emoji: "🔑", name: "Keys" });
    } finally {
        fs.rmSync(file, { force: true });
    }
    assert.deepEqual(await new FindMyItemGroupsReader("/definitely/missing.data", false).read(), []);
});

test("refresh-findmy-devices launches Find My (via the injected runner) then re-reads", async () => {
    const t = new FakeTransport();
    const svc = new FindMyService(t, silent, false);
    const file = path.join(os.tmpdir(), `bbd-findmy-refresh-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify([{ name: "iPhone", location: { latitude: 9, longitude: 9 } }]));
    const calls: string[] = [];
    // Fake runner records the shell commands; settleMs:0 so the test doesn't wait.
    const launcher = new FindMyLauncher(silent, { run: async cmd => void calls.push(cmd), settleMs: 0 });
    try {
        const fm = buildFindMyOperations({
            findmy: svc,
            devices: new FindMyDevicesReader(file, false),
            items: new FindMyItemsReader("/nonexistent/Items.data", false),
            itemGroups: new FindMyItemGroupsReader("/nonexistent/ItemGroups.data", false),
            launcher
        });
        const r = await executeOperation(fm.find(o => o.name === "refresh-findmy-devices")!, { input: {}, credential: "pw" }, ctx, auth);
        assert.equal(r.status, 200);
        assert.equal((r.data as { devices: unknown[] }).devices.length, 1, "re-read after refresh");
        assert.ok(calls.includes("/usr/bin/open"), "the launcher ran `open` to activate Find My");
    } finally {
        fs.rmSync(file, { force: true });
    }
});

test("FindMyLauncher.launchAndHide swallows a launch failure (never throws)", async () => {
    const launcher = new FindMyLauncher(silent, {
        run: async cmd => {
            if (cmd === "/usr/bin/open") throw new Error("open failed");
        },
        settleMs: 0
    });
    await launcher.launchAndHide(); // must resolve, not reject
});
