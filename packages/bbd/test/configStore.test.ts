import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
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
