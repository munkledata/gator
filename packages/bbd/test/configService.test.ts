import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("test", { level: "fatal" });

test("update broadcasts the changed keys on the bus", async () => {
    const bus = new EventBus<ConfigEvents>();
    const seen: string[][] = [];
    bus.on("config-changed", changes => seen.push(changes.map(c => c.key)));

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    await svc.update({ socketPort: 5555 });
    assert.deepEqual(seen, [["socketPort"]]);
});

test("a no-op update emits nothing", async () => {
    const bus = new EventBus<ConfigEvents>();
    let emitted = 0;
    bus.on("config-changed", () => emitted++);

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    await svc.update({ socketPort: 1234 }); // already the default
    assert.equal(emitted, 0);
});

test("changing a nested notifications field is detected", async () => {
    const bus = new EventBus<ConfigEvents>();
    const seen: string[][] = [];
    bus.on("config-changed", changes => seen.push(changes.map(c => c.key)));

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    const current = svc.get();
    await svc.update({ notifications: { ...current.notifications, defaultProvider: "webpush" } });
    assert.deepEqual(seen, [["notifications"]]);
});

test("config-changed never carries a secret value in the payload (audit F18 review)", async () => {
    const bus = new EventBus<ConfigEvents>();
    let payload: { key: string; previous: unknown; next: unknown }[] = [];
    bus.on("config-changed", changes => (payload = changes));

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    // Set a top-level secret AND a nested notification secret.
    const current = svc.get();
    await svc.update({
        cloudflareDdnsApiToken: "SECRET-CF-TOKEN",
        notifications: { ...current.notifications, fcm: { ...current.notifications.fcm, oauthClientSecret: "SECRET-OAUTH" } }
    });

    const blob = JSON.stringify(payload);
    assert.ok(!blob.includes("SECRET-CF-TOKEN"), "top-level secret value not broadcast");
    assert.ok(!blob.includes("SECRET-OAUTH"), "nested secret value not broadcast");
    // The key names are still reported so subscribers know what changed.
    assert.deepEqual(payload.map(c => c.key).sort(), ["cloudflareDdnsApiToken", "notifications"]);
    for (const c of payload) assert.equal(c.next, "[redacted]");
});

test("config-changed redacts the PREVIOUS secret when overwriting an existing one", async () => {
    const bus = new EventBus<ConfigEvents>();
    let payload: { key: string; previous: unknown; next: unknown }[] = [];
    bus.on("config-changed", changes => (payload = changes));

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    // Seed a non-empty secret first, then overwrite it so payload.previous is the OLD secret.
    await svc.update({ cloudflareDdnsApiToken: "OLD-SECRET" });
    await svc.update({ cloudflareDdnsApiToken: "NEW-SECRET" });

    const blob = JSON.stringify(payload);
    assert.ok(!blob.includes("OLD-SECRET"), "old secret value not broadcast");
    assert.ok(!blob.includes("NEW-SECRET"), "new secret value not broadcast");
    const change = payload.find(c => c.key === "cloudflareDdnsApiToken");
    assert.ok(change, "the secret key change is reported");
    assert.equal(change.previous, "[redacted]");
    assert.equal(change.next, "[redacted]");
});

test("update rejects an invalid patch and emits nothing", async () => {
    const bus = new EventBus<ConfigEvents>();
    let emitted = 0;
    bus.on("config-changed", () => emitted++);

    const svc = new ConfigService(new InMemoryConfigStore(), bus, silent);
    // socketPort is .int().min(1).max(65535); an out-of-range value must fail schema parsing.
    await assert.rejects(() => svc.update({ socketPort: 999999 }));
    assert.equal(emitted, 0, "no config-changed event on a rejected update");
});
