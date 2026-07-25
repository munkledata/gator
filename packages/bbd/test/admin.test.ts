import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAdminOperations } from "../src/api/operations/adminOperations";
import { executeOperation } from "../src/api/execute";
import { ConfigService } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

function setup() {
    const store = new InMemoryConfigStore();
    const svc = new ConfigService(store, new EventBus(), silent);
    const ops = buildAdminOperations({ configService: svc, version: "2.0.0", startedAt: 0, now: () => 5000 });
    const byName = (n: string) => ops.find(o => o.name === n)!;
    return { svc, byName };
}

test("admin-update-config applies a patch and strips every credential, not just the password", async () => {
    const { svc, byName } = setup();
    const r = await executeOperation(
        byName("admin-update-config"),
        {
            input: {
                socketPort: 7777,
                password: "topsecret",
                cloudflareDdnsApiToken: "cf-token",
                messageBackupSmbPassword: "smb-pw",
                zrok_token: "zrok-secret",
                notifications: {
                    fcm: { serviceAccount: { private_key: "fcm-key" }, oauthClientSecret: "oauth-secret" },
                    webpush: { vapidPrivateKey: "vapid-secret" }
                }
            },
            credential: "pw"
        },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const data = r.data as Record<string, unknown>;
    assert.equal((data as { socketPort: number }).socketPort, 7777);
    // audit F9: the handler must sanitizeConfig, stripping ALL plaintext credentials — a
    // regression to the old `{ password, ...safe }` strip would leak every key below.
    assert.equal(data["password"], undefined);
    assert.equal(data["cloudflareDdnsApiToken"], undefined);
    assert.equal(data["messageBackupSmbPassword"], undefined);
    assert.equal(data["zrok_token"], undefined);
    const fcm = (data["notifications"] as { fcm?: Record<string, unknown> })?.fcm ?? {};
    const webpush = (data["notifications"] as { webpush?: Record<string, unknown> })?.webpush ?? {};
    assert.equal(fcm["serviceAccount"], undefined);
    assert.equal(fcm["oauthClientSecret"], undefined);
    assert.equal(webpush["vapidPrivateKey"], undefined);
    // the patch itself still applied, and the persisted secret is really there (proving the
    // strip happens on the response, not by dropping the write).
    assert.equal(svc.get().socketPort, 7777);
    assert.equal((svc.get() as unknown as Record<string, unknown>)["cloudflareDdnsApiToken"], "cf-token");
});

test("admin-server-status reports version and uptime", async () => {
    const { byName } = setup();
    const r = await executeOperation(byName("admin-server-status"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { version: "2.0.0", uptimeMs: 5000 });
});

test("admin operations require auth", async () => {
    const { byName } = setup();
    const r = await executeOperation(byName("admin-server-status"), { input: {} }, ctx, auth);
    assert.equal(r.status, 401);
});
