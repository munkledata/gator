import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import type { Config } from "../src/config/configSchema";
import type { FcmDevice, WebPushDevice } from "../src/notifications/types";

test("getConfig returns defaults; setConfig merges + persists + re-validates", async () => {
    const store = new InMemoryConfigStore();
    assert.equal(store.getConfig().socketPort, 1234);
    const updated = await store.setConfig({ socketPort: 9000 });
    assert.equal(updated.socketPort, 9000);
    assert.equal(store.getConfig().socketPort, 9000);

    // Re-validation must reject an out-of-range patch (socketPort has min(1).max(65535))
    // and, having thrown, must NOT persist the bad value.
    await assert.rejects(() => store.setConfig({ socketPort: 99999 }));
    await assert.rejects(() => store.setConfig({ socketPort: 0 }));
    assert.equal(store.getConfig().socketPort, 9000);
});

test("direct config-store writes validate both proxy values and retire healthy canonical collisions", async () => {
    assert.throws(
        () => new InMemoryConfigStore({ proxyService: ["lan-url"] }),
        "the in-memory constructor is a strict caller, not a persisted-row recovery seam"
    );
    const store = new InMemoryConfigStore({ proxyService: "Dynamic DNS", proxy_service: "legacy-label" });
    assert.equal(store.getConfig().proxyService, "Dynamic DNS");
    assert.equal(Object.hasOwn(store.getConfig(), "proxy_service"), false, "canonical wins at construction");

    const accepted = await store.setConfig({ proxyService: null, proxy_service: "lan-url" });
    assert.equal(accepted.proxyService, null);
    assert.equal(Object.hasOwn(accepted, "proxy_service"), false, "canonical null retires the LAN alias");

    const legacyOnly = new InMemoryConfigStore({ proxy_service: "Dynamic DNS" });
    assert.equal(legacyOnly.getConfig().proxy_service, "Dynamic DNS", "alias-only fallback remains supported");
    assert.equal(Object.hasOwn(legacyOnly.getConfig(), "proxyService"), false);

    for (const key of ["proxyService", "proxy_service"] as const) {
        for (const value of [42, true, ["lan-url"], { provider: "lan-url" }] as const) {
            const before = structuredClone(store.getConfig());
            await assert.rejects(() => store.setConfig({ [key]: value } as unknown as Partial<Config>));
            assert.deepEqual(store.getConfig(), before, `${key}:${JSON.stringify(value)} leaves state unchanged`);
        }
    }

    const retired = await store.setConfig({ proxy_service: undefined });
    assert.equal(Object.hasOwn(retired, "proxy_service"), false, "the legacy alias tombstone still deletes the key");
});

test("device CRUD with the provider discriminator", async () => {
    const store = new InMemoryConfigStore();
    const fcm: FcmDevice = {
        id: "d1",
        name: "Phone",
        provider: "fcm",
        token: "fcm-token-abc",
        createdAt: 1
    };
    const webpush: WebPushDevice = {
        id: "d2",
        name: "Browser",
        provider: "webpush",
        subscription: {
            endpoint: "https://push.example/xyz",
            keys: { p256dh: "p256dh-key", auth: "auth-key" }
        },
        createdAt: 2
    };

    // Both discriminator arms round-trip through upsert/list.
    await store.upsertDevice(fcm);
    await store.upsertDevice(webpush);
    const both = await store.listDevices();
    assert.equal(both.length, 2);
    assert.deepEqual(
        both.find(d => d.id === "d1"),
        fcm
    );
    assert.deepEqual(
        both.find(d => d.id === "d2"),
        webpush
    );

    await store.upsertDevice({ ...fcm, name: "Renamed" });
    const afterRename = await store.listDevices();
    assert.equal(afterRename.length, 2);
    assert.equal(afterRename.find(d => d.id === "d1")!.name, "Renamed");

    // Removing one arm leaves the other untouched.
    await store.removeDevice("d1");
    assert.deepEqual(await store.listDevices(), [webpush]);

    await store.removeDevice("d2");
    assert.deepEqual(await store.listDevices(), []);
});
