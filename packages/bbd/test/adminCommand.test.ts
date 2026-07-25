import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAdminCommandOperations, type AdminCommandDeps } from "../src/api/operations/adminCommandOperations";
import { executeOperation } from "../src/api/execute";
import { ConfigService } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { InMemoryWebhookStore } from "../src/webhooks/Webhook";
import { EventBus } from "../src/core/bus";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

/**
 * Build the admin-command dispatcher with a real config store/service and stub the rest of
 * the deps — the per-channel admin gate runs BEFORE any handler body, so unused services are
 * never touched for the channels under test.
 */
function setup() {
    const store = new InMemoryConfigStore();
    const configService = new ConfigService(store, new EventBus(), silent);
    const deps = {
        configService,
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent
        // The remaining services (chatReader, contacts, zrok, acme, …) are unused by the
        // channels these tests exercise; cast the partial object to the full deps type.
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    return { op, store, configService };
}

test("set-config (destructive) is denied on the shared-password path (audit F15)", async () => {
    const { op, configService } = setup();
    const r = await executeOperation(
        op,
        { input: { channel: "set-config", data: { socket_port: 7777 } }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 403, "remote password caller is forbidden from a destructive admin channel");
    assert.equal(r.error?.type, "admin_only");
    // The config was NOT mutated (the gate fired before the handler).
    assert.notEqual(configService.get().socketPort, 7777);
});

test("set-config is allowed for the trusted local channel (audit F15)", async () => {
    const { op, configService } = setup();
    const r = await executeOperation(
        op,
        { input: { channel: "set-config", data: { socket_port: 7777 } }, trusted: true },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal(configService.get().socketPort, 7777);
});

test("set-config rejects a too-short password server-side; empty stays allowed (audit S2)", async () => {
    const { op, configService } = setup();
    // A non-empty password under 8 chars is refused even on the trusted path (defense-in-depth
    // behind the UI): the guard throws, mapped to a 500 whose message names the rule.
    const short = await executeOperation(
        op,
        { input: { channel: "set-config", data: { password: "short" } }, trusted: true },
        ctx,
        auth
    );
    assert.equal(short.status, 500);
    assert.equal(short.error?.message, "Password must be at least 8 characters");
    // The weak password was NOT written (the guard fired before configService.update).
    assert.notEqual(configService.get().password, "short");

    // Empty string means "unset" and must still be accepted (e.g. first-run).
    const empty = await executeOperation(
        op,
        { input: { channel: "set-config", data: { password: "" } }, trusted: true },
        ctx,
        auth
    );
    assert.equal(empty.status, 200);
});

test("an unrecognized admin channel degrades to an empty array, not a crash", async () => {
    const { op } = setup();
    // The dispatcher returns [] for unknown channels so UI consumers .map/.forEach a no-op
    // instead of throwing on null/an object child. Guard against a silent regression to null/{}.
    const r = await executeOperation(
        op,
        { input: { channel: "does-not-exist" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, []);
});

test("read/status channels stay on the normal password path (audit F15)", async () => {
    const { op } = setup();
    // get-env is a harmless status channel — a password-authed remote caller may use it.
    const r = await executeOperation(
        op,
        { input: { channel: "get-env" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    assert.equal((r.data as { version: string }).version, "2.0.0");
});

test("update-webhook patches in place via the admin dispatcher: id + secret preserved", async () => {
    const webhookStore = new InMemoryWebhookStore();
    const created = await webhookStore.create({ url: "https://a.example.com", events: ["new-message"], secret: "sig-1" });
    const configService = new ConfigService(new InMemoryConfigStore(), new EventBus(), silent);
    const deps = {
        configService,
        configStore: (configService as unknown as { store: unknown }).store,
        webhookStore,
        version: "2.0.0",
        emit: () => {},
        logger: silent
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;

    // Edit URL + events, omit secret → the app-facing update path keeps the id and the secret.
    const r = await executeOperation(
        op,
        { input: { channel: "update-webhook", data: { id: created.id, url: "https://b.example.com", events: [{ value: "read" }] } }, trusted: true },
        ctx,
        auth
    );
    assert.equal(r.status, 200);
    const updated = r.data as { id: string; url: string; events: string[]; secret?: string };
    assert.equal(updated.id, created.id, "id preserved (not a delete+recreate)");
    assert.equal(updated.url, "https://b.example.com");
    assert.deepEqual(updated.events, ["read"]);
    assert.equal(updated.secret, "sig-1", "an edit that omits secret keeps the existing one");
    // And the store now holds exactly one row with that id.
    const rows = await webhookStore.list();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, created.id);
});

test("get-private-api-status reports messages + facetime connection and enabled flags", async () => {
    const store = new InMemoryConfigStore();
    const configService = new ConfigService(store, new EventBus(), silent);
    await configService.update({ enablePrivateApi: true, enableFtPrivateApi: false });
    const deps = {
        configService,
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        transport: { isConnected: () => true },
        transportFt: { isConnected: () => false },
        helperInjector: { reinject: async () => ({ injected: [], skipped: [] }) }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    const r = await executeOperation(op, { input: { channel: "get-private-api-status" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const d = r.data as Record<string, unknown>;
    assert.equal(d.connected, true);
    assert.equal(d.enabled, true);
    assert.equal(d.ft_connected, false);
    assert.equal(d.ft_enabled, false);
});

test("get-private-api-requirements reports honest pass/fail with a How-to-Fix solution for each", async () => {
    const store = new InMemoryConfigStore();
    const configService = new ConfigService(store, new EventBus(), silent);
    // Nothing set up: Private API disabled + helper not connected → BOTH requirements fail, and
    // each must carry a non-empty `solution` (the UI renders it in the "How to Fix" hover). The old
    // handler hardcoded "Messages running: pass=true" and shipped no solution — a blank, lying panel.
    const failing = {
        configService,
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        transport: { isConnected: () => false },
        transportFt: { isConnected: () => false }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(failing).find(o => o.name === "admin-command")!;
    const r = await executeOperation(op, { input: { channel: "get-private-api-requirements" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    const items = r.data as Array<{ name: string; pass: boolean; solution: string }>;
    assert.ok(items.length >= 2);
    assert.ok(items.every(i => i.pass === false), "every requirement fails when PA is off and the helper is down");
    assert.ok(items.every(i => typeof i.solution === "string" && i.solution.length > 0), "each item has a fix hint");
    assert.ok(!items.some(i => i.name === "macOS Messages running"), "the fabricated always-true check is gone");

    // Toggle on + helper connected → every requirement passes.
    await configService.update({ enablePrivateApi: true });
    const passing = {
        configService,
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        transport: { isConnected: () => true },
        transportFt: { isConnected: () => true }
    } as unknown as AdminCommandDeps;
    const op2 = buildAdminCommandOperations(passing).find(o => o.name === "admin-command")!;
    const r2 = await executeOperation(op2, { input: { channel: "get-private-api-requirements" }, credential: "pw" }, ctx, auth);
    const items2 = r2.data as Array<{ pass: boolean }>;
    assert.ok(items2.every(i => i.pass === true), "every requirement passes when PA is on and the helper is connected");
});

test("send-test-notification dispatches to devices and returns per-attempt counts (password path)", async () => {
    const store = new InMemoryConfigStore();
    let called = 0;
    const deps = {
        configService: new ConfigService(store, new EventBus(), silent),
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        testPush: async () => {
            called += 1;
            return { total: 3, sent: 2, failed: 1, errors: ["fcm dev-3: FCM send returned HTTP 403: forbidden"] };
        }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    // NOT admin-only: the dashboard invokes it over the password API (like restart-imessage).
    const r = await executeOperation(op, { input: { channel: "send-test-notification" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal(called, 1);
    // The failure REASONS pass through, not just the counts — a bare `failed: 1` can't tell the
    // user whether the service account is wrong, the quota is spent, or a phone is simply gone.
    assert.deepEqual(r.data, {
        total: 3,
        sent: 2,
        failed: 1,
        errors: ["fcm dev-3: FCM send returned HTTP 403: forbidden"],
        configured: true
    });
});

test("send-test-notification reports configured:false when no push registry is wired", async () => {
    const { op } = setup(); // deps has no testPush
    const r = await executeOperation(op, { input: { channel: "send-test-notification" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { total: 0, sent: 0, failed: 0, errors: [], configured: false });
});

test("get-rcs-status returns a clean disabled block when the bridge is off (password path)", async () => {
    const store = new InMemoryConfigStore();
    const deps = {
        configService: new ConfigService(store, new EventBus(), silent),
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        rcs: {
            enabled: () => false,
            isRunning: () => false,
            lastStatus: () => null,
            lastAlert: () => null
        }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    // NOT admin-only: a remote password-authed caller (the app's Server Health screen) may read it.
    const r = await executeOperation(op, { input: { channel: "get-rcs-status" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, {
        enabled: false,
        running: false,
        paired: false,
        connected: false,
        phoneResponding: false,
        state: "disabled"
    });
});

test("get-rcs-status reflects the sidecar's cached status + last alert when enabled", async () => {
    const store = new InMemoryConfigStore();
    const deps = {
        configService: new ConfigService(store, new EventBus(), silent),
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        rcs: {
            enabled: () => true,
            isRunning: () => true,
            lastStatus: () => ({
                paired: true,
                connected: false,
                state: "disconnected",
                phoneID: "pixel-9",
                phoneResponding: false,
                browserActive: false
            }),
            lastAlert: () => "GAIA_LOGGED_OUT"
        }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    const r = await executeOperation(op, { input: { channel: "get-rcs-status" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, {
        enabled: true,
        running: true,
        paired: true,
        connected: false,
        phoneResponding: false,
        state: "disconnected",
        phoneID: "pixel-9",
        browserActive: false,
        lastAlert: "GAIA_LOGGED_OUT"
    });
});

test("reinject-helper is local-admin-only and invokes the injector", async () => {
    const store = new InMemoryConfigStore();
    let called = 0;
    const deps = {
        configService: new ConfigService(store, new EventBus(), silent),
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        transport: { isConnected: () => false },
        transportFt: { isConnected: () => false },
        helperInjector: {
            reinject: async () => {
                called += 1;
                return { injected: ["Messages"], skipped: ["FaceTime"] };
            }
        }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    // A remote password caller is denied (the gate fires before the handler).
    const denied = await executeOperation(op, { input: { channel: "reinject-helper" }, credential: "pw" }, ctx, auth);
    assert.equal(denied.status, 403);
    assert.equal(denied.error?.type, "admin_only");
    assert.equal(called, 0);
    // The trusted local channel runs it.
    const ok = await executeOperation(op, { input: { channel: "reinject-helper" }, trusted: true }, ctx, auth);
    assert.equal(ok.status, 200);
    assert.equal(called, 1);
    const d = ok.data as Record<string, unknown>;
    assert.equal(d.success, true);
    assert.deepEqual(d.injected, ["Messages"]);
    assert.deepEqual(d.skipped, ["FaceTime"]);
});

test("restart-imessage is password-accessible (NOT admin-only) and relaunches the helper", async () => {
    const store = new InMemoryConfigStore();
    let called = 0;
    const deps = {
        configService: new ConfigService(store, new EventBus(), silent),
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        helperInjector: {
            reinject: async () => {
                called += 1;
                return { injected: ["Messages"], skipped: [] };
            }
        }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    // Unlike reinject-helper, a REMOTE password caller is allowed (the app invokes this).
    const r = await executeOperation(op, { input: { channel: "restart-imessage" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal(called, 1);
    assert.equal((r.data as Record<string, unknown>).success, true);
});

test("get-logs returns recent buffered log lines on the password path", async () => {
    const store = new InMemoryConfigStore();
    const deps = {
        configService: new ConfigService(store, new EventBus(), silent),
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        logBuffer: { text: (n: number) => `last ${n} lines` }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    const r = await executeOperation(op, { input: { channel: "get-logs", data: { count: 42 } }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as { logs: string }).logs, "last 42 lines");
});

test("new home-screen stat channels route to the StatsReader", async () => {
    const store = new InMemoryConfigStore();
    const deps = {
        configService: new ConfigService(store, new EventBus(), silent),
        configStore: store,
        version: "2.0.0",
        emit: () => {},
        logger: silent,
        stats: {
            chatCount: () => 12,
            handleCount: () => 34,
            attachmentCount: () => [{ media_count: 56 }],
            locationCount: () => [{ media_count: 7 }]
        }
    } as unknown as AdminCommandDeps;
    const op = buildAdminCommandOperations(deps).find(o => o.name === "admin-command")!;
    const call = (channel: string) => executeOperation(op, { input: { channel }, credential: "pw" }, ctx, auth);
    assert.equal((await call("get-chat-count")).data, 12);
    assert.equal((await call("get-handle-count")).data, 34);
    assert.deepEqual((await call("get-chat-attachment-count")).data, [{ media_count: 56 }]);
    assert.deepEqual((await call("get-chat-location-count")).data, [{ media_count: 7 }]);
});

test("get-config (read) is allowed via password and never leaks secrets (audit F9/F15)", async () => {
    const { op, configService } = setup();
    await configService.update({ password: "super-secret-pw" });
    const r = await executeOperation(op, { input: { channel: "get-config" }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.equal((r.data as Record<string, unknown>)["password"], undefined, "password is stripped on read");
});
