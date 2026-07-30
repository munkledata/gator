import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAdminOperations } from "../src/api/operations/adminOperations";
import { executeOperation } from "../src/api/execute";
import { ConfigService } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";
import { ADMIN_PATH_PREFIX } from "../src/api/socketAdapter";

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
            credential: "pw",
            // admin-update-config is adminOnly, so the shared password alone is now rejected;
            // the local dashboard channel (per-boot token) is what `trusted` represents.
            trusted: true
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

// audit 2026-07-30 #2. The edge proxy 404s `/api/v1/admin/*`, but Socket.IO re-exposed every
// operation as an event under `/socket.io/*` — which the same proxy forwards — so a remote
// client holding only the shared password could rewrite the entire config: set `password` to
// lock the owner out, or set `proxyService` to make the daemon bind 0.0.0.0 on next boot.
// The correct password must NOT be enough; only the local channel may write config.
test("admin-update-config rejects the shared password — it is admin-only (local channel only)", async () => {
    const { svc, byName } = setup();
    const before = svc.get().socketPort;
    const r = await executeOperation(
        byName("admin-update-config"),
        { input: { socketPort: 9999, password: "attacker-owned" }, credential: "pw" }, // correct password, untrusted
        ctx,
        auth
    );
    assert.equal(r.status, 403);
    assert.equal((r as unknown as { error?: { type?: string } }).error?.type, "admin_only");
    // and critically: the write must not have happened.
    assert.equal(svc.get().socketPort, before);
    assert.notEqual(svc.get().password, "attacker-owned");
});

// The socket filter in mountSocket keys off ADMIN_PATH_PREFIX. That only protects an admin op if
// the op's path actually starts with it — an admin op registered under some other path would be
// silently re-exposed as a socket event, re-opening the bypass. Pin the invariant here so the two
// halves cannot drift apart.
test("every admin operation lives under ADMIN_PATH_PREFIX, so the socket filter covers it", () => {
    const { byName: _byName } = setup();
    const store = new InMemoryConfigStore();
    const svc = new ConfigService(store, new EventBus(), silent);
    const ops = buildAdminOperations({ configService: svc, version: "2.0.0", startedAt: 0 });
    assert.ok(ops.length > 0);
    for (const op of ops) {
        assert.ok(
            op.path?.startsWith(ADMIN_PATH_PREFIX),
            `admin op "${op.name}" has path "${op.path}", which the socket filter would NOT exclude`
        );
    }
});

test("admin-update-config still works over the trusted local channel", async () => {
    const { svc, byName } = setup();
    const r = await executeOperation(
        byName("admin-update-config"),
        { input: { socketPort: 4321 }, credential: "pw", trusted: true },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(svc.get().socketPort, 4321);
});
