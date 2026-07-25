import { test } from "node:test";
import assert from "node:assert/strict";
import { FcmProvider, type FcmFetch, type FcmResponse } from "../src/notifications/FcmProvider";
import { parseServiceAccount } from "../src/notifications/fcm/serviceAccount";
import { NotificationRegistry } from "../src/notifications/NotificationRegistry";
import { buildNotificationRegistry } from "../src/notifications/buildNotificationRegistry";
import { WebPushProvider } from "../src/notifications/WebPushProvider";
import { PushHttpError } from "../src/notifications/pushErrors";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { NotificationsConfigSchema } from "../src/config/configSchema";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import type { Device, FcmDevice, NotificationPayload } from "../src/notifications/types";

const silent = createConsoleLogger("test", { level: "fatal" });
const payload: NotificationPayload = { type: "new-message", data: { guid: "x" }, priority: "high" };

const ACCOUNT = { project_id: "proj-1", client_email: "svc@proj-1.iam.gserviceaccount.com", private_key: "PEM" };
const creds = () => parseServiceAccount(ACCOUNT);
const fcmDevice: FcmDevice = { id: "d1", name: "Phone", provider: "fcm", token: "tok-123", createdAt: 0 };

/** A fake transport recording calls; returns a token for the OAuth endpoint and 200 for sends. */
function fakeTransport(sendStatus = 200) {
    const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
    let tokenMints = 0;
    const json = (v: unknown): FcmResponse => ({ ok: true, status: 200, text: async () => "", json: async () => v });
    const fetch: FcmFetch = async (url, init) => {
        calls.push({ url, body: init.body, headers: init.headers });
        if (url.includes("oauth2.googleapis.com/token")) {
            tokenMints++;
            return json({ access_token: `access-${tokenMints}`, expires_in: 3600 });
        }
        return { ok: sendStatus < 400, status: sendStatus, text: async () => "boom", json: async () => ({}) };
    };
    return { calls, fetch, tokenMints: () => tokenMints };
}

test("FcmProvider mints an OAuth token then POSTs a v1 data message", async () => {
    const t = fakeTransport();
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 });

    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, true);

    const token = t.calls.find(c => c.url.includes("oauth2.googleapis.com/token"))!;
    assert.ok(token.body.includes("grant_type=urn"));
    assert.ok(token.body.includes("assertion="));

    const send = t.calls.find(c => c.url.includes("fcm.googleapis.com/v1/projects/proj-1/messages:send"))!;
    assert.equal(send.headers["Authorization"], "Bearer access-1");
    const sent = JSON.parse(send.body);
    assert.equal(sent.message.token, "tok-123");
    assert.equal(sent.message.android.priority, "high");
    // Data-only message: legacy { type, data } shape, data stringified.
    assert.deepEqual(sent.message.data, { type: "new-message", data: JSON.stringify({ guid: "x" }) });
});

test("FcmProvider caches the access token across sends until it nears expiry", async () => {
    const t = fakeTransport();
    let clock = 0;
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => clock });

    await provider.send(fcmDevice, payload);
    await provider.send(fcmDevice, payload);
    assert.equal(t.tokenMints(), 1, "second send reuses the cached token");

    clock = 3600_000; // jump past expiry (minus skew)
    await provider.send(fcmDevice, payload);
    assert.equal(t.tokenMints(), 2, "expired token is re-minted");
});

test("FcmProvider reports an unconfigured account and a non-2xx send as err", async () => {
    const t = fakeTransport(500);
    const unconfigured = new FcmProvider({ credentials: () => null, fetch: t.fetch, sign: () => "SIG" });
    assert.equal((await unconfigured.send(fcmDevice, payload)).ok, false);

    // sleep is stubbed so the transient-retry backoff doesn't add real delay to the test.
    const failing = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0, sleep: async () => {} });
    assert.equal((await failing.send(fcmDevice, payload)).ok, false);
});

test("FcmProvider retries a transient 5xx and succeeds when it clears", async () => {
    let attempts = 0;
    const fetch: FcmFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return { ok: true, status: 200, text: async () => "", json: async () => ({ access_token: "a", expires_in: 3600 }) };
        }
        attempts++;
        // Fail twice with 503, then succeed.
        return attempts <= 2
            ? { ok: false, status: 503, text: async () => "UNAVAILABLE", json: async () => ({}) }
            : { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0, sleep: async () => {} });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, true, "delivery succeeds after the transient failures clear");
    assert.equal(attempts, 3, "two 503s were retried, the third attempt succeeded");
});

test("FcmProvider gives up after maxRetries on a persistent 5xx (bounded, still err)", async () => {
    const t = fakeTransport(500);
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0, sleep: async () => {}, maxRetries: 2 });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    const sends = t.calls.filter(c => c.url.includes(":send"));
    assert.equal(sends.length, 3, "first attempt + 2 retries = 3 POSTs, then it stops");
});

test("FcmProvider does NOT retry a permanent 400 (retrying would just re-fail)", async () => {
    const t = fakeTransport(400);
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0, sleep: async () => {} });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    assert.equal(t.calls.filter(c => c.url.includes(":send")).length, 1, "a 400 is sent exactly once");
});

test("FcmProvider surfaces an OAuth token-mint failure as err (non-2xx from Google's token endpoint)", async () => {
    // Google rejects the service-account JWT (a common real misconfig): the token endpoint 401s.
    // #mintToken must throw and send() must resolve to { ok:false } with the mint error surfaced —
    // NOT reach the :send POST at all.
    const calls: { url: string }[] = [];
    const fetch: FcmFetch = async url => {
        calls.push({ url });
        if (url.includes("oauth2.googleapis.com/token")) {
            return { ok: false, status: 401, text: async () => "invalid_grant", json: async () => ({}) };
        }
        return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0 });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.error instanceof Error);
    assert.match((r as { error: Error }).error.message, /OAuth token request failed/);
    assert.match((r as { error: Error }).error.message, /401/);
    assert.equal(calls.filter(c => c.url.includes(":send")).length, 0, "no send POST once the mint fails");
});

test("FcmProvider treats a token response missing access_token as an err (never sends)", async () => {
    // The token endpoint answers 200 but with no access_token — malformed/unexpected response.
    const calls: { url: string }[] = [];
    const fetch: FcmFetch = async url => {
        calls.push({ url });
        if (url.includes("oauth2.googleapis.com/token")) {
            return { ok: true, status: 200, text: async () => "", json: async () => ({ expires_in: 3600 }) };
        }
        return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0 });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    assert.match((r as { error: Error }).error.message, /missing access_token/);
    assert.equal(calls.filter(c => c.url.includes(":send")).length, 0, "no send POST without a token");
});

test("FcmProvider retries a fetch that THROWS (network error) then gives up as err", async () => {
    // Not an HTTP error response — the fetch itself rejects (DNS/ECONNRESET/timeout). It must be
    // retried until the budget is spent, then return { ok:false }.
    let sendAttempts = 0;
    const fetch: FcmFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return { ok: true, status: 200, text: async () => "", json: async () => ({ access_token: "a", expires_in: 3600 }) };
        }
        sendAttempts++;
        throw new Error("ECONNRESET");
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0, sleep: async () => {}, maxRetries: 2 });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    assert.match((r as { error: Error }).error.message, /ECONNRESET/);
    assert.equal(sendAttempts, 3, "first attempt + 2 retries = 3 throwing POSTs, then it stops");
});

test("FcmProvider retries a fetch that THROWS once then succeeds", async () => {
    let sendAttempts = 0;
    const fetch: FcmFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return { ok: true, status: 200, text: async () => "", json: async () => ({ access_token: "a", expires_in: 3600 }) };
        }
        sendAttempts++;
        if (sendAttempts === 1) throw new Error("ETIMEDOUT");
        return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0, sleep: async () => {} });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, true, "delivery succeeds after the network throw clears");
    assert.equal(sendAttempts, 2, "one throw, then the retry succeeded");
});

test("FcmProvider ships an ENCRYPTED data body when an encryptData dep returns a value", async () => {
    // encryptComs on: the `data` field is ciphertext; `type` stays plaintext for client routing;
    // encrypted:'true' + encryptionType are attached so the client knows to decrypt.
    const t = fakeTransport();
    const encryptData = (plaintextJson: string) => ({ data: `ENC(${plaintextJson})`, encryptionType: "aes-256-gcm" });
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0, encryptData });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, true);

    const send = t.calls.find(c => c.url.includes(":send"))!;
    const sent = JSON.parse(send.body);
    assert.deepEqual(sent.message.data, {
        type: "new-message",
        data: `ENC(${JSON.stringify({ guid: "x" })})`,
        encrypted: "true",
        encryptionType: "aes-256-gcm"
    });
});

test("FcmProvider maps a normal-priority payload to android priority normal", async () => {
    const t = fakeTransport();
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 });
    await provider.send(fcmDevice, { type: "updated-message", data: { guid: "x" }, priority: "normal" });
    const send = t.calls.find(c => c.url.includes(":send"))!;
    assert.equal(JSON.parse(send.body).message.android.priority, "normal");
});

test("FcmProvider coalesces concurrent cold-cache token mints into ONE (no thundering herd)", async () => {
    const t = fakeTransport();
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 });
    // Two sends fire before either resolves; with a cold cache both would otherwise mint their own token.
    await Promise.all([provider.send(fcmDevice, payload), provider.send(fcmDevice, payload)]);
    assert.equal(t.tokenMints(), 1, "the in-flight mint is shared by both concurrent sends");
});

test("FcmProvider.warmUp pre-mints the token so the first send reuses it", async () => {
    const t = fakeTransport();
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 });
    await provider.warmUp();
    assert.equal(t.tokenMints(), 1, "warmUp mints once");
    await provider.send(fcmDevice, payload);
    assert.equal(t.tokenMints(), 1, "the send reused the warmed token (no second mint)");
});

test("parseServiceAccount accepts the JSON string or object, rejects junk", () => {
    assert.deepEqual(parseServiceAccount(JSON.stringify(ACCOUNT))?.projectId, "proj-1");
    assert.deepEqual(parseServiceAccount(ACCOUNT)?.clientEmail, ACCOUNT.client_email);
    assert.equal(parseServiceAccount(null), null);
    assert.equal(parseServiceAccount(""), null);
    assert.equal(parseServiceAccount("{not json"), null);
    assert.equal(parseServiceAccount({ project_id: "p" }), null); // missing fields
});

test("registry routes each device to its provider; unknown provider is reported, not thrown", async () => {
    const t = fakeTransport();
    const registry = new NotificationRegistry(silent);
    registry.register(new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 }));

    const devices: Device[] = [
        fcmDevice,
        // webpush isn't registered in this test, so device b can't be delivered
        { id: "b", name: "b", provider: "webpush", subscription: { endpoint: "https://b", keys: { p256dh: "x", auth: "y" } }, createdAt: 0 }
    ];
    const results = await registry.dispatch(devices, payload);
    assert.equal(results.find(r => r.device.id === "d1")!.result.ok, true);
    assert.equal(results.find(r => r.device.id === "b")!.result.ok, false);
});

test("dispatch dedups by send target — one push per token even if registered under many rows", async () => {
    const t = fakeTransport();
    const registry = new NotificationRegistry(silent);
    registry.register(new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 }));

    // The real prod bug: one phone re-registered the SAME token thousands of times → thousands of
    // rows. Without target-dedup, one message = one push PER row. Here 3 rows, same token → 1 push.
    const devices: Device[] = [
        { id: "a", name: "Phone", provider: "fcm", token: "same-tok", createdAt: 0 },
        { id: "b", name: "Phone", provider: "fcm", token: "same-tok", createdAt: 0 },
        { id: "c", name: "Phone", provider: "fcm", token: "same-tok", createdAt: 0 }
    ];
    const results = await registry.dispatch(devices, payload);
    assert.equal(results.length, 1, "3 same-token rows collapse to a single delivery");
    const sends = t.calls.filter(c => c.url.includes(":send"));
    assert.equal(sends.length, 1, "exactly one FCM send POST reached the transport");

    // Distinct tokens are still delivered independently.
    const two = await registry.dispatch(
        [
            { id: "a", name: "P1", provider: "fcm", token: "tok-A", createdAt: 0 },
            { id: "b", name: "P2", provider: "fcm", token: "tok-B", createdAt: 0 }
        ],
        payload
    );
    assert.equal(two.length, 2, "two different tokens → two deliveries");
});

test("dispatch prunes a DEAD FCM target (404) via onDeadDevice, but KEEPS a transient failure (500)", async () => {
    // 404 UNREGISTERED → the token is gone → prune it.
    const dead = fakeTransport(404);
    const pruned: string[] = [];
    const reg404 = new NotificationRegistry(silent, { onDeadDevice: d => void pruned.push(d.id) });
    reg404.register(new FcmProvider({ credentials: creds, fetch: dead.fetch, sign: () => "SIG", now: () => 0 }));
    const r = await reg404.dispatch([fcmDevice], payload);
    assert.equal(r[0]!.result.ok, false);
    assert.deepEqual(pruned, ["d1"], "a 404 token is pruned");

    // 500 is transient — pruning here would silently kill a LIVE device, so it must not happen.
    const transient = fakeTransport(500);
    const wronglyPruned: string[] = [];
    const reg500 = new NotificationRegistry(silent, { onDeadDevice: d => void wronglyPruned.push(d.id) });
    reg500.register(new FcmProvider({ credentials: creds, fetch: transient.fetch, sign: () => "SIG", now: () => 0, sleep: async () => {} }));
    await reg500.dispatch([fcmDevice], payload);
    assert.deepEqual(wronglyPruned, [], "a 5xx failure must NOT prune the device");
});

/**
 * REGRESSION (push-outage diagnosability): a delivery failure used to be logged at `debug`, which
 * the file/console sinks drop. For a backgrounded app FCM is the ONLY delivery path, so a totally
 * broken push config meant every notification silently vanished with NOTHING in the server log —
 * the outage was undiagnosable from the server side. Failures must be WARN. The one exception is a
 * dead target (404/410): expected, self-healing via the prune, and it would otherwise warn on every
 * single message until the prune landed.
 */
test("a delivery failure is logged at WARN, but a dead-target prune stays at debug", async () => {
    const lines: { level: string; msg: string }[] = [];
    const capturing = {
        trace: () => {},
        debug: (msg: string) => void lines.push({ level: "debug", msg }),
        info: () => {},
        warn: (msg: string) => void lines.push({ level: "warn", msg }),
        error: () => {},
        fatal: () => {},
        child: () => capturing
    } as unknown as Logger;

    // A 500 is a REAL outage signal (bad config / Google down) → must be visible at warn.
    const transient = fakeTransport(500);
    const reg = new NotificationRegistry(capturing);
    reg.register(new FcmProvider({ credentials: creds, fetch: transient.fetch, sign: () => "SIG", now: () => 0, sleep: async () => {} }));
    await reg.dispatch([fcmDevice], payload);
    const warned = lines.filter(l => l.level === "warn");
    assert.equal(warned.length, 1, "a transient/config delivery failure must warn");
    assert.match(warned[0]!.msg, /FAILED/);
    assert.match(warned[0]!.msg, /d1/, "the failing device is identified");

    // A 404 is an expected dead token — noisy at warn, and the prune already handles it.
    lines.length = 0;
    const dead = fakeTransport(404);
    const regDead = new NotificationRegistry(capturing, { onDeadDevice: () => {} });
    regDead.register(new FcmProvider({ credentials: creds, fetch: dead.fetch, sign: () => "SIG", now: () => 0 }));
    await regDead.dispatch([fcmDevice], payload);
    assert.equal(lines.filter(l => l.level === "warn").length, 0, "a dead target must not warn");
    assert.ok(lines.some(l => l.level === "debug" && /FAILED/.test(l.msg)), "it is still logged at debug");
});

test("dispatch prunes a DEAD Web Push subscription (410 Gone) end to end", async () => {
    const pruned: string[] = [];
    const reg = new NotificationRegistry(silent, { onDeadDevice: d => void pruned.push(d.id) });
    // A Web Push transport reporting the subscription is Gone (the sender throws PushHttpError(410)).
    reg.register(new WebPushProvider(async () => { throw new PushHttpError("Web Push send failed: HTTP 410: gone", 410); }));
    const wpDevice: Device = {
        id: "w1", name: "Browser", provider: "webpush",
        subscription: { endpoint: "https://push.example/x", keys: { p256dh: "p", auth: "a" } }, createdAt: 0
    };
    const r = await reg.dispatch([wpDevice], payload);
    assert.equal(r[0]!.result.ok, false);
    assert.deepEqual(pruned, ["w1"], "a 410 Gone subscription is pruned");
});

test("wiring the prune callback to a real store actually removes the dead device row", async () => {
    // Exercises the exact backend wiring: onDeadDevice = device => configStore.removeDevice(device.id).
    const store = new InMemoryConfigStore();
    await store.upsertDevice(fcmDevice);
    assert.equal((await store.listDevices()).length, 1);

    const dead = fakeTransport(404);
    const reg = new NotificationRegistry(silent, { onDeadDevice: d => store.removeDevice(d.id) });
    reg.register(new FcmProvider({ credentials: creds, fetch: dead.fetch, sign: () => "SIG", now: () => 0 }));
    await reg.dispatch([fcmDevice], payload);

    assert.deepEqual(await store.listDevices(), [], "the dead device was removed from the store");
});

test("an ASYNC prune-callback rejection is swallowed — delivery to the other devices still completes", async () => {
    const dead = fakeTransport(404);
    // Prod's callback returns a Promise (configStore.removeDevice), so model an async REJECTION.
    const reg = new NotificationRegistry(silent, {
        onDeadDevice: () => Promise.reject(new Error("device store is down"))
    });
    reg.register(new FcmProvider({ credentials: creds, fetch: dead.fetch, sign: () => "SIG", now: () => 0 }));
    const results = await reg.dispatch(
        [fcmDevice, { id: "d2", name: "Phone2", provider: "fcm", token: "tok-2", createdAt: 0 }],
        payload
    );
    assert.equal(results.length, 2, "both devices still get a DeliveryResult despite the rejecting prune");
    assert.ok(results.every(r => !r.result.ok));
});

test("buildNotificationRegistry: FCM is the default and is registered", () => {
    const config = NotificationsConfigSchema.parse({});
    assert.equal(config.defaultProvider, "fcm");
    const registry = buildNotificationRegistry(config, silent);
    assert.equal(registry.has("fcm"), true);
    assert.equal(registry.has("webpush"), false);
});

test("buildNotificationRegistry: Web Push registered only when enabled AND a transport is supplied", () => {
    const config = NotificationsConfigSchema.parse({ webpush: { enabled: true } });
    assert.equal(buildNotificationRegistry(config, silent).has("webpush"), false);
    assert.equal(buildNotificationRegistry(config, silent, { webpush: async () => {} }).has("webpush"), true);
});
