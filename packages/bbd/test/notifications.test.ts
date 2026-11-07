import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    decodeFcmPushEnvelopeIdentityV3,
    FCM_PUSH_ENCRYPTION_TYPE,
    FCM_PUSH_ENCRYPTION_TYPE_V3
} from "@bluebubbles/protocol";
import { FcmProvider, type FcmFetch, type FcmResponse } from "../src/notifications/FcmProvider";
import { parseServiceAccount, type FcmServiceAccount } from "../src/notifications/fcm/serviceAccount";
import { decryptFcmPayload } from "../src/notifications/fcm/fcmPayloadCrypto";
import { photoMessageDto } from "./fixtures/photoMessage";
import { NotificationRegistry } from "../src/notifications/NotificationRegistry";
import { buildNotificationRegistry } from "../src/notifications/buildNotificationRegistry";
import { composeNotifications } from "../src/notifications/composeNotifications";
import { WebPushProvider } from "../src/notifications/WebPushProvider";
import { PushHttpError } from "../src/notifications/pushErrors";
import { InMemoryConfigStore, type ConfigStore } from "../src/data/config-db/ConfigStore";
import { DrizzleConfigStore } from "../src/data/config-db/DrizzleConfigStore";
import { VaultedConfigStore } from "../src/data/config-db/VaultedConfigStore";
import { InMemorySecretStore } from "../src/data/config-db/SecretStore";
import { TestApplicationDatabase } from "./fixtures/testApplicationDatabase";
import { NotificationsConfigSchema } from "../src/config/configSchema";
import type { ConfigService } from "../src/config/ConfigService";
import { createConsoleLogger, type Logger } from "../src/core/logger";
import { err, ok } from "../src/core/result";
import type { Device, FcmDevice, NotificationPayload, WebPushDevice } from "../src/notifications/types";

const silent = createConsoleLogger("test", { level: "fatal" });
const payload: NotificationPayload = { type: "new-message", data: { guid: "x" }, priority: "high" };

const ACCOUNT = { project_id: "proj-1", client_email: "svc@proj-1.iam.gserviceaccount.com", private_key: "PEM" };
const creds = () => parseServiceAccount(ACCOUNT);
const fcmDevice: FcmDevice = { id: "d1", name: "Phone", provider: "fcm", token: "tok-123", createdAt: 0 };

interface Deferred<T> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

const nextTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

async function waitForNotificationCondition(predicate: () => boolean, message: string, turns = 100): Promise<void> {
    for (let turn = 0; turn < turns; turn++) {
        if (predicate()) return;
        await nextTurn();
    }
    throw new Error(message);
}

function tokenResponse(token: string): FcmResponse {
    return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: token, expires_in: 3600 })
    };
}

type CapturedLogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

class CapturingLogger implements Logger {
    readonly calls: { level: CapturedLogLevel; args: unknown[] }[] = [];

    #record(level: CapturedLogLevel, msg: string, args: unknown[]): void {
        this.calls.push({ level, args: [msg, ...args] });
    }

    trace(msg: string, ...args: unknown[]): void {
        this.#record("trace", msg, args);
    }
    debug(msg: string, ...args: unknown[]): void {
        this.#record("debug", msg, args);
    }
    info(msg: string, ...args: unknown[]): void {
        this.#record("info", msg, args);
    }
    warn(msg: string, ...args: unknown[]): void {
        this.#record("warn", msg, args);
    }
    error(msg: string, ...args: unknown[]): void {
        this.#record("error", msg, args);
    }
    fatal(msg: string, ...args: unknown[]): void {
        this.#record("fatal", msg, args);
    }
    child(_bindings: Record<string, unknown>): Logger {
        return this;
    }
}

function assertSafeLogCalls(logger: CapturingLogger, privateCanaries: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the canary must traverse at least one retained log path");
    for (const call of logger.calls) {
        assert.equal(call.args.length, 1, `${call.level} must receive exactly one reviewed argument`);
        assert.equal(typeof call.args[0], "string", `${call.level} must receive one reviewed string`);
    }
    const text = logger.calls.map(call => String(call.args[0])).join("\n");
    for (const canary of privateCanaries) assert.equal(text.includes(canary), false, `log leaked ${canary}`);
    return text;
}

/** A fake transport recording calls; returns a token for the OAuth endpoint and 200 for sends. */
function fakeTransport(sendStatus = 200) {
    const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
    let tokenMints = 0;
    const json = (v: unknown): FcmResponse => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(v),
        json: async () => v
    });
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
    // Without an encryptor, preserve the parseable legacy shape but never send message data.
    assert.deepEqual(sent.message.data, { type: "new-message", data: "{}" });
});

test("FcmProvider does not serialize or send private payload data when no encryptor exists", async () => {
    const privateCanaries = [
        "PRIVATE_FCM_SENDER_CANARY_0f46",
        "PRIVATE_FCM_BODY_CANARY_5df2",
        "https://private.invalid/message?token=FCM_URL_CANARY_64be"
    ];
    let serialized = false;
    const privatePayload: NotificationPayload = {
        type: "new-message",
        data: {
            toJSON: () => {
                serialized = true;
                return {
                    sender: privateCanaries[0],
                    body: privateCanaries[1],
                    attachment: { url: privateCanaries[2] }
                };
            }
        },
        priority: "high"
    };
    const t = fakeTransport();
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 });

    const result = await provider.send(fcmDevice, privatePayload);

    assert.equal(result.ok, true);
    assert.equal(serialized, false, "metadata-only fallback never evaluates the private payload");
    const send = t.calls.find(call => call.url.includes(":send"))!;
    assert.deepEqual(JSON.parse(send.body).message.data, { type: "new-message", data: "{}" });
    for (const canary of privateCanaries) {
        assert.equal(send.body.includes(canary), false, `FCM request leaked ${canary}`);
    }
});

test("FcmProvider sends metadata only when the configured encryptor declines the payload", async () => {
    const privateCanaries = [
        "PRIVATE_FCM_NULL_SENDER_CANARY_a831",
        "PRIVATE_FCM_NULL_BODY_CANARY_532e",
        "https://private.invalid/null?credential=FCM_NULL_URL_CANARY_b1f7"
    ];
    const privateData = {
        sender: privateCanaries[0],
        body: privateCanaries[1],
        attachment: { url: privateCanaries[2] }
    };
    let encryptorInput: { device: FcmDevice; payloadData: unknown; eventType: string } | undefined;
    const t = fakeTransport();
    const provider = new FcmProvider({
        credentials: creds,
        fetch: t.fetch,
        sign: () => "SIG",
        now: () => 0,
        encryptData: (device, payloadData, eventType) => {
            encryptorInput = { device, payloadData, eventType };
            return null;
        }
    });

    const result = await provider.send(fcmDevice, { type: "new-message", data: privateData, priority: "high" });

    assert.equal(result.ok, true);
    assert.deepEqual(
        encryptorInput,
        { device: fcmDevice, payloadData: privateData, eventType: "new-message" },
        "the live encryptor receives the intended device, payload, and authenticated event type"
    );
    const send = t.calls.find(call => call.url.includes(":send"))!;
    assert.deepEqual(JSON.parse(send.body).message.data, { type: "new-message", data: "{}" });
    for (const canary of privateCanaries) {
        assert.equal(send.body.includes(canary), false, `FCM request leaked ${canary}`);
    }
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
    const failing = new FcmProvider({
        credentials: creds,
        fetch: t.fetch,
        sign: () => "SIG",
        now: () => 0,
        sleep: async () => {}
    });
    assert.equal((await failing.send(fcmDevice, payload)).ok, false);
});

test("FcmProvider retries a transient 5xx and succeeds when it clears", async () => {
    let attempts = 0;
    const headerReads: string[] = [];
    const sleeps: Array<{ ms: number; signalWasLive: boolean }> = [];
    const fetch: FcmFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ access_token: "a", expires_in: 3600 }),
                json: async () => ({ access_token: "a", expires_in: 3600 })
            };
        }
        attempts++;
        if (attempts === 1) {
            return {
                ok: false,
                status: 503,
                headers: {
                    get: name => {
                        headerReads.push(name);
                        return name === "retry-after" ? "0" : null;
                    }
                },
                text: async () => "UNAVAILABLE",
                json: async () => ({})
            };
        }
        return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    const provider = new FcmProvider({
        credentials: creds,
        fetch,
        sign: () => "SIG",
        now: () => 0,
        sleep: async (ms, signal) => {
            sleeps.push({ ms, signalWasLive: !signal.aborted });
        }
    });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, true, "delivery succeeds after the transient failures clear");
    assert.deepEqual(headerReads, ["retry-after"], "the transient response exposes only the retry header read");
    assert.deepEqual(sleeps, [{ ms: 0, signalWasLive: true }], "Retry-After zero schedules one live zero-delay sleep");
    assert.equal(attempts, 2, "one 503 is retried once and the second attempt succeeds");
});

test("FcmProvider gives up after maxRetries on a persistent 5xx (bounded, still err)", async () => {
    const t = fakeTransport(500);
    const provider = new FcmProvider({
        credentials: creds,
        fetch: t.fetch,
        sign: () => "SIG",
        now: () => 0,
        sleep: async () => {},
        maxRetries: 2
    });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    const sends = t.calls.filter(c => c.url.includes(":send"));
    assert.equal(sends.length, 3, "first attempt + 2 retries = 3 POSTs, then it stops");
});

test("FcmProvider does NOT retry a permanent 400 (retrying would just re-fail)", async () => {
    const t = fakeTransport(400);
    const provider = new FcmProvider({
        credentials: creds,
        fetch: t.fetch,
        sign: () => "SIG",
        now: () => 0,
        sleep: async () => {}
    });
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
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ expires_in: 3600 }),
                json: async () => ({ expires_in: 3600 })
            };
        }
        return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0 });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    assert.match((r as { error: Error }).error.message, /missing access_token/);
    assert.equal(calls.filter(c => c.url.includes(":send")).length, 0, "no send POST without a token");
});

test("FcmProvider classifies OAuth token JSON before cache and Bearer authority", async () => {
    const privateCanary = "PRIVATE_OAUTH_RESPONSE_CANARY_51bf";
    for (const body of [
        "not-json",
        "null",
        "[]",
        "1",
        JSON.stringify({}),
        JSON.stringify({ access_token: "" }),
        JSON.stringify({ access_token: 7 }),
        JSON.stringify({ access_token: [privateCanary] })
    ]) {
        const calls: string[] = [];
        const fetch: FcmFetch = async url => {
            calls.push(url);
            return {
                ok: true,
                status: 200,
                text: async () => body
            };
        };
        const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0 });
        const result = await provider.send(fcmDevice, payload);
        assert.equal(result.ok, false);
        const message = (result as { error: Error }).error.message;
        assert.match(message, /^Google OAuth token response (?:was invalid|missing access_token)$/);
        assert.equal(message.includes(privateCanary), false);
        assert.equal(calls.length, 1, "malformed token JSON cannot dispatch an FCM send");
        assert.equal(
            calls.some(url => url.includes(":send")),
            false
        );
    }

    let now = 0;
    const calls: Array<{ url: string; authorization?: string }> = [];
    const fetch: FcmFetch = async (url, init) => {
        calls.push({ url, authorization: init.headers.Authorization });
        if (url.includes("oauth2.googleapis.com/token")) {
            return {
                ok: true,
                status: 200,
                text: async () =>
                    JSON.stringify({
                        access_token: "classified-token",
                        expires_in: "malformed-falls-back",
                        unrelated: privateCanary
                    })
            };
        }
        return { ok: true, status: 200, text: async () => "" };
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => now });
    assert.equal((await provider.send(fcmDevice, payload)).ok, true);
    now = 30 * 60 * 1000;
    assert.equal((await provider.send(fcmDevice, payload)).ok, true);
    assert.equal(calls.filter(call => call.url.includes("oauth2.googleapis.com/token")).length, 1);
    const sends = calls.filter(call => call.url.includes(":send"));
    assert.equal(sends.length, 2, "malformed optional expiry retains the established one-hour fallback");
    assert.deepEqual(
        sends.map(call => call.authorization),
        ["Bearer classified-token", "Bearer classified-token"]
    );
});

test("FcmProvider retries a fetch that THROWS, then returns a closed network error", async () => {
    // Not an HTTP error response — the fetch itself rejects (DNS/ECONNRESET/timeout). It must be
    // retried until the budget is spent, then return { ok:false }.
    let sendAttempts = 0;
    const fetch: FcmFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ access_token: "a", expires_in: 3600 }),
                json: async () => ({ access_token: "a", expires_in: 3600 })
            };
        }
        sendAttempts++;
        throw new Error("ECONNRESET violet password=/Users/alice/key.json https://example.test/?token=secret");
    };
    const provider = new FcmProvider({
        credentials: creds,
        fetch,
        sign: () => "SIG",
        now: () => 0,
        sleep: async () => {},
        maxRetries: 2
    });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, false);
    const message = (r as { error: Error }).error.message;
    assert.equal(message, "FCM send failed; code=NETWORK_ERROR");
    assert.equal(message.includes("ECONNRESET"), false);
    assert.equal(message.includes("/Users/alice/key.json"), false);
    assert.equal(message.includes("token=secret"), false);
    assert.equal(sendAttempts, 3, "first attempt + 2 retries = 3 throwing POSTs, then it stops");
});

test("FcmProvider retries a fetch that THROWS once then succeeds", async () => {
    let sendAttempts = 0;
    const fetch: FcmFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ access_token: "a", expires_in: 3600 }),
                json: async () => ({ access_token: "a", expires_in: 3600 })
            };
        }
        sendAttempts++;
        if (sendAttempts === 1) throw new Error("ETIMEDOUT");
        return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    };
    const provider = new FcmProvider({
        credentials: creds,
        fetch,
        sign: () => "SIG",
        now: () => 0,
        sleep: async () => {}
    });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, true, "delivery succeeds after the network throw clears");
    assert.equal(sendAttempts, 2, "one throw, then the retry succeeded");
});

test("FcmProvider times out a stalled send, aborts it, and returns no hostile transport prose", async () => {
    const privateCanary = "violet password=/Users/alice/fcm.json https://example.test/?token=secret";
    let sendSignal: AbortSignal | undefined;
    const fetch: FcmFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ access_token: "ACCESS_TOKEN_CANARY", expires_in: 3600 })
            };
        }
        sendSignal = init.signal;
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener(
                "abort",
                () => reject(Object.assign(new Error(privateCanary), { name: "AbortError" })),
                {
                    once: true
                }
            );
        });
    };
    const provider = new FcmProvider({
        credentials: creds,
        fetch,
        sign: () => "SIG",
        now: () => 0,
        maxRetries: 0,
        requestTimeoutMs: 5
    });

    const startedAt = Date.now();
    const result = await provider.send(fcmDevice, payload);
    assert.ok(Date.now() - startedAt < 1000, "the stalled request returns within a finite deadline");
    assert.equal(sendSignal?.aborted, true);
    assert.equal((result as { error: Error }).error.message, "FCM send failed; code=TIMEOUT");
    assert.equal((result as { error: Error }).error.message.includes(privateCanary), false);
    assert.equal((result as { error: Error }).error.message.includes("ACCESS_TOKEN_CANARY"), false);
});

test("FcmProvider bounds an abort-ignoring mint without blocking another identity or later recovery", async () => {
    const accountA: FcmServiceAccount = {
        projectId: "timeout-project-a",
        clientEmail: "timeout-a@example.invalid",
        privateKey: "TIMEOUT_KEY_A"
    };
    const accountB: FcmServiceAccount = {
        projectId: "timeout-project-b",
        clientEmail: "timeout-b@example.invalid",
        privateKey: "TIMEOUT_KEY_B"
    };
    let tokenAttempts = 0;
    let ignoredSignal: AbortSignal | undefined;
    const firstMintStarted = deferred<void>();
    let current = accountA;
    const fetch: FcmFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) {
            tokenAttempts++;
            if (tokenAttempts === 1) {
                ignoredSignal = init.signal;
                firstMintStarted.resolve();
                return new Promise(() => {
                    // Deliberately broken seam: never settles, even when its signal is aborted.
                });
            }
            return tokenResponse(tokenAttempts === 2 ? "TOKEN_B_CANARY" : "RECOVERED_A_TOKEN_CANARY");
        }
        return { ok: true, status: 200, text: async () => "" };
    };
    const provider = new FcmProvider({
        credentials: () => current,
        fetch,
        sign: () => "SIG",
        now: () => 0,
        requestTimeoutMs: 5
    });

    const startedAt = Date.now();
    const firstSend = provider.send(fcmDevice, payload);
    await firstMintStarted.promise;
    current = accountB;
    const second = await provider.send(fcmDevice, payload);
    assert.equal(second.ok, true, "identity B succeeds while identity A's mint remains physically stalled");
    assert.equal(tokenAttempts, 2, "B gets an independent mint before A's timeout");

    const first = await firstSend;
    assert.ok(Date.now() - startedAt < 1500, "even an abort-ignoring seam has a finite fallback deadline");
    assert.equal(ignoredSignal?.aborted, true);
    assert.equal((first as { error: Error }).error.message, "Google OAuth token request failed; code=TIMEOUT");
    assert.equal((first as { error: Error }).error.message.includes("TOKEN_B_CANARY"), false);

    current = accountA;
    const recovered = await provider.send(fcmDevice, payload);
    assert.equal(recovered.ok, true, "the timed-out identity can recover without disturbing B");
    assert.equal(tokenAttempts, 3);
});

test("FcmProvider bounds OAuth bodies and never returns a token or oversized provider payload", async () => {
    const tokenCanary = "ACCESS_TOKEN_PRIVATE_CANARY";
    const bodyCanary = `provider-body-${"x".repeat(256)}`;
    const bytes = Buffer.from(JSON.stringify({ access_token: tokenCanary, detail: bodyCanary }));
    let read = false;
    let cancelled = false;
    const fetch: FcmFetch = async () => ({
        ok: true,
        status: 200,
        text: async () => {
            throw new Error("unbounded text() must not be used when a stream is available");
        },
        closed: Promise.resolve(),
        body: {
            getReader: () => ({
                read: async () => {
                    if (read) return { done: true };
                    read = true;
                    return { done: false, value: bytes };
                },
                cancel: async () => {
                    cancelled = true;
                }
            }),
            cancel: async () => {
                cancelled = true;
            }
        }
    });
    const provider = new FcmProvider({
        credentials: creds,
        fetch,
        sign: () => "SIG",
        now: () => 0,
        maxResponseBytes: 32
    });

    const result = await provider.send(fcmDevice, payload);
    const message = (result as { error: Error }).error.message;
    assert.equal(message, "Google OAuth token request failed; code=RESPONSE_TOO_LARGE");
    assert.equal(cancelled, true, "the oversized response stream is cancelled");
    assert.equal(message.includes(tokenCanary), false);
    assert.equal(message.includes(bodyCanary), false);
});

test("FcmProvider preserves dead-target typing without reading or exposing an FCM error body", async () => {
    const responseCanary = "provider says token=PRIVATE /Users/alice/key.json https://example.test/private";
    const accessTokenCanary = "ACCESS_TOKEN_PRIVATE_CANARY";
    let errorBodyRead = false;
    const fetch: FcmFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) {
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ access_token: accessTokenCanary, expires_in: 3600 })
            };
        }
        return {
            ok: false,
            status: 404,
            text: async () => {
                errorBodyRead = true;
                return responseCanary;
            }
        };
    };
    const provider = new FcmProvider({ credentials: creds, fetch, sign: () => "SIG", now: () => 0 });

    const result = await provider.send(fcmDevice, payload);
    assert.equal(result.ok, false);
    const failure = (result as { error: Error }).error;
    assert.ok(failure instanceof PushHttpError);
    assert.equal((failure as PushHttpError).status, 404);
    assert.equal(failure.message, "FCM send failed; http_status=404");
    assert.equal(errorBodyRead, false);
    assert.equal(failure.message.includes(responseCanary), false);
    assert.equal(failure.message.includes(accessTokenCanary), false);
});

test("FcmProvider closes forged signer HTTP failures without leaking or triggering dead-target pruning", async () => {
    const privateCanary = "PRIVATE KEY /Users/alice/service-account.json https://example.test/?secret=x";
    const provider = new FcmProvider({
        credentials: creds,
        fetch: async () => {
            throw new Error("fetch must not be reached");
        },
        sign: () => {
            throw new PushHttpError(privateCanary, 404);
        },
        now: () => 0
    });

    const result = await provider.send(fcmDevice, payload);
    const failure = (result as { error: Error }).error;
    assert.equal(failure.message, "FCM send failed; details=omitted");
    assert.equal(failure.message.includes(privateCanary), false);
    assert.equal(failure instanceof PushHttpError, false, "only a real FCM response may carry dead-target typing");
});

test("FcmProvider ships an ENCRYPTED data body when an encryptData dep returns a value", async () => {
    // A device-aware encryptor accepted this target: `data` is ciphertext, `type` stays plaintext
    // for client routing, and encrypted:'true' + encryptionType tell the client how to decrypt.
    const t = fakeTransport();
    const encryptorCalls: Array<{ device: FcmDevice; payloadData: unknown; eventType: string }> = [];
    const encryptData = (device: FcmDevice, payloadData: unknown, eventType: string) => {
        encryptorCalls.push({ device, payloadData, eventType });
        return { data: `ENC(${JSON.stringify(payloadData)})`, encryptionType: "aes-256-gcm" };
    };
    const provider = new FcmProvider({
        credentials: creds,
        fetch: t.fetch,
        sign: () => "SIG",
        now: () => 0,
        encryptData
    });
    const r = await provider.send(fcmDevice, payload);
    assert.equal(r.ok, true);
    assert.deepEqual(encryptorCalls, [{ device: fcmDevice, payloadData: payload.data, eventType: payload.type }]);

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

test("FcmProvider keeps overlapping credential identities on their matching OAuth token and project", async () => {
    const accountA: FcmServiceAccount = {
        projectId: "project-a",
        clientEmail: "service-a@example.invalid",
        privateKey: "PRIVATE_KEY_A_CANARY"
    };
    const accountB: FcmServiceAccount = {
        projectId: "project-b",
        clientEmail: "service-b@example.invalid",
        privateKey: "PRIVATE_KEY_B_CANARY"
    };
    const tokenA = "TOKEN_A_CANARY";
    const tokenB = "TOKEN_B_CANARY";
    const tokenBRemint = "TOKEN_B_REMINT_CANARY";
    const gateA = deferred<FcmResponse>();
    const gateB = deferred<FcmResponse>();
    const firstMintStarted = deferred<void>();
    let current = accountA;
    let tokenMints = 0;
    const sends: { url: string; authorization: string }[] = [];
    const fetch: FcmFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) {
            tokenMints += 1;
            if (tokenMints === 1) {
                firstMintStarted.resolve();
                return gateA.promise;
            }
            if (tokenMints === 2) return gateB.promise;
            return tokenResponse(tokenBRemint);
        }
        sends.push({ url, authorization: init.headers["Authorization"] ?? "" });
        return { ok: true, status: 200, text: async () => "" };
    };
    const provider = new FcmProvider({
        credentials: () => current,
        fetch,
        sign: (_input, privateKey) => `signature-${privateKey}`,
        now: () => 0
    });

    const sendA = provider.send(fcmDevice, payload);
    await firstMintStarted.promise;
    current = accountB;
    const sendB = provider.send(fcmDevice, payload);

    try {
        await nextTurn();
        assert.equal(tokenMints, 2, "account B starts its own mint while account A is still pending");

        gateB.resolve(tokenResponse(tokenB));
        assert.equal((await sendB).ok, true, "the newer account can finish before the old mint");
        gateA.resolve(tokenResponse(tokenA));
        assert.equal((await sendA).ok, true);

        current = accountB;
        assert.equal((await provider.send(fcmDevice, payload)).ok, true, "late A settlement does not contaminate B");

        const projectASends = sends.filter(call => call.url.includes("/projects/project-a/"));
        const projectBSends = sends.filter(call => call.url.includes("/projects/project-b/"));
        assert.deepEqual(
            projectASends.map(call => call.authorization),
            [`Bearer ${tokenA}`]
        );
        assert.equal(projectBSends.length, 2);
        assert.ok(
            projectBSends.every(
                call => call.authorization === `Bearer ${tokenB}` || call.authorization === `Bearer ${tokenBRemint}`
            ),
            "project B never receives account A's bearer token"
        );
    } finally {
        gateA.resolve(tokenResponse(tokenA));
        gateB.resolve(tokenResponse(tokenB));
        await Promise.allSettled([sendA, sendB]);
    }
});

test("FcmProvider owns an immutable credential snapshot when the accessor reuses and mutates one object", async () => {
    const account: FcmServiceAccount = {
        projectId: "MUTABLE_PROJECT_A_CANARY",
        clientEmail: "MUTABLE_EMAIL_A_CANARY@example.invalid",
        privateKey: "MUTABLE_KEY_A_CANARY"
    };
    const original = { ...account };
    const tokenA = "MUTABLE_TOKEN_A_CANARY";
    const tokenGate = deferred<FcmResponse>();
    const mintStarted = deferred<void>();
    const signerKeys: string[] = [];
    const assertions: string[] = [];
    const sends: { url: string; authorization: string }[] = [];
    const fetch: FcmFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) {
            assertions.push(new URLSearchParams(init.body).get("assertion") ?? "");
            mintStarted.resolve();
            return tokenGate.promise;
        }
        sends.push({ url, authorization: init.headers["Authorization"] ?? "" });
        return { ok: true, status: 200, text: async () => "" };
    };
    const provider = new FcmProvider({
        credentials: () => account,
        fetch,
        sign: (_input, privateKey) => {
            signerKeys.push(privateKey);
            return `signature-${privateKey}`;
        },
        now: () => 0
    });
    const logger = new CapturingLogger();
    const registry = new NotificationRegistry(logger);
    registry.register(provider);
    const delivery = registry.dispatch([fcmDevice], payload);

    try {
        await mintStarted.promise;
        Object.assign(account, {
            projectId: "MUTABLE_PROJECT_B_CANARY",
            clientEmail: "MUTABLE_EMAIL_B_CANARY@example.invalid",
            privateKey: "MUTABLE_KEY_B_CANARY"
        });
        tokenGate.resolve(tokenResponse(tokenA));

        const [result] = await delivery;
        assert.ok(result?.result.ok);
        assert.deepEqual(signerKeys, [original.privateKey], "the JWT was signed from admitted identity A");
        assert.equal(assertions.length, 1);
        assert.match(assertions[0]!, new RegExp(`signature-${original.privateKey}$`));
        assert.deepEqual(sends, [
            {
                url: `https://fcm.googleapis.com/v1/projects/${original.projectId}/messages:send`,
                authorization: `Bearer ${tokenA}`
            }
        ]);

        const retained = JSON.stringify({ result, logs: logger.calls });
        for (const canary of [
            original.projectId,
            original.clientEmail,
            original.privateKey,
            tokenA,
            account.projectId,
            account.clientEmail,
            account.privateKey
        ]) {
            assert.equal(retained.includes(canary), false, `returned result or logs leaked ${canary}`);
        }
    } finally {
        tokenGate.resolve(tokenResponse(tokenA));
        await Promise.allSettled([delivery]);
    }
});

test("FcmProvider late identity-A cleanup cannot delete identity B's pending mint", async () => {
    const accountA: FcmServiceAccount = {
        projectId: "cleanup-a",
        clientEmail: "cleanup-a@example.invalid",
        privateKey: "CLEANUP_KEY_A"
    };
    const accountB: FcmServiceAccount = {
        projectId: "cleanup-b",
        clientEmail: "cleanup-b@example.invalid",
        privateKey: "CLEANUP_KEY_B"
    };
    const gateA = deferred<FcmResponse>();
    const gateB = deferred<FcmResponse>();
    const firstMintStarted = deferred<void>();
    let current = accountA;
    let tokenMints = 0;
    const fetch: FcmFetch = async url => {
        if (!url.includes("oauth2.googleapis.com/token")) {
            return { ok: true, status: 200, text: async () => "" };
        }
        tokenMints += 1;
        if (tokenMints === 1) {
            firstMintStarted.resolve();
            return gateA.promise;
        }
        if (tokenMints === 2) return gateB.promise;
        return tokenResponse("UNEXPECTED_DUPLICATE_B_TOKEN");
    };
    const provider = new FcmProvider({ credentials: () => current, fetch, sign: () => "SIG", now: () => 0 });

    const sendA = provider.send(fcmDevice, payload);
    await firstMintStarted.promise;
    current = accountB;
    const firstSendB = provider.send(fcmDevice, payload);

    try {
        await nextTurn();
        assert.equal(tokenMints, 2);
        gateA.resolve(tokenResponse("TOKEN_A"));
        assert.equal((await sendA).ok, true);

        const secondSendB = provider.send(fcmDevice, payload);
        await nextTurn();
        assert.equal(tokenMints, 2, "a second B caller joins B after A settles instead of minting again");

        gateB.resolve(tokenResponse("TOKEN_B"));
        const results = await Promise.all([firstSendB, secondSendB]);
        assert.ok(results.every(result => result.ok));
    } finally {
        gateA.resolve(tokenResponse("TOKEN_A"));
        gateB.resolve(tokenResponse("TOKEN_B"));
        await Promise.allSettled([sendA, firstSendB]);
    }
});

test("FcmProvider treats project, client email, and private-key changes as distinct cache identities", async () => {
    const base: FcmServiceAccount = {
        projectId: "identity-project",
        clientEmail: "identity@example.invalid",
        privateKey: "IDENTITY_KEY"
    };
    const variants: { label: string; account: FcmServiceAccount }[] = [
        { label: "project", account: { ...base, projectId: "identity-project-rotated" } },
        { label: "client email", account: { ...base, clientEmail: "identity-rotated@example.invalid" } },
        { label: "private key", account: { ...base, privateKey: "IDENTITY_KEY_ROTATED" } }
    ];

    for (const variant of variants) {
        let current = base;
        let tokenMints = 0;
        const fetch: FcmFetch = async url => {
            if (url.includes("oauth2.googleapis.com/token")) {
                tokenMints += 1;
                return tokenResponse(`identity-token-${tokenMints}`);
            }
            return { ok: true, status: 200, text: async () => "" };
        };
        const provider = new FcmProvider({ credentials: () => current, fetch, sign: () => "SIG", now: () => 0 });

        assert.equal((await provider.send(fcmDevice, payload)).ok, true);
        current = variant.account;
        assert.equal((await provider.send(fcmDevice, payload)).ok, true);
        assert.equal(tokenMints, 2, `${variant.label} rotation must not reuse the prior identity's token`);
    }
});

test("FcmProvider isolates a rejected old-identity mint and keeps returned errors and logs secret-free", async () => {
    const privateCanaries = [
        "PRIVATE_PROJECT_A_CANARY",
        "PRIVATE_EMAIL_A_CANARY@example.invalid",
        "PRIVATE_KEY_A_CANARY",
        "PRIVATE_TOKEN_B_CANARY",
        "PRIVATE_OAUTH_FAILURE_CANARY"
    ];
    const accountA: FcmServiceAccount = {
        projectId: privateCanaries[0]!,
        clientEmail: privateCanaries[1]!,
        privateKey: privateCanaries[2]!
    };
    const accountB: FcmServiceAccount = {
        projectId: "safe-project-b",
        clientEmail: "safe-b@example.invalid",
        privateKey: "SAFE_KEY_B"
    };
    const failureGate = deferred<FcmResponse>();
    const firstMintStarted = deferred<void>();
    let current = accountA;
    let tokenMints = 0;
    const fetch: FcmFetch = async url => {
        if (!url.includes("oauth2.googleapis.com/token")) {
            return { ok: true, status: 200, text: async () => "" };
        }
        tokenMints += 1;
        if (tokenMints === 1) {
            firstMintStarted.resolve();
            return failureGate.promise;
        }
        if (tokenMints === 2) return tokenResponse(privateCanaries[3]!);
        return tokenResponse("RECOVERED_A_TOKEN");
    };
    const provider = new FcmProvider({ credentials: () => current, fetch, sign: () => "SIG", now: () => 0 });
    const logger = new CapturingLogger();
    const registry = new NotificationRegistry(logger);
    registry.register(provider);

    const dispatchA = registry.dispatch([fcmDevice], payload);
    await firstMintStarted.promise;
    current = accountB;
    const dispatchB = registry.dispatch([{ ...fcmDevice, id: "device-b", token: "token-b" }], payload);

    try {
        await nextTurn();
        assert.equal(tokenMints, 2, "B does not join A's rejected mint");
        assert.ok(
            (await dispatchB).every(result => result.result.ok),
            "B succeeds independently"
        );

        failureGate.reject(new Error(privateCanaries[4]));
        const [failedA] = await dispatchA;
        assert.ok(failedA && !failedA.result.ok);
        if (!failedA || failedA.result.ok) assert.fail("A must retain an error result");
        assert.equal(failedA.result.error.message, "Google OAuth token request failed; code=NETWORK_ERROR");

        current = accountA;
        assert.equal((await provider.send(fcmDevice, payload)).ok, true, "the rejected identity can retry later");
        assert.equal(tokenMints, 3);

        assertSafeLogCalls(logger, privateCanaries);
        for (const canary of privateCanaries) {
            assert.equal(failedA.result.error.message.includes(canary), false, `returned error leaked ${canary}`);
        }
    } finally {
        failureGate.reject(new Error("fixed cleanup rejection"));
        await Promise.allSettled([dispatchA, dispatchB]);
    }
});

test("FcmProvider.warmUp pre-mints the token so the first send reuses it", async () => {
    const t = fakeTransport();
    const provider = new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 });
    await provider.warmUp();
    assert.equal(t.tokenMints(), 1, "warmUp mints once");
    await provider.send(fcmDevice, payload);
    assert.equal(t.tokenMints(), 1, "the send reused the warmed token (no second mint)");
});

test("FcmProvider stop closes admission synchronously, shares its barrier, and a fresh start reopens it", async () => {
    const calls = {
        credentials: 0,
        payload: 0,
        sign: 0,
        encrypt: 0,
        fetch: 0,
        sleep: 0
    };
    const provider = new FcmProvider({
        credentials: () => {
            calls.credentials += 1;
            return creds();
        },
        fetch: async (url, _init) => {
            calls.fetch += 1;
            return url.includes("oauth2.googleapis.com")
                ? tokenResponse("fresh-token")
                : { ok: true, status: 200, text: async () => "{}" };
        },
        sign: () => {
            calls.sign += 1;
            return "SIG";
        },
        encryptData: () => {
            calls.encrypt += 1;
            return null;
        },
        sleep: async () => {
            calls.sleep += 1;
        },
        now: () => 0
    });
    const hostilePayload = Object.defineProperties(
        {},
        {
            type: { get: () => ((calls.payload += 1), "new-message") },
            data: { get: () => ((calls.payload += 1), { guid: "private" }) },
            priority: { get: () => ((calls.payload += 1), "high") }
        }
    ) as NotificationPayload;

    const firstStop = provider.stop();
    const secondStop = provider.stop();
    assert.equal(firstStop, secondStop, "concurrent stops retain one exact barrier");

    const stoppedSend = await provider.send(fcmDevice, hostilePayload);
    await provider.warmUp();
    await firstStop;
    assert.equal(stoppedSend.ok, false);
    assert.deepEqual(calls, { credentials: 0, payload: 0, sign: 0, encrypt: 0, fetch: 0, sleep: 0 });

    provider.start();
    assert.equal((await provider.send(fcmDevice, payload)).ok, true, "a fresh generation can send");
    assert.deepEqual(calls, { credentials: 1, payload: 0, sign: 1, encrypt: 1, fetch: 2, sleep: 0 });
    await provider.stop();
});

test("FcmProvider bounds stop during an abort-ignoring mint and fences the stale generation", async () => {
    const oldMint = deferred<FcmResponse>();
    const tokenSignals: AbortSignal[] = [];
    const authorization: string[] = [];
    let tokenMints = 0;
    const provider = new FcmProvider({
        credentials: creds,
        sign: () => "SIG",
        now: () => 0,
        stopTimeoutMs: 5,
        fetch: async (url, init) => {
            if (url.includes("oauth2.googleapis.com")) {
                tokenMints += 1;
                tokenSignals.push(init.signal);
                if (tokenMints === 1) return oldMint.promise;
                return tokenResponse(`new-token-${tokenMints}`);
            }
            authorization.push(init.headers.Authorization ?? "");
            return { ok: true, status: 200, text: async () => "{}" };
        }
    });

    const staleSend = provider.send(fcmDevice, payload);
    await waitForNotificationCondition(() => tokenMints === 1, "the stale mint did not start");
    const stopping = provider.stop();
    assert.equal(tokenSignals[0]?.aborted, true, "stop aborts the exact admitted mint");
    await assert.rejects(
        Promise.race([
            stopping,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("FCM stop did not stay bounded")), 100))
        ]),
        error => error instanceof Error && error.message === "FCM provider shutdown did not complete"
    );

    provider.start();
    assert.equal((await provider.send(fcmDevice, payload)).ok, true);
    assert.equal(tokenMints, 2);
    oldMint.resolve(tokenResponse("stale-token"));
    assert.equal((await staleSend).ok, false, "the stopped generation cannot become successful late");
    assert.equal((await provider.send(fcmDevice, payload)).ok, true);
    assert.equal(tokenMints, 2, "the stale token never replaces the fresh generation cache");
    assert.deepEqual(authorization, ["Bearer new-token-2", "Bearer new-token-2"]);
    await provider.stop();
});

test("FcmProvider stop aborts an admitted POST and cannot publish its late success", async () => {
    const post = deferred<FcmResponse>();
    let postSignal: AbortSignal | undefined;
    let postCalls = 0;
    const provider = new FcmProvider({
        credentials: creds,
        sign: () => "SIG",
        now: () => 0,
        stopTimeoutMs: 5,
        fetch: async (url, init) => {
            if (url.includes("oauth2.googleapis.com")) return tokenResponse("post-token");
            postCalls += 1;
            postSignal = init.signal;
            return post.promise;
        }
    });

    const sending = provider.send(fcmDevice, payload);
    await waitForNotificationCondition(() => postCalls === 1, "the FCM POST did not start");
    await assert.rejects(
        provider.stop(),
        error => error instanceof Error && error.message === "FCM provider shutdown did not complete"
    );
    assert.equal(postSignal?.aborted, true);
    post.resolve({ ok: true, status: 200, text: async () => "{}" });
    assert.equal((await sending).ok, false);
    assert.equal(postCalls, 1, "a late success cannot schedule another POST");
});

test(
    "FcmProvider stop cancels retry sleep, observes a late rejection, and never retries",
    { concurrency: false },
    async () => {
        const sleepGate = deferred<void>();
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
        let sleepSignal: AbortSignal | undefined;
        let postCalls = 0;
        const provider = new FcmProvider({
            credentials: creds,
            sign: () => "SIG",
            now: () => 0,
            stopTimeoutMs: 5,
            fetch: async url => {
                if (url.includes("oauth2.googleapis.com")) return tokenResponse("sleep-token");
                postCalls += 1;
                return { ok: false, status: 503, text: async () => "retry" };
            },
            sleep: async (_ms, signal) => {
                sleepSignal = signal;
                return sleepGate.promise;
            }
        });
        process.on("unhandledRejection", onUnhandled);
        try {
            const sending = provider.send(fcmDevice, payload);
            await waitForNotificationCondition(() => sleepSignal !== undefined, "the retry sleep did not start");
            await provider.stop();
            assert.equal(sleepSignal?.aborted, true);
            assert.equal((await sending).ok, false);
            assert.equal(postCalls, 1, "stop prevents a retry after the interrupted sleep");

            sleepGate.reject(new Error("PRIVATE_LATE_FCM_SLEEP_CANARY"));
            await nextTurn();
            await nextTurn();
            assert.deepEqual(unhandled, [], "the abandoned dependency remains rejection-observed");
        } finally {
            process.off("unhandledRejection", onUnhandled);
            sleepGate.resolve(undefined);
            await provider.stop();
        }
    }
);

test("FcmProvider cancels warm-up and a later start cannot reuse its stale token", async () => {
    const warmMint = deferred<FcmResponse>();
    let tokenMints = 0;
    const authorization: string[] = [];
    const provider = new FcmProvider({
        credentials: creds,
        sign: () => "SIG",
        now: () => 0,
        stopTimeoutMs: 5,
        fetch: async (url, init) => {
            if (url.includes("oauth2.googleapis.com")) {
                tokenMints += 1;
                return tokenMints === 1 ? warmMint.promise : tokenResponse("post-restart-token");
            }
            authorization.push(init.headers.Authorization ?? "");
            return { ok: true, status: 200, text: async () => "{}" };
        }
    });

    const warming = provider.warmUp();
    await waitForNotificationCondition(() => tokenMints === 1, "warm-up mint did not start");
    const oldStop = provider.stop();
    provider.start();
    const finalStop = provider.stop();
    assert.notEqual(oldStop, finalStop, "a later stop owns the newly started generation");
    assert.equal(finalStop, provider.stop(), "the final stop remains idempotent");
    await assert.rejects(
        oldStop,
        error => error instanceof Error && error.message === "FCM provider shutdown did not complete"
    );
    await finalStop;

    provider.start();
    warmMint.resolve(tokenResponse("stale-warm-token"));
    await warming;
    assert.equal((await provider.send(fcmDevice, payload)).ok, true);
    assert.equal(tokenMints, 2, "the fresh generation mints instead of accepting stale warm-up state");
    assert.deepEqual(authorization, ["Bearer post-restart-token"]);
    await provider.stop();
});

test("FcmProvider final stop wins a start requested reentrantly by its abort listener", async () => {
    const staleMint = deferred<FcmResponse>();
    let provider!: FcmProvider;
    let credentialReads = 0;
    let tokenMints = 0;
    let postCalls = 0;
    provider = new FcmProvider({
        credentials: () => {
            credentialReads += 1;
            return creds();
        },
        sign: () => "SIG",
        now: () => 0,
        stopTimeoutMs: 5,
        fetch: async (url, init) => {
            if (url.includes("oauth2.googleapis.com")) {
                tokenMints += 1;
                if (tokenMints === 1) {
                    init.signal.addEventListener("abort", () => provider.start(), { once: true });
                    return staleMint.promise;
                }
                return tokenResponse("unexpected-reentrant-token");
            }
            postCalls += 1;
            return { ok: true, status: 200, text: async () => "{}" };
        }
    });

    const staleSend = provider.send(fcmDevice, payload);
    await waitForNotificationCondition(() => tokenMints === 1, "the reentrant-start mint did not begin");
    await assert.rejects(
        provider.stop(),
        error => error instanceof Error && error.message === "FCM provider shutdown did not complete"
    );

    const stoppedSend = await provider.send(fcmDevice, payload);
    assert.equal(stoppedSend.ok, false, "the abort-listener start cannot reopen final stop intent");
    assert.equal(credentialReads, 1, "final stop keeps later admission away from credentials");
    assert.equal(tokenMints, 1, "final stop keeps later admission away from signing and OAuth");
    assert.equal(postCalls, 0);

    staleMint.resolve(tokenResponse("stale-reentrant-token"));
    assert.equal((await staleSend).ok, false);
});

test("NotificationRegistry stops every provider, logs fixed counts, and can restart cleanly", async () => {
    const privateCanary = "PRIVATE_NOTIFICATION_STOP_CANARY_73ad";
    const logger = new CapturingLogger();
    const secondStop = deferred<void>();
    const calls: string[] = [];
    let sends = 0;
    const registry = new NotificationRegistry(logger);
    registry.register({
        name: "fcm",
        start: () => void calls.push("start-fcm"),
        stop: () => {
            calls.push("stop-fcm");
            throw new Error(privateCanary);
        },
        send: async () => {
            sends += 1;
            return ok(undefined);
        }
    });
    registry.register({
        name: "webpush",
        start: () => void calls.push("start-webpush"),
        stop: () => {
            calls.push("stop-webpush");
            return secondStop.promise;
        },
        send: async () => ok(undefined)
    });

    let settled = false;
    const stopping = registry.stop();
    void stopping.then(
        () => {
            settled = true;
        },
        () => {
            settled = true;
        }
    );
    assert.deepEqual(calls, ["stop-fcm", "stop-webpush"], "both stop boundaries begin promptly");
    await nextTurn();
    assert.equal(settled, false, "registry waits for the delayed provider after another fails");
    const [closed] = await registry.dispatch([fcmDevice], payload);
    assert.equal(closed?.result.ok, false);
    assert.equal(sends, 0, "closed registry admission reaches no provider");

    secondStop.resolve(undefined);
    await assert.rejects(
        stopping,
        error => error instanceof Error && error.message === "push provider shutdown did not complete"
    );
    assert.deepEqual(logger.calls, [
        { level: "warn", args: ["push provider stop incomplete; failedCount=1; providerCount=2"] }
    ]);
    assert.equal(JSON.stringify(logger.calls).includes(privateCanary), false);

    registry.start();
    assert.deepEqual(calls, ["stop-fcm", "stop-webpush", "start-fcm", "start-webpush"]);
    assert.equal((await registry.dispatch([fcmDevice], payload))[0]?.result.ok, true);
    assert.equal(sends, 1);
});

test("NotificationRegistry stop owns an admitted duplicate prune and fences later rows", async () => {
    const firstPrune = deferred<void>();
    const deadError = new PushHttpError("dead registration", 404);
    const events: string[] = [];
    const pruneStarts: string[] = [];
    const mutations: string[] = [];
    const duplicates: FcmDevice[] = [
        { ...fcmDevice, id: "dead-row-1", token: "shared-dead-token" },
        { ...fcmDevice, id: "dead-row-2", token: "shared-dead-token", createdAt: 1 }
    ];
    const registry = new NotificationRegistry(silent, {
        onDeadDevice: async device => {
            pruneStarts.push(device.id);
            if (device.id === "dead-row-1") await firstPrune.promise;
            mutations.push(device.id);
            events.push(`mutated:${device.id}`);
        }
    });
    registry.register({ name: "fcm", send: async () => err(deadError) });

    const dispatching = registry.dispatch(duplicates, payload);
    await waitForNotificationCondition(() => pruneStarts.length === 1, "the first dead-row prune did not begin");

    let stopSettled = false;
    const stopBarrier = registry.stop();
    const repeatedStop = registry.stop();
    assert.equal(repeatedStop, stopBarrier, "all stop callers share the exact continuation barrier");
    const stopping = stopBarrier.then(() => {
        stopSettled = true;
        events.push("stop-settled");
    });
    await nextTurn();
    const settledBeforeRelease = stopSettled;
    assert.deepEqual(pruneStarts, ["dead-row-1"], "stop prevents admission of the second row prune");

    firstPrune.resolve(undefined);
    await Promise.all([stopping, dispatching]);

    assert.equal(settledBeforeRelease, false, "stop remains pending while the admitted prune can still mutate");
    assert.deepEqual(pruneStarts, ["dead-row-1"], "a stale generation never starts another row prune");
    assert.deepEqual(mutations, ["dead-row-1"]);
    assert.deepEqual(events, ["mutated:dead-row-1", "stop-settled"], "stop owns the final admitted mutation");
    await nextTurn();
    assert.deepEqual(mutations, ["dead-row-1"], "no registry-owned mutation runs after stop settles");
});

test(
    "NotificationRegistry bounds and observes a stalled prune without starting its duplicate",
    { concurrency: false },
    async () => {
        const privateCanary = "PRIVATE_LATE_REGISTRY_PRUNE_6d91";
        const firstPrune = deferred<void>();
        const logger = new CapturingLogger();
        const pruneStarts: string[] = [];
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
        const duplicates: FcmDevice[] = [
            { ...fcmDevice, id: "stalled-dead-row-1", token: "stalled-shared-token" },
            { ...fcmDevice, id: "stalled-dead-row-2", token: "stalled-shared-token", createdAt: 1 }
        ];
        const registry = new NotificationRegistry(logger, {
            stopTimeoutMs: 5,
            onDeadDevice: async device => {
                pruneStarts.push(device.id);
                if (device.id === "stalled-dead-row-1") await firstPrune.promise;
            }
        });
        registry.register({
            name: "fcm",
            send: async () => err(new PushHttpError(`dead ${privateCanary}`, 404))
        });

        process.on("unhandledRejection", onUnhandled);
        try {
            const dispatching = registry.dispatch(duplicates, payload);
            await waitForNotificationCondition(
                () => pruneStarts.length === 1,
                "the stalled dead-row prune did not begin"
            );
            await assert.rejects(
                Promise.race([
                    registry.stop(),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error("registry stop did not stay bounded")), 100)
                    )
                ]),
                error => error instanceof Error && error.message === "push registry shutdown did not complete"
            );
            assert.deepEqual(pruneStarts, ["stalled-dead-row-1"]);

            firstPrune.reject(new Error(privateCanary));
            await dispatching;
            await nextTurn();
            await nextTurn();

            assert.deepEqual(pruneStarts, ["stalled-dead-row-1"], "late settlement cannot start the duplicate prune");
            assert.deepEqual(unhandled, [], "the bounded drain keeps the late rejection observed");
            const logs = assertSafeLogCalls(logger, [privateCanary]);
            assert.equal(
                logs.includes("push registry stop drain incomplete; providerCount=1; continuationCount=1"),
                true,
                "a bounded drain reports only fixed counts"
            );
        } finally {
            process.off("unhandledRejection", onUnhandled);
            firstPrune.resolve(undefined);
        }
    }
);

test("NotificationRegistry final stop wins reentrant provider lifecycle calls", async () => {
    let registry!: NotificationRegistry;
    let reentrantStop: Promise<void> | undefined;
    let providerStarts = 0;
    let sends = 0;
    registry = new NotificationRegistry(silent);
    registry.register({
        name: "fcm",
        start: () => {
            providerStarts += 1;
        },
        stop: () => {
            reentrantStop = registry.stop();
            registry.start();
        },
        send: async () => {
            sends += 1;
            return ok(undefined);
        }
    });

    const outerStop = registry.stop();
    assert.equal(reentrantStop, outerStop, "provider reentry receives the already-published stop barrier");
    await outerStop;

    assert.equal(providerStarts, 0, "start cannot reopen admission from inside the synchronous stop boundary");
    const [stopped] = await registry.dispatch([fcmDevice], payload);
    assert.equal(stopped?.result.ok, false, "the outer stop leaves registry admission closed");
    assert.equal(sends, 0, "a reentrant start never reaches provider delivery");
});

test("NotificationRegistry reentrant stop halts the remaining provider start loop", async () => {
    let registry!: NotificationRegistry;
    let reentrantStop: Promise<void> | undefined;
    let firstStarts = 0;
    let firstStops = 0;
    let secondStarts = 0;
    let secondStops = 0;
    let secondResourceOpen = false;
    let sends = 0;
    registry = new NotificationRegistry(silent);
    registry.register({
        name: "fcm",
        start: () => {
            firstStarts += 1;
            reentrantStop = registry.stop();
        },
        stop: () => {
            firstStops += 1;
        },
        send: async () => {
            sends += 1;
            return ok(undefined);
        }
    });
    registry.register({
        name: "webpush",
        start: () => {
            secondStarts += 1;
            secondResourceOpen = true;
        },
        stop: () => {
            secondStops += 1;
            secondResourceOpen = false;
        },
        send: async () => ok(undefined)
    });

    await registry.stop();
    assert.deepEqual([firstStops, secondStops], [1, 1], "the setup stop closes both providers");

    registry.start();
    assert.ok(reentrantStop, "the first provider start synchronously requests the final stop");
    assert.equal(registry.stop(), reentrantStop, "later stop callers share the reentrant stop barrier");
    await reentrantStop;

    assert.equal(firstStarts, 1, "the admitted first provider starts once before requesting stop");
    assert.equal(secondStarts, 0, "the stale start loop never admits the later provider");
    assert.equal(secondResourceOpen, false, "no later provider resource survives the reentrant stop");
    assert.deepEqual([firstStops, secondStops], [2, 2], "the reentrant stop attempts every provider boundary");
    const [stopped] = await registry.dispatch([fcmDevice], payload);
    assert.equal(stopped?.result.ok, false, "the final stop leaves registry admission closed");
    assert.equal(sends, 0);
});

test("parseServiceAccount admits only own data-backed credential fields without invoking hostile objects", () => {
    const expected = {
        projectId: ACCOUNT.project_id,
        clientEmail: ACCOUNT.client_email,
        privateKey: ACCOUNT.private_key
    };
    assert.deepEqual(parseServiceAccount(JSON.stringify(ACCOUNT)), expected);
    assert.deepEqual(parseServiceAccount(ACCOUNT), expected);
    assert.deepEqual(
        parseServiceAccount({
            projectId: "camel-project",
            clientEmail: "camel@example.test",
            privateKey: "CAMEL-PEM"
        }),
        {
            projectId: "camel-project",
            clientEmail: "camel@example.test",
            privateKey: "CAMEL-PEM"
        }
    );
    assert.deepEqual(
        parseServiceAccount({
            project_id: "snake-wins",
            projectId: "camel-loses",
            client_email: "snake@example.test",
            clientEmail: "camel@example.test",
            private_key: "SNAKE-PEM",
            privateKey: "CAMEL-PEM"
        }),
        {
            projectId: "snake-wins",
            clientEmail: "snake@example.test",
            privateKey: "SNAKE-PEM"
        }
    );
    assert.deepEqual(
        parseServiceAccount({
            project_id: null,
            projectId: "nullish-fallback",
            client_email: undefined,
            clientEmail: "fallback@example.test",
            private_key: null,
            privateKey: "FALLBACK-PEM"
        }),
        {
            projectId: "nullish-fallback",
            clientEmail: "fallback@example.test",
            privateKey: "FALLBACK-PEM"
        }
    );
    assert.equal(
        parseServiceAccount({
            project_id: 7,
            projectId: "must-not-override-malformed-canonical",
            client_email: ACCOUNT.client_email,
            private_key: ACCOUNT.private_key
        }),
        null
    );
    assert.deepEqual(parseServiceAccount(Object.assign(Object.create(null), ACCOUNT)), expected);

    assert.equal(parseServiceAccount(null), null);
    assert.equal(parseServiceAccount(""), null);
    assert.equal(parseServiceAccount("{not json"), null);
    assert.equal(parseServiceAccount("[]"), null);
    assert.equal(parseServiceAccount({ project_id: "p" }), null); // missing fields

    let accessorReads = 0;
    const accessorCredentials = {
        projectId: "must-not-bypass-accessor",
        client_email: ACCOUNT.client_email,
        private_key: ACCOUNT.private_key
    } as Record<string, unknown>;
    Object.defineProperty(accessorCredentials, "project_id", {
        enumerable: true,
        get() {
            accessorReads += 1;
            throw new Error("credential getter must not run");
        }
    });
    assert.equal(parseServiceAccount(accessorCredentials), null);
    assert.equal(accessorReads, 0);

    const inheritedCredentials = Object.create(ACCOUNT) as Record<string, unknown>;
    assert.equal(parseServiceAccount(inheritedCredentials), null);
    class ServiceAccountInstance {
        project_id = ACCOUNT.project_id;
        client_email = ACCOUNT.client_email;
        private_key = ACCOUNT.private_key;
    }
    assert.equal(parseServiceAccount(new ServiceAccountInstance()), null);

    let proxyTraps = 0;
    const hostileProxy = new Proxy(
        { ...ACCOUNT },
        {
            get() {
                proxyTraps += 1;
                throw new Error("proxy get trap must not run");
            },
            getPrototypeOf() {
                proxyTraps += 1;
                throw new Error("proxy prototype trap must not run");
            },
            getOwnPropertyDescriptor() {
                proxyTraps += 1;
                throw new Error("proxy descriptor trap must not run");
            }
        }
    );
    assert.equal(parseServiceAccount(hostileProxy), null);
    assert.equal(proxyTraps, 0);

    const revoked = Proxy.revocable({ ...ACCOUNT }, {});
    revoked.revoke();
    assert.equal(parseServiceAccount(revoked.proxy), null, "a revoked Proxy fails closed without throwing");

    let unrelatedReads = 0;
    const additiveCredentials = { ...ACCOUNT } as Record<string, unknown>;
    Object.defineProperty(additiveCredentials, "unrelated_private_value", {
        enumerable: true,
        get() {
            unrelatedReads += 1;
            throw new Error("unrelated getter must not run");
        }
    });
    assert.deepEqual(parseServiceAccount(additiveCredentials), expected);
    assert.equal(unrelatedReads, 0);
});

test("registry routes each device to its provider; unknown provider is reported, not thrown", async () => {
    const t = fakeTransport();
    const registry = new NotificationRegistry(silent);
    registry.register(new FcmProvider({ credentials: creds, fetch: t.fetch, sign: () => "SIG", now: () => 0 }));

    const devices: Device[] = [
        fcmDevice,
        // webpush isn't registered in this test, so device b can't be delivered
        {
            id: "b",
            name: "b",
            provider: "webpush",
            subscription: { endpoint: "https://b", keys: { p256dh: "x", auth: "y" } },
            createdAt: 0
        }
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

test("dispatch keeps first-target order across successful FCM and Web Push duplicate groups", async () => {
    const logger = new CapturingLogger();
    const sent: string[] = [];
    const registry = new NotificationRegistry(logger);
    registry.register({
        name: "fcm",
        send: async (device: FcmDevice) => {
            sent.push(`fcm:${device.id}`);
            return ok(undefined);
        }
    });
    registry.register({
        name: "webpush",
        send: async (device: WebPushDevice) => {
            sent.push(`webpush:${device.id}`);
            return ok(undefined);
        }
    });

    const devices: Device[] = [
        { id: "fcm-a", name: "F A", provider: "fcm", token: "token-a", createdAt: 0 },
        {
            id: "web-a",
            name: "W A",
            provider: "webpush",
            subscription: { endpoint: "https://push.example/a", keys: { p256dh: "p-a", auth: "a-a" } },
            createdAt: 0
        },
        { id: "fcm-a-duplicate", name: "F A duplicate", provider: "fcm", token: "token-a", createdAt: 1 },
        { id: "fcm-b", name: "F B", provider: "fcm", token: "token-b", createdAt: 2 },
        {
            id: "web-a-duplicate",
            name: "W A duplicate",
            provider: "webpush",
            subscription: { endpoint: "https://push.example/a", keys: { p256dh: "p-new", auth: "a-new" } },
            createdAt: 3
        }
    ];

    const results = await registry.dispatch(devices, payload);

    assert.deepEqual(
        results.map(result => result.device.id),
        ["fcm-a", "web-a", "fcm-b"],
        "one result per target retains the first target's input position"
    );
    assert.deepEqual(sent, ["fcm:fcm-a", "webpush:web-a", "fcm:fcm-b"], "each target is sent once");
    assert.ok(
        results.every(result => result.result.ok),
        "grouping preserves successful results"
    );
    assert.deepEqual(logger.calls, [], "successful delivery does not log target identifiers or subscription data");
});

test("dispatch prunes a DEAD FCM target (404), but keeps every duplicate after a transient failure (500)", async () => {
    // 404 UNREGISTERED → the token is gone → prune it.
    const dead = fakeTransport(404);
    const pruned: string[] = [];
    const reg404 = new NotificationRegistry(silent, { onDeadDevice: d => void pruned.push(d.id) });
    reg404.register(new FcmProvider({ credentials: creds, fetch: dead.fetch, sign: () => "SIG", now: () => 0 }));
    const r = await reg404.dispatch([fcmDevice], payload);
    assert.equal(r[0]!.result.ok, false);
    assert.deepEqual(pruned, ["d1"], "a 404 token is pruned");

    // 500 is transient — pruning here would silently kill a LIVE device, so it must not happen.
    const wronglyPruned: string[] = [];
    let transientSends = 0;
    const reg500 = new NotificationRegistry(silent, { onDeadDevice: d => void wronglyPruned.push(d.id) });
    reg500.register({
        name: "fcm",
        send: async () => {
            transientSends++;
            return err(new PushHttpError("temporary provider outage", 500));
        }
    });
    const transientDuplicates: FcmDevice[] = [
        { id: "transient-1", name: "Phone", provider: "fcm", token: "live-token", createdAt: 0 },
        { id: "transient-2", name: "Phone", provider: "fcm", token: "live-token", createdAt: 1 },
        { id: "transient-3", name: "Phone", provider: "fcm", token: "live-token", createdAt: 2 }
    ];
    const transientResults = await reg500.dispatch(transientDuplicates, payload);
    assert.equal(transientSends, 1, "duplicate registrations still produce one provider send");
    assert.equal(transientResults.length, 1, "duplicates still produce one DeliveryResult");
    assert.deepEqual(wronglyPruned, [], "a 5xx failure must NOT prune the device");
});

test("an unsupported provider returns its detailed error without leaking device or endpoint data", async () => {
    const privateCanary = "PRIVATE_NOTIFICATION_UNSUPPORTED_67b2";
    const logger = new CapturingLogger();
    const registry = new NotificationRegistry(logger);
    const privateEndpoint = `https://push.invalid/${privateCanary}`;
    const unsupportedDevice = {
        id: `id-${privateCanary}`,
        name: `name-${privateCanary}`,
        provider: `provider-${privateCanary}`,
        subscription: { endpoint: privateEndpoint, keys: { p256dh: privateCanary, auth: privateCanary } },
        createdAt: 0
    } as unknown as Device;
    const privatePayload: NotificationPayload = {
        type: `type-${privateCanary}`,
        data: { message: privateCanary, recipient: privateCanary },
        priority: "high"
    };

    const [delivery] = await registry.dispatch([unsupportedDevice], privatePayload);
    assert.ok(delivery && !delivery.result.ok);
    if (delivery.result.ok) assert.fail("unsupported provider must return an error result");
    assert.match(delivery.result.error.message, new RegExp(privateCanary), "the caller-facing error stays detailed");

    const logs = assertSafeLogCalls(logger, [privateCanary, privateEndpoint]);
    assert.equal(logger.calls.length, 1);
    assert.equal(logger.calls[0]!.level, "warn");
    assert.equal(logs, "push delivery unavailable; provider=unsupported target_state=live");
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
    const privateCanary = "PRIVATE_NOTIFICATION_DELIVERY_d391";
    const privatePayload: NotificationPayload = {
        type: `type-${privateCanary}`,
        data: { message: privateCanary, recipient: privateCanary },
        priority: "high"
    };

    // A 500 is a REAL outage signal (bad config / Google down) → must be visible at warn.
    const transientLogger = new CapturingLogger();
    const transientDevice: FcmDevice = {
        id: `id-${privateCanary}`,
        name: `name-${privateCanary}`,
        provider: "fcm",
        token: `token-${privateCanary}`,
        createdAt: 0
    };
    const transientError = Object.assign(new PushHttpError(`provider error ${privateCanary}`, 500), {
        endpoint: `https://fcm.invalid/${privateCanary}`
    });
    const reg = new NotificationRegistry(transientLogger);
    reg.register({
        name: "fcm",
        send: async (device, sentPayload) => {
            assert.equal(device, transientDevice);
            assert.equal(sentPayload, privatePayload);
            return err(transientError);
        }
    });
    const [transientResult] = await reg.dispatch([transientDevice], privatePayload);
    assert.ok(transientResult && !transientResult.result.ok);
    if (transientResult.result.ok) assert.fail("transient failure must remain an error result");
    assert.equal(transientResult.result.error, transientError, "the provider error is returned unchanged");
    const transientLogs = assertSafeLogCalls(transientLogger, [
        privateCanary,
        transientDevice.id,
        transientDevice.name,
        transientDevice.token,
        transientError.message,
        transientError.endpoint
    ]);
    const warned = transientLogger.calls.filter(call => call.level === "warn");
    assert.equal(warned.length, 1, "a transient/config delivery failure must warn");
    assert.equal(transientLogs, "push delivery failed; provider=fcm target_state=live; status=500");

    // A 404 is an expected dead token — noisy at warn, and the prune already handles it.
    const deadLogger = new CapturingLogger();
    const deadDevice: WebPushDevice = {
        id: `web-id-${privateCanary}`,
        name: `web-name-${privateCanary}`,
        provider: "webpush",
        subscription: {
            endpoint: `https://push.invalid/${privateCanary}`,
            keys: { p256dh: privateCanary, auth: privateCanary }
        },
        createdAt: 0
    };
    const deadError = new PushHttpError(`gone ${privateCanary}`, 410);
    const pruned: Device[] = [];
    const regDead = new NotificationRegistry(deadLogger, { onDeadDevice: device => void pruned.push(device) });
    regDead.register({ name: "webpush", send: async () => err(deadError) });
    const [deadResult] = await regDead.dispatch([deadDevice], privatePayload);
    assert.ok(deadResult && !deadResult.result.ok);
    if (deadResult.result.ok) assert.fail("dead-target failure must remain an error result");
    assert.equal(deadResult.result.error, deadError, "the dead-target provider error is returned unchanged");
    assert.deepEqual(pruned, [deadDevice], "the exact dead target is still pruned");
    const deadLogs = assertSafeLogCalls(deadLogger, [
        privateCanary,
        deadDevice.id,
        deadDevice.name,
        deadDevice.subscription.endpoint,
        deadError.message
    ]);
    assert.equal(deadLogger.calls.filter(call => call.level === "warn").length, 0, "a dead target must not warn");
    assert.deepEqual(
        deadLogger.calls.map(call => call.level),
        ["debug", "info"],
        "dead delivery stays debug and prune start stays info"
    );
    assert.deepEqual(deadLogs.split("\n"), [
        "push delivery failed; provider=webpush target_state=dead; status=410",
        "push dead target prune started; provider=webpush target_state=dead; status=410"
    ]);
});

test("dispatch prunes a DEAD Web Push subscription (410 Gone) end to end", async () => {
    const pruned: string[] = [];
    const reg = new NotificationRegistry(silent, { onDeadDevice: d => void pruned.push(d.id) });
    // A Web Push transport reporting the subscription is Gone (the sender throws PushHttpError(410)).
    reg.register(
        new WebPushProvider(async () => {
            throw new PushHttpError("Web Push send failed: HTTP 410: gone", 410);
        })
    );
    const wpDevice: Device = {
        id: "w1",
        name: "Browser",
        provider: "webpush",
        subscription: { endpoint: "https://push.example/x", keys: { p256dh: "p", auth: "a" } },
        createdAt: 0
    };
    const r = await reg.dispatch([wpDevice], payload);
    assert.equal(r[0]!.result.ok, false);
    assert.deepEqual(pruned, ["w1"], "a 410 Gone subscription is pruned");
});

test("one dead FCM send removes all three snapshotted duplicate rows from the real store", async () => {
    // Exercises the backend's atomic target-conditional cleanup for every captured duplicate.
    const store = new InMemoryConfigStore();
    const duplicates: FcmDevice[] = [
        fcmDevice,
        { ...fcmDevice, id: "d2", createdAt: 1 },
        { ...fcmDevice, id: "d3", createdAt: 2 }
    ];
    for (const device of duplicates) await store.upsertDevice(device);
    assert.equal((await store.listDevices()).length, 3);

    const dead = fakeTransport(404);
    const reg = new NotificationRegistry(silent, {
        onDeadDevice: async device => {
            await store.removeDeviceIfDeliveryTargetMatches(device);
        }
    });
    reg.register(new FcmProvider({ credentials: creds, fetch: dead.fetch, sign: () => "SIG", now: () => 0 }));
    const results = await reg.dispatch(await store.listDevices(), payload);

    assert.equal(results.length, 1, "three rows for one target produce one DeliveryResult");
    assert.equal(dead.calls.filter(call => call.url.includes(":send")).length, 1, "the target is contacted once");
    assert.deepEqual(await store.listDevices(), [], "every snapshotted row for the dead target was removed");
});

type PruningStoreKind = "memory" | "sqlite" | "vaulted-memory" | "vaulted-sqlite";
const PRUNING_STORE_KINDS: readonly PruningStoreKind[] = ["memory", "sqlite", "vaulted-memory", "vaulted-sqlite"];

async function withPruningStore(kind: PruningStoreKind, run: (store: ConfigStore) => Promise<void>): Promise<void> {
    const dir = kind.endsWith("sqlite") ? mkdtempSync(join(tmpdir(), "gator-notification-prune-")) : undefined;
    const database = dir === undefined ? undefined : new TestApplicationDatabase(join(dir, "config.db"));
    try {
        const inner = database === undefined ? new InMemoryConfigStore() : new DrizzleConfigStore(database.connection);
        const store = kind.startsWith("vaulted-")
            ? await VaultedConfigStore.create(inner, new InMemorySecretStore(), silent)
            : inner;
        await run(store);
    } finally {
        database?.close();
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
}

function pruningWebPushDevice(): WebPushDevice {
    const ecdh = createECDH("prime256v1");
    return {
        id: "webpush-device",
        name: "Browser",
        provider: "webpush",
        createdAt: 1,
        subscription: {
            endpoint: "https://push.example/synthetic-subscription",
            keys: { p256dh: ecdh.generateKeys().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") }
        }
    };
}

for (const kind of PRUNING_STORE_KINDS) {
    for (const duplicate of [false, true]) {
        test(`late FCM failure preserves a refreshed delivery target; store=${kind}; duplicate=${duplicate}`, async () => {
            await withPruningStore(kind, async store => {
                const config = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
                await store.setConfig({ notifications: config });
                await store.upsertDevice(fcmDevice);
                if (duplicate) await store.upsertDevice({ ...fcmDevice, id: "unchanged-duplicate" });
                const admitted = deferred<void>();
                const release = deferred<void>();
                let sends = 0;
                const notifications = composeNotifications({
                    configStore: store,
                    configService: {} as ConfigService,
                    initialConfig: config,
                    redirectUri: "http://127.0.0.1/unused-callback",
                    emitToDashboard: () => {},
                    emitConfig: () => {},
                    logger: silent,
                    fcmSign: () => "SIG",
                    fcmFetch: async url => {
                        if (url === "https://oauth2.googleapis.com/token") return tokenResponse("synthetic-access");
                        assert.equal(url, "https://fcm.googleapis.com/v1/projects/proj-1/messages:send");
                        sends++;
                        admitted.resolve();
                        await release.promise;
                        return { ok: false, status: 404, text: async () => assert.fail("error bodies stay unread") };
                    }
                });
                const pending = notifications.pushMessage("new-message", { guid: "synthetic-guid" });
                try {
                    await admitted.promise;
                    await store.upsertDevice({ ...fcmDevice, token: "refreshed-target", lastActiveAt: 2 });
                    release.resolve();
                    await pending;
                    assert.equal(sends, 1, "duplicates share the captured old-target send");
                    const rows = await store.listDevices();
                    assert.equal(rows.length, 1, "the refreshed target must survive the old target's failure");
                    assert.equal(rows[0]?.id, fcmDevice.id, "unchanged dead duplicates are still removed");
                    assert.equal((rows[0] as FcmDevice).token, "refreshed-target");
                } finally {
                    release.resolve();
                    await pending.catch(() => {});
                    await notifications.services.warmup.stop?.();
                    await notifications.services.webPushTransport.stop?.();
                }
            });
        });
    }

    test(`conditional delivery cleanup preserves changed targets and removes unchanged targets; store=${kind}`, async () => {
        await withPruningStore(kind, async store => {
            assert.equal(
                await store.removeDeviceIfDeliveryTargetMatches(fcmDevice),
                false,
                "missing rows are unchanged"
            );
            await store.upsertDevice(fcmDevice);
            assert.equal(await store.removeDeviceIfDeliveryTargetMatches({ ...fcmDevice, id: "other" }), false);
            assert.equal(await store.removeDeviceIfDeliveryTargetMatches({ ...fcmDevice, token: "old-token" }), false);
            assert.equal((await store.listDevices()).length, 1);

            const webpush = { ...pruningWebPushDevice(), id: fcmDevice.id };
            await store.upsertDevice(webpush);
            assert.equal(
                await store.removeDeviceIfDeliveryTargetMatches(fcmDevice),
                false,
                "a changed provider survives"
            );
            assert.equal(await store.removeDeviceIfDeliveryTargetMatches(webpush), true);

            for (const replacement of [
                { ...webpush, subscription: { ...webpush.subscription, endpoint: "https://push.example/refreshed" } },
                {
                    ...webpush,
                    subscription: {
                        ...webpush.subscription,
                        keys: { ...webpush.subscription.keys, auth: Buffer.alloc(16, 2).toString("base64url") }
                    }
                },
                {
                    ...webpush,
                    subscription: {
                        ...webpush.subscription,
                        keys: { ...webpush.subscription.keys, p256dh: pruningWebPushDevice().subscription.keys.p256dh }
                    }
                }
            ]) {
                await store.upsertDevice(replacement);
                assert.equal(
                    await store.removeDeviceIfDeliveryTargetMatches(webpush),
                    false,
                    "a renewed subscription survives"
                );
                assert.equal(await store.removeDeviceIfDeliveryTargetMatches(replacement), true);
            }

            await store.upsertDevice({ ...fcmDevice, name: "Renamed", lastActiveAt: 99, pushEncryptionKeyVersion: 2 });
            assert.equal(
                await store.removeDeviceIfDeliveryTargetMatches(fcmDevice),
                true,
                "name, activity and payload-encryption metadata do not revive the same dead delivery target"
            );
            assert.equal(await store.removeDeviceIfDeliveryTargetMatches(fcmDevice), false, "cleanup is idempotent");

            await store.upsertDevice({ ...fcmDevice, token: "fresh-token" });
            await store.removeDevice(fcmDevice.id);
            assert.equal((await store.listDevices()).length, 0, "explicit removal remains unconditional");
        });
    });
}

test("conditional delivery cleanup preserves malformed SQLite registrations without reading unbounded data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gator-notification-prune-malformed-"));
    const database = new TestApplicationDatabase(join(dir, "config.db"));
    try {
        const store = new DrizzleConfigStore(database.connection);
        for (const registration of [
            "{invalid",
            '{"token":7}',
            '{"token":""}',
            " ".repeat(33 * 1024),
            Buffer.from("bad")
        ]) {
            await store.upsertDevice(fcmDevice);
            database.connection.sqlite
                .prepare("UPDATE devices SET registration = ? WHERE id = ?")
                .run(registration, fcmDevice.id);
            assert.equal(await store.removeDeviceIfDeliveryTargetMatches(fcmDevice), false);
            assert.equal(
                (database.connection.sqlite.prepare("SELECT COUNT(*) AS count FROM devices").get() as { count: number })
                    .count,
                1
            );
        }
    } finally {
        database.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("vaulted conditional cleanup does not open encrypted payload keys", async () => {
    const inner = new InMemoryConfigStore();
    const store = await VaultedConfigStore.create(inner, new InMemorySecretStore(), silent);
    const encryptedDevice = { ...fcmDevice, pushEncryptionKey: Buffer.alloc(32, 4).toString("base64url") };
    await store.upsertDevice(encryptedDevice);
    const [before] = await inner.listPersistedDevices();
    assert.equal(typeof before?.pushEncryptionKeyEnvelope, "string");
    const readPersisted = inner.listPersistedDevices.bind(inner);
    inner.listPersistedDevices = () => assert.fail("conditional cleanup must not read encrypted payload keys");
    try {
        assert.equal(await store.removeDeviceIfDeliveryTargetMatches({ ...fcmDevice, token: "stale-target" }), false);
        assert.equal((await readPersisted())[0]?.pushEncryptionKeyEnvelope, before?.pushEncryptionKeyEnvelope);
        assert.equal(await store.removeDeviceIfDeliveryTargetMatches(fcmDevice), true);
        assert.deepEqual(await readPersisted(), [], "the matched row and its envelope are removed together");
    } finally {
        inner.listPersistedDevices = readPersisted;
    }
});

test("one duplicate prune rejection does not block the remaining duplicates or another dead target", async () => {
    const privateCanary = "PRIVATE_NOTIFICATION_PRUNE_FAILURE_a650";
    const logger = new CapturingLogger();
    const deadError = new PushHttpError(`dead provider response ${privateCanary}`, 404);
    const pruneError = Object.assign(new Error(`device store path /private/${privateCanary}`), {
        code: "EACCES",
        endpoint: `https://store.invalid/${privateCanary}`
    });
    const attempted: Device[] = [];
    const removed: Device[] = [];
    const failedId = `id-1-${privateCanary}`;
    // Production cleanup is asynchronous, so reject one duplicate only.
    const reg = new NotificationRegistry(logger, {
        onDeadDevice: device => {
            attempted.push(device);
            if (device.id === failedId) return Promise.reject(pruneError);
            removed.push(device);
            return Promise.resolve();
        }
    });
    const sent: Device[] = [];
    reg.register({
        name: "fcm",
        send: async (device: FcmDevice) => {
            sent.push(device);
            return err(deadError);
        }
    });
    const devices: FcmDevice[] = [
        {
            id: failedId,
            name: `name-1-${privateCanary}`,
            provider: "fcm",
            token: `shared-${privateCanary}`,
            createdAt: 0
        },
        {
            id: `id-2-${privateCanary}`,
            name: `name-2-${privateCanary}`,
            provider: "fcm",
            token: `shared-${privateCanary}`,
            createdAt: 1
        },
        {
            id: `id-3-${privateCanary}`,
            name: `name-3-${privateCanary}`,
            provider: "fcm",
            token: `shared-${privateCanary}`,
            createdAt: 2
        },
        {
            id: `id-other-${privateCanary}`,
            name: `name-other-${privateCanary}`,
            provider: "fcm",
            token: `other-${privateCanary}`,
            createdAt: 3
        }
    ];
    const privatePayload: NotificationPayload = {
        type: `type-${privateCanary}`,
        data: { message: privateCanary, recipient: privateCanary },
        priority: "high"
    };
    const results = await reg.dispatch(devices, privatePayload);
    assert.equal(results.length, 2, "both targets still get a DeliveryResult despite one rejecting row cleanup");
    assert.ok(results.every(r => !r.result.ok));
    assert.ok(
        results.every(r => !r.result.ok && r.result.error === deadError),
        "provider errors are returned unchanged"
    );
    assert.deepEqual(sent, [devices[0], devices[3]], "the duplicate group and independent target are each sent once");
    assert.deepEqual(
        attempted.map(device => device.id).sort(),
        devices.map(device => device.id).sort(),
        "every snapshotted row reaches cleanup"
    );
    assert.deepEqual(
        removed.map(device => device.id).sort(),
        devices
            .slice(1)
            .map(device => device.id)
            .sort(),
        "one rejection does not block later duplicate rows or the independent target"
    );

    const logs = assertSafeLogCalls(logger, [
        privateCanary,
        deadError.message,
        pruneError.message,
        pruneError.endpoint,
        ...devices.flatMap(device => [device.id, device.name, device.token])
    ]);
    assert.equal(
        logger.calls.filter(call => call.level === "debug").length,
        2,
        "each dead target delivery stays debug"
    );
    assert.equal(logger.calls.filter(call => call.level === "info").length, 2, "each target prune starts once");
    assert.equal(logger.calls.filter(call => call.level === "warn").length, 1, "only the rejected row cleanup warns");
    assert.equal((logs.match(/provider=fcm target_state=dead; status=404/g) ?? []).length, 4);
    assert.equal((logs.match(/provider=fcm target_state=dead; code=EACCES/g) ?? []).length, 1);
});

test("V3 fanout binds one logical occurrence, suppresses unmanaged rows, and rejects new-server", async () => {
    const installationId = "10000000-0000-4000-8000-000000000001";
    const occurrenceId = "20000000-0000-4000-8000-000000000002";
    const deviceOne = "30000000-0000-4000-8000-000000000003";
    const deviceTwo = "40000000-0000-4000-8000-000000000004";
    const unmanagedV3 = "50000000-0000-4000-8000-000000000005";
    const unmanagedV2 = "60000000-0000-4000-8000-000000000006";
    const principalOne = "70000000-0000-4000-8000-000000000007";
    const principalTwo = "80000000-0000-4000-8000-000000000008";
    const keyOne = Buffer.alloc(32, 0x44).toString("base64url");
    const keyTwo = Buffer.alloc(32, 0x55).toString("base64url");
    const unmanagedKey = Buffer.alloc(32, 0x66).toString("base64url");
    const rotatedKeyOne = Buffer.alloc(32, 0x77).toString("base64url");
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({
        fcm: { enabled: true, serviceAccount: ACCOUNT }
    });
    await store.setConfig({ notifications: notificationsConfig });
    for (const [id, token, type, pushEncryptionKey] of [
        [deviceOne, "v3-token-one", FCM_PUSH_ENCRYPTION_TYPE_V3, keyOne],
        [deviceTwo, "v3-token-two", FCM_PUSH_ENCRYPTION_TYPE_V3, keyTwo],
        [unmanagedV3, "v3-token-unmanaged", FCM_PUSH_ENCRYPTION_TYPE_V3, unmanagedKey],
        [unmanagedV2, "v2-token-unmanaged", FCM_PUSH_ENCRYPTION_TYPE, unmanagedKey]
    ] as const) {
        await store.upsertDevice({
            id,
            name: id,
            provider: "fcm",
            token,
            createdAt: 0,
            pushEncryptionKey,
            pushEncryptionType: type
        });
    }

    const transport = fakeTransport();
    const issuedAt = 1_700_000_000_000;
    const authorityScopeSets: Set<string>[] = [];
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger: silent,
        fcmFetch: transport.fetch,
        fcmSign: () => "SIG",
        readServerInstallationId: () => installationId,
        now: () => issuedAt,
        randomUuid: () => occurrenceId,
        readPushDeviceAuthority: scopes => {
            authorityScopeSets.push(new Set(scopes));
            return {
                managedDeviceIds: new Set([deviceOne, deviceTwo]),
                authorizedDeviceIds: new Set([deviceOne, deviceTwo]),
                authorizedPrincipalIdsByDeviceId: new Map([
                    [deviceOne, principalOne],
                    [deviceTwo, principalTwo]
                ])
            };
        }
    });

    await notifications.pushMessage("new-message", { guid: "message-guid", text: "hello" });
    assert.deepEqual(authorityScopeSets, [new Set(["messages:read", "push:self"])]);
    const sends = transport.calls
        .filter(call => call.url.includes(":send"))
        .map(call => JSON.parse(call.body).message as { token: string; data: Record<string, string> });
    assert.deepEqual(
        new Set(sends.map(send => send.token)),
        new Set(["v3-token-one", "v3-token-two", "v2-token-unmanaged"]),
        "an unmanaged V3 row is suppressed while explicit unmanaged V2 compatibility remains"
    );

    const decryptV3 = (encoded: string, key: string): string => {
        const frame = Buffer.from(encoded, "base64");
        const aadLength = frame.readUInt16BE(1);
        let offset = 3 + aadLength;
        const aad = frame.subarray(3, offset);
        const iv = frame.subarray(offset, (offset += 12));
        const tag = frame.subarray(offset, (offset += 16));
        const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64url"), iv, {
            authTagLength: 16
        });
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(frame.subarray(offset)), decipher.final()]).toString("utf8");
    };

    for (const [token, deviceId, principalId] of [
        ["v3-token-one", deviceOne, principalOne],
        ["v3-token-two", deviceTwo, principalTwo]
    ] as const) {
        const send = sends.find(candidate => candidate.token === token)!;
        assert.equal(send.data.type, "new-message");
        assert.equal(send.data.encryptionType, FCM_PUSH_ENCRYPTION_TYPE_V3);
        const frame = Buffer.from(send.data.data!, "base64");
        const aadLength = frame.readUInt16BE(1);
        const identity = decodeFcmPushEnvelopeIdentityV3(frame.subarray(3, 3 + aadLength));
        assert.deepEqual(identity, {
            version: 3,
            eventType: "new-message",
            serverInstallationId: installationId,
            principalId,
            deviceId,
            occurrenceId,
            messageId: "message-guid",
            issuedAt,
            expiresAt: issuedAt + 24 * 60 * 60 * 1_000
        });
    }

    const firstDeviceOneFrame = sends.find(candidate => candidate.token === "v3-token-one")!.data.data!;
    const firstDeviceTwoFrame = sends.find(candidate => candidate.token === "v3-token-two")!.data.data!;
    assert.equal(decryptV3(firstDeviceOneFrame, keyOne), JSON.stringify({ guid: "message-guid", text: "hello" }));
    assert.equal(decryptV3(firstDeviceTwoFrame, keyTwo), JSON.stringify({ guid: "message-guid", text: "hello" }));
    assert.throws(() => decryptV3(firstDeviceOneFrame, keyTwo));
    assert.throws(() => decryptV3(firstDeviceTwoFrame, keyOne));

    const v2 = sends.find(candidate => candidate.token === "v2-token-unmanaged")!;
    assert.equal(v2.data.encryptionType, FCM_PUSH_ENCRYPTION_TYPE);
    assert.equal(Buffer.from(v2.data.data!, "base64")[0], 0x02);

    const bridgeProviderEpoch = `gpe1_${"A".repeat(43)}`;
    const bridgeCallOffset = transport.calls.length;
    await notifications.pushBridgeAlert({
        alertType: "PHONE_NOT_RESPONDING",
        title: "RCS bridge: phone offline",
        body: "Check the paired phone.",
        providerEpoch: bridgeProviderEpoch
    });
    const bridgeSends = transport.calls
        .slice(bridgeCallOffset)
        .filter(call => call.url.includes(":send"))
        .map(call => JSON.parse(call.body).message as { token: string; data: Record<string, string> });
    const bridgeDeviceOne = bridgeSends.find(candidate => candidate.token === "v3-token-one")!;
    assert.equal(bridgeDeviceOne.data.type, "rcs-bridge-down");
    assert.equal(
        decryptV3(bridgeDeviceOne.data.data!, keyOne),
        JSON.stringify({
            title: "RCS bridge: phone offline",
            body: "Check the paired phone.",
            reason: "PHONE_NOT_RESPONDING",
            providerEpoch: bridgeProviderEpoch
        }),
        "the derived bridge-down push retains the alert's exact provider epoch"
    );

    const sendCountBeforeNewServer = transport.calls.filter(call => call.url.includes(":send")).length;
    await notifications.pushNewServer("https://private-server.example.test");
    assert.deepEqual(authorityScopeSets, [
        new Set(["messages:read", "push:self"]),
        new Set(["server:read", "push:self"]),
        new Set(["server:read", "push:self"])
    ]);
    const newServerSends = transport.calls
        .filter(call => call.url.includes(":send"))
        .slice(sendCountBeforeNewServer)
        .map(call => JSON.parse(call.body).message as { token: string; data: Record<string, string> });
    assert.deepEqual(
        newServerSends.map(send => send.token),
        ["v2-token-unmanaged"],
        "V3 targets receive no new-server push, including no metadata-only fallback"
    );
    assert.equal(newServerSends[0]?.data.type, "new-server");
    assert.equal(newServerSends[0]?.data.encryptionType, FCM_PUSH_ENCRYPTION_TYPE);
    await notifications.beginStop();

    await store.upsertDevice({
        id: deviceOne,
        name: deviceOne,
        provider: "fcm",
        token: "v3-token-one",
        createdAt: 0,
        pushEncryptionKey: rotatedKeyOne,
        pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3
    });
    const restartedOccurrenceId = "90000000-0000-4000-8000-000000000009";
    const restartCallOffset = transport.calls.length;
    const restarted = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger: silent,
        fcmFetch: transport.fetch,
        fcmSign: () => "SIG",
        readServerInstallationId: () => installationId,
        now: () => issuedAt + 1,
        randomUuid: () => restartedOccurrenceId,
        readPushDeviceAuthority: () => ({
            managedDeviceIds: new Set([deviceOne, deviceTwo]),
            authorizedDeviceIds: new Set([deviceOne, deviceTwo]),
            authorizedPrincipalIdsByDeviceId: new Map([
                [deviceOne, principalOne],
                [deviceTwo, principalTwo]
            ])
        })
    });

    await restarted.pushMessage("new-message", { guid: "restart-message", text: "after restart" });
    const restartedSends = transport.calls
        .slice(restartCallOffset)
        .filter(call => call.url.includes(":send"))
        .map(call => JSON.parse(call.body).message as { token: string; data: Record<string, string> });
    const restartedOne = restartedSends.find(candidate => candidate.token === "v3-token-one")!;
    const restartedTwo = restartedSends.find(candidate => candidate.token === "v3-token-two")!;
    assert.equal(
        decryptV3(restartedOne.data.data!, rotatedKeyOne),
        JSON.stringify({ guid: "restart-message", text: "after restart" }),
        "a fresh server runtime uses the rotated exact-device key"
    );
    assert.throws(() => decryptV3(restartedOne.data.data!, keyOne), "the superseded key cannot decrypt");
    assert.equal(
        decryptV3(restartedTwo.data.data!, keyTwo),
        JSON.stringify({ guid: "restart-message", text: "after restart" })
    );
    assert.throws(() => decryptV3(restartedTwo.data.data!, rotatedKeyOne));
    assert.equal(
        decodeFcmPushEnvelopeIdentityV3(
            Buffer.from(restartedOne.data.data!, "base64").subarray(
                3,
                3 + Buffer.from(restartedOne.data.data!, "base64").readUInt16BE(1)
            )
        ).occurrenceId,
        restartedOccurrenceId
    );
    await restarted.beginStop();
});

const FCM_READY_HEALTH = {
    ok: true,
    detail: "notification registry and FCM credentials are ready",
    classification: { state: "healthy", requirement: "required" }
} as const;

function fcmSends(transport: ReturnType<typeof fakeTransport>): { token: string; data: Record<string, string> }[] {
    return transport.calls
        .filter(call => call.url.includes(":send"))
        .map(call => JSON.parse(call.body).message as { token: string; data: Record<string, string> });
}

function loggedLines(logger: CapturingLogger, level: CapturedLogLevel, prefix: string): string[] {
    return logger.calls
        .filter(call => call.level === level && String(call.args[0]).startsWith(prefix))
        .map(call => String(call.args[0]));
}

test("an unreadable server installation id skips only V3 encrypted pushes and recovers on a later push", async () => {
    const installationId = "10000000-0000-4000-8000-000000000001";
    const v3Device = "30000000-0000-4000-8000-000000000003";
    const v2Device = "60000000-0000-4000-8000-000000000006";
    const principal = "70000000-0000-4000-8000-000000000007";
    const key = Buffer.alloc(32, 0x44).toString("base64url");
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
    await store.setConfig({ notifications: notificationsConfig });
    for (const [id, token, type] of [
        [v3Device, "v3-token", FCM_PUSH_ENCRYPTION_TYPE_V3],
        [v2Device, "v2-token", FCM_PUSH_ENCRYPTION_TYPE]
    ] as const) {
        await store.upsertDevice({
            id,
            name: id,
            provider: "fcm",
            token,
            createdAt: 0,
            pushEncryptionKey: key,
            pushEncryptionType: type
        });
    }
    // The first read throws and the second returns a damaged value. Later reads work again.
    const storedIds: (string | Error)[] = [new Error("PRIVATE_INSTALLATION_ID_CANARY"), "not-a-uuid"];
    const transport = fakeTransport();
    const logger = new CapturingLogger();
    // Composing must not read the id, so a damaged row can no longer stop Gator at startup.
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger,
        fcmFetch: transport.fetch,
        fcmSign: () => "SIG",
        readServerInstallationId: () => {
            const next = storedIds.shift() ?? installationId;
            if (next instanceof Error) throw next;
            return next;
        },
        readPushDeviceAuthority: () => ({
            managedDeviceIds: new Set([v3Device]),
            authorizedDeviceIds: new Set([v3Device]),
            authorizedPrincipalIdsByDeviceId: new Map([[v3Device, principal]])
        })
    });

    await notifications.pushMessage("new-message", { guid: "first-message", text: "hello" });
    await notifications.pushMessage("new-message", { guid: "second-message", text: "hello" });
    const degradedSends = fcmSends(transport);
    assert.deepEqual(
        degradedSends.filter(send => send.token === "v2-token").map(send => send.data.encryptionType),
        [FCM_PUSH_ENCRYPTION_TYPE, FCM_PUSH_ENCRYPTION_TYPE],
        "other encrypted pushes keep working"
    );
    assert.deepEqual(
        degradedSends.filter(send => send.token === "v3-token").map(send => send.data),
        [
            { type: "new-message", data: "{}" },
            { type: "new-message", data: "{}" }
        ],
        "the V3 device gets no message content while its encryption id is unreadable"
    );
    assert.deepEqual(loggedLines(logger, "warn", "push: the saved server installation id could not be read"), [
        "push: the saved server installation id could not be read, so V3 encrypted pushes are skipped; " +
            "other pushes keep working; details=omitted"
    ]);
    assert.deepEqual(await notifications.services.warmup.health!(), {
        ok: false,
        detail: "V3 encrypted push notifications are skipped because the server installation id could not be read",
        classification: { state: "degraded", requirement: "required" }
    });

    await notifications.pushMessage("new-message", { guid: "third-message", text: "hello" });
    const recoveredV3 = fcmSends(transport).filter(send => send.token === "v3-token").at(-1)!;
    assert.equal(recoveredV3.data.encryptionType, FCM_PUSH_ENCRYPTION_TYPE_V3, "V3 encrypted pushes resume");
    assert.deepEqual(loggedLines(logger, "info", "push: the server installation id"), [
        "push: the server installation id can be read again; V3 encrypted pushes resumed"
    ]);
    assert.deepEqual(await notifications.services.warmup.health!(), FCM_READY_HEALTH);
    assertSafeLogCalls(logger, ["PRIVATE_INSTALLATION_ID_CANARY", "not-a-uuid", installationId]);
    await notifications.beginStop();
});

test("unreadable saved device credentials pause pushes, say so once, and recover on a later push", async () => {
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
    await store.setConfig({ notifications: notificationsConfig });
    await store.upsertDevice(fcmDevice);
    let authorityReadable = true;
    const transport = fakeTransport();
    const logger = new CapturingLogger();
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger,
        fcmFetch: transport.fetch,
        fcmSign: () => "SIG",
        readPushDeviceAuthority: () => {
            if (!authorityReadable) throw new Error("PRIVATE_DEVICE_CREDENTIAL_CANARY");
            return {
                managedDeviceIds: new Set<string>(),
                authorizedDeviceIds: new Set<string>(),
                authorizedPrincipalIdsByDeviceId: new Map<string, string>()
            };
        }
    });

    await notifications.pushMessage("new-message", { guid: "before" });
    assert.equal(fcmSends(transport).length, 1);
    assert.deepEqual(await notifications.services.warmup.health!(), FCM_READY_HEALTH);

    authorityReadable = false;
    await notifications.pushMessage("new-message", { guid: "paused-one" });
    await notifications.pushMessage("new-message", { guid: "paused-two" });
    assert.equal(fcmSends(transport).length, 1, "no push is sent while device credentials cannot be checked");
    assert.deepEqual(loggedLines(logger, "warn", "push: saved device credentials"), [
        "push: saved device credentials could not be read, so pushes are paused; details=omitted"
    ]);
    assert.deepEqual(await notifications.services.warmup.health!(), {
        ok: false,
        detail: "push notifications are paused because saved device credentials could not be read",
        classification: { state: "degraded", requirement: "required" }
    });

    authorityReadable = true;
    await notifications.pushMessage("new-message", { guid: "after" });
    assert.equal(fcmSends(transport).length, 2, "pushes resume");
    assert.deepEqual(loggedLines(logger, "info", "push: saved device credentials"), [
        "push: saved device credentials can be read again; pushes resumed"
    ]);
    assert.deepEqual(await notifications.services.warmup.health!(), FCM_READY_HEALTH);
    assertSafeLogCalls(logger, ["PRIVATE_DEVICE_CREDENTIAL_CANARY"]);
    await notifications.beginStop();
});

test("unreadable device credentials keep the warm-up row optional while notifications are turned off", async () => {
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({ fcm: { enabled: false } });
    await store.setConfig({ notifications: notificationsConfig });
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger: silent,
        readPushDeviceAuthority: () => {
            throw new Error("device credentials are unreadable");
        }
    });
    assert.equal((await notifications.services.warmup.health!()).classification?.requirement, "optional");

    // Every new message still asks for push targets, even while notifications are turned off.
    await notifications.pushMessage("new-message", { guid: "while-notifications-are-off" });
    assert.deepEqual(
        await notifications.services.warmup.health!(),
        {
            ok: false,
            detail: "push notifications are paused because saved device credentials could not be read",
            classification: { state: "degraded", requirement: "optional" }
        },
        "a turned-off feature must not make Gator report Not ready"
    );
    await notifications.beginStop();
});

test("long new and updated message pushes stay under FCM's 4,096-byte data limit", async () => {
    const key = Buffer.alloc(32, 0x44).toString("base64url");
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
    await store.setConfig({ notifications: notificationsConfig });
    await store.upsertDevice({ ...fcmDevice, pushEncryptionKey: key, pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE });
    const transport = fakeTransport();
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger: silent,
        fcmFetch: transport.fetch,
        fcmSign: () => "SIG"
    });
    // FCM counts every key and value of the data map.
    const dataMapBytes = (data: Record<string, string>): number =>
        Object.entries(data).reduce(
            (total, [name, value]) => total + Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8"),
            0
        );
    const longText = "x".repeat(3000);
    const message = {
        guid: "long-message",
        chatGuid: "iMessage;-;+15551234567",
        chats: [{ guid: "iMessage;-;+15551234567", participants: [{ address: "+15551234567" }] }],
        handle: { address: "+15551234567" },
        text: longText
    };

    await notifications.pushMessage("updated-message", {
        ...message,
        dateDelivered: 1,
        attributedBody: [{ string: longText, runs: [] }]
    });
    await notifications.pushMessage("new-message", {
        ...message,
        attributedBody: [{ string: longText, runs: [{ range: [0, 3000], attributes: { bold: true } }] }]
    });
    const [update, created] = fcmSends(transport);
    assert.ok(update && created, "both pushes were sent");

    assert.ok(dataMapBytes(update.data) <= 4096, `updated-message data map is ${dataMapBytes(update.data)} bytes`);
    const sentUpdate = JSON.parse(decryptFcmPayload(update.data.data!, key, "updated-message"));
    assert.equal(sentUpdate.text, "", "an update's text is emptied, so the phone keeps its stored text");
    assert.equal(sentUpdate.textTruncated, true);
    assert.equal(sentUpdate.attributedBody, undefined);
    assert.equal(sentUpdate.dateDelivered, 1, "the receipt itself still arrives");
    assert.deepEqual(sentUpdate.chats, message.chats);

    assert.ok(dataMapBytes(created.data) <= 4096, `new-message data map is ${dataMapBytes(created.data)} bytes`);
    const sentMessage = JSON.parse(decryptFcmPayload(created.data.data!, key, "new-message"));
    assert.ok(sentMessage.text.length > 0 && sentMessage.text.endsWith("…"), "the notification keeps a preview");
    assert.equal(sentMessage.textTruncated, true, "the phone fetches the full message");
    assert.equal(sentMessage.attributedBody, undefined);
    await notifications.beginStop();
});

test("a new message with many photos stays under FCM's 4,096-byte data limit on V2 and V3", async () => {
    const key = Buffer.alloc(32, 0x44).toString("base64url");
    const v2Id = "40000000-0000-4000-8000-000000000004";
    const v3Id = "50000000-0000-4000-8000-000000000005";
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
    await store.setConfig({ notifications: notificationsConfig });
    await store.upsertDevice({
        ...fcmDevice,
        id: v2Id,
        token: "v2-token",
        pushEncryptionKey: key,
        pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE
    });
    await store.upsertDevice({
        ...fcmDevice,
        id: v3Id,
        token: "v3-token",
        pushEncryptionKey: key,
        pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3
    });
    const transport = fakeTransport();
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger: silent,
        fcmFetch: transport.fetch,
        fcmSign: () => "SIG",
        readServerInstallationId: () => "10000000-0000-4000-8000-000000000001",
        readPushDeviceAuthority: () => ({
            managedDeviceIds: new Set([v2Id, v3Id]),
            authorizedDeviceIds: new Set([v2Id, v3Id]),
            authorizedPrincipalIdsByDeviceId: new Map([
                [v2Id, "70000000-0000-4000-8000-000000000007"],
                [v3Id, "70000000-0000-4000-8000-000000000008"]
            ])
        })
    });
    // FCM counts every key and value of the data map.
    const dataMapBytes = (data: Record<string, string>): number =>
        Object.entries(data).reduce(
            (total, [name, value]) => total + Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8"),
            0
        );
    // V3 frame: version, a 2-byte identity length, the identity (the AAD), a 12-byte IV, a 16-byte tag.
    const decryptV3 = (b64: string): string => {
        const frame = Buffer.from(b64, "base64");
        const aadEnd = 3 + frame.readUInt16BE(1);
        const decipher = createDecipheriv(
            "aes-256-gcm",
            Buffer.from(key, "base64url"),
            frame.subarray(aadEnd, aadEnd + 12),
            { authTagLength: 16 }
        );
        decipher.setAAD(frame.subarray(3, aadEnd));
        decipher.setAuthTag(frame.subarray(aadEnd + 12, aadEnd + 28));
        return Buffer.concat([decipher.update(frame.subarray(aadEnd + 28)), decipher.final()]).toString("utf8");
    };

    for (const [count, caption] of [
        [10, null],
        [30, "Photos from the weekend 🌲"]
    ] as const) {
        transport.calls.length = 0;
        const dto = photoMessageDto(count, caption);
        // Control: base64 alone makes the uncapped payload bigger than FCM accepts.
        assert.ok((Buffer.byteLength(JSON.stringify(dto), "utf8") * 4) / 3 > 4096, `${count} photos uncapped`);
        await notifications.pushMessage("new-message", dto);
        const sends = fcmSends(transport);
        assert.deepEqual(
            sends.map(send => send.token).sort(),
            ["v2-token", "v3-token"],
            `${count} photos: both phones get the push`
        );
        for (const send of sends) {
            const size = dataMapBytes(send.data);
            assert.ok(size <= 4096, `${count} photos to ${send.token}: data map is ${size} bytes`);
            const sent = JSON.parse(
                send.data.encryptionType === FCM_PUSH_ENCRYPTION_TYPE_V3
                    ? decryptV3(send.data.data!)
                    : decryptFcmPayload(send.data.data!, key, "new-message")
            );
            assert.equal("attachments" in sent, false, `${send.token}: the list is left for the chat sync`);
            assert.equal(sent.text, dto["text"], `${send.token}: the caption arrives whole`);
            assert.equal(sent.textTruncated, true);
            assert.equal(sent.guid, dto["guid"]);
        }
    }
    await notifications.beginStop();
});

test("push results tell the alerts when Google refuses or accepts the FCM credentials", async () => {
    const json = (status: number, body: unknown): FcmResponse => ({
        ok: status < 400,
        status,
        text: async () => JSON.stringify(body),
        json: async () => body
    });
    // Each case: the token endpoint's answer, then one send answer per device token.
    const reportsFor = async (
        token: number | "network",
        sends: Record<string, number>
    ): Promise<boolean[]> => {
        const store = new InMemoryConfigStore();
        const notificationsConfig = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
        await store.setConfig({ notifications: notificationsConfig });
        for (const deviceToken of Object.keys(sends)) {
            await store.upsertDevice({ ...fcmDevice, id: `device-${deviceToken}`, token: deviceToken });
        }
        const fetch: FcmFetch = async (url, init) => {
            if (url.includes("oauth2.googleapis.com/token")) {
                if (token === "network") throw new Error("planted network failure");
                return json(token, token < 400 ? { access_token: "access", expires_in: 3600 } : { error: "invalid_grant" });
            }
            const sentTo = (JSON.parse(init.body) as { message: { token: string } }).message.token;
            return json(sends[sentTo] ?? 500, {});
        };
        const reports: boolean[] = [];
        const notifications = composeNotifications({
            configStore: store,
            configService: {} as ConfigService,
            initialConfig: notificationsConfig,
            redirectUri: "http://127.0.0.1/oauth/callback",
            emitToDashboard: () => {},
            emitConfig: () => {},
            logger: silent,
            fcmFetch: fetch,
            fcmSign: () => "SIG",
            reportPushCredentials: refused => void reports.push(refused)
        });
        await notifications.pushMessage("new-message", { guid: "credential-check", text: "hello" });
        await notifications.beginStop();
        return reports;
    };

    assert.deepEqual(await reportsFor(200, { "phone-a": 200 }), [false], "a delivery proves the credentials");
    assert.deepEqual(await reportsFor(400, { "phone-a": 200 }), [true], "the token request was refused (invalid_grant)");
    assert.deepEqual(await reportsFor(403, { "phone-a": 200 }), [true], "the token request was forbidden");
    assert.deepEqual(await reportsFor(200, { "phone-a": 401, "phone-b": 403 }), [true], "every send was refused");
    assert.deepEqual(
        await reportsFor(200, { "phone-a": 403, "phone-b": 200 }),
        [false],
        "one device's 403 is that device's problem"
    );
    assert.deepEqual(await reportsFor("network", { "phone-a": 200 }), [], "no network says nothing about credentials");
    assert.deepEqual(await reportsFor(200, { "phone-a": 404 }), [], "a dead token says nothing about credentials");
});

test("an iMessage address deregistration is a high-priority V3 push that lives 6 hours", async () => {
    const key = Buffer.alloc(32, 0x44).toString("base64url");
    const deviceId = "60000000-0000-4000-8000-000000000006";
    const store = new InMemoryConfigStore();
    const notificationsConfig = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
    await store.setConfig({ notifications: notificationsConfig });
    await store.upsertDevice({
        ...fcmDevice,
        id: deviceId,
        token: "v3-token",
        pushEncryptionKey: key,
        pushEncryptionType: FCM_PUSH_ENCRYPTION_TYPE_V3
    });
    const transport = fakeTransport();
    const scopes: string[][] = [];
    const notifications = composeNotifications({
        configStore: store,
        configService: {} as ConfigService,
        initialConfig: notificationsConfig,
        redirectUri: "http://127.0.0.1/oauth/callback",
        emitToDashboard: () => {},
        emitConfig: () => {},
        logger: silent,
        fcmFetch: transport.fetch,
        fcmSign: () => "SIG",
        now: () => 1_000_000,
        readServerInstallationId: () => "10000000-0000-4000-8000-000000000001",
        readPushDeviceAuthority: requiredScopes => {
            scopes.push([...requiredScopes]);
            return {
                managedDeviceIds: new Set([deviceId]),
                authorizedDeviceIds: new Set([deviceId]),
                authorizedPrincipalIdsByDeviceId: new Map([[deviceId, "70000000-0000-4000-8000-000000000009"]])
            };
        }
    });
    await notifications.pushAliasesRemoved(["+15551234567"]);
    const [sent] = fcmSends(transport);
    assert.ok(sent, "the phone got the push");
    const body = JSON.parse(transport.calls.find(call => call.url.includes(":send"))!.body) as {
        message: { android: { priority: string } };
    };
    assert.equal(body.message.android.priority, "high");
    assert.equal(sent.data.type, "imessage-aliases-removed");
    assert.deepEqual(scopes, [["server:read", "push:self"]], "the account-health scope, like the RCS bridge alert");
    const frame = Buffer.from(sent.data.data!, "base64");
    const aadEnd = 3 + frame.readUInt16BE(1);
    const identity = decodeFcmPushEnvelopeIdentityV3(frame.subarray(3, aadEnd));
    assert.equal(identity.eventType, "imessage-aliases-removed");
    assert.equal(identity.expiresAt - identity.issuedAt, 6 * 60 * 60 * 1_000, "the app drops it after 6 hours anyway");
    assert.equal(identity.messageId, undefined);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64url"), frame.subarray(aadEnd, aadEnd + 12), {
        authTagLength: 16
    });
    decipher.setAAD(frame.subarray(3, aadEnd));
    decipher.setAuthTag(frame.subarray(aadEnd + 12, aadEnd + 28));
    const plaintext = Buffer.concat([decipher.update(frame.subarray(aadEnd + 28)), decipher.final()]).toString("utf8");
    assert.deepEqual(JSON.parse(plaintext), { aliases: ["+15551234567"] });
    await notifications.beginStop();
});

test("buildNotificationRegistry: FCM is the default and is registered", () => {
    const config = NotificationsConfigSchema.parse({});
    assert.equal(config.defaultProvider, "fcm");
    const registry = buildNotificationRegistry(config, silent);
    assert.equal(registry.has("fcm"), true);
    assert.equal(registry.has("webpush"), false);
});

test("buildNotificationRegistry: live FCM credentials activate after a disabled boot and disable again", async () => {
    const config = NotificationsConfigSchema.parse({ fcm: { enabled: false } });
    const transport = fakeTransport();
    let liveCredentials: FcmServiceAccount | null = null;
    let credentialReads = 0;
    let signatures = 0;
    const registry = buildNotificationRegistry(config, silent, {
        fcmCredentials: () => {
            credentialReads++;
            return liveCredentials;
        },
        fcmFetch: transport.fetch,
        fcmSign: () => {
            signatures++;
            return "LIVE_FCM_SIGNATURE";
        }
    });

    assert.equal(credentialReads, 0, "building the dormant provider does not read live credentials");
    assert.equal(registry.has("fcm"), true, "the provider is ready for setup without a restart");

    const [disabledAtBoot] = await registry.dispatch([fcmDevice], payload);
    assert.ok(disabledAtBoot && !disabledAtBoot.result.ok);
    if (disabledAtBoot.result.ok) assert.fail("disabled FCM must fail closed");
    assert.equal(disabledAtBoot.result.error.message, "FCM is not configured (no service account)");
    assert.equal(credentialReads, 1, "the current credential state is read at send admission");
    assert.equal(signatures, 0, "disabled FCM performs no signing");
    assert.deepEqual(transport.calls, [], "disabled FCM performs no network work");

    liveCredentials = parseServiceAccount(ACCOUNT);
    assert.ok(liveCredentials);
    const [enabled] = await registry.dispatch([fcmDevice], payload);
    assert.equal(enabled?.result.ok, true, "the same registry sends after credentials are saved");
    assert.equal(credentialReads, 2, "the enabled send reads the new credential state");
    assert.equal(signatures, 1);
    assert.equal(transport.calls.length, 2, "one OAuth exchange and one FCM send occur");

    liveCredentials = null;
    const [disabledAgain] = await registry.dispatch([fcmDevice], payload);
    assert.ok(disabledAgain && !disabledAgain.result.ok);
    if (disabledAgain.result.ok) assert.fail("a later disable must fail closed");
    assert.equal(disabledAgain.result.error.message, "FCM is not configured (no service account)");
    assert.equal(credentialReads, 3, "the next send observes the later disable");
    assert.equal(signatures, 1, "a later disable performs no additional signing");
    assert.equal(transport.calls.length, 2, "a later disable performs no additional network work");
});

test("buildNotificationRegistry: owns its injected FCM functions after construction", async () => {
    const config = NotificationsConfigSchema.parse({ fcm: { enabled: false } });
    const originalTransport = fakeTransport();
    const replacementTransport = fakeTransport();
    let credentialPropertyReads = 0;
    let fetchPropertyReads = 0;
    let signPropertyReads = 0;
    let originalSignatures = 0;
    let replacementSignatures = 0;
    const originalCredentials = () => parseServiceAccount(ACCOUNT);
    const transports = {
        get fcmCredentials() {
            credentialPropertyReads++;
            return originalCredentials;
        },
        get fcmFetch() {
            fetchPropertyReads++;
            return originalTransport.fetch;
        },
        get fcmSign() {
            signPropertyReads++;
            return () => {
                originalSignatures++;
                return "ORIGINAL_FCM_SIGNATURE";
            };
        }
    };
    const registry = buildNotificationRegistry(config, silent, transports);

    Object.defineProperties(transports, {
        fcmCredentials: { configurable: true, value: () => null },
        fcmFetch: { configurable: true, value: replacementTransport.fetch },
        fcmSign: {
            configurable: true,
            value: () => {
                replacementSignatures++;
                return "REPLACEMENT_FCM_SIGNATURE";
            }
        }
    });
    assert.equal((await registry.dispatch([fcmDevice], payload))[0]?.result.ok, true);
    assert.equal(credentialPropertyReads, 1, "the credentials property is read exactly once during construction");
    assert.equal(fetchPropertyReads, 1, "the fetch property is read exactly once during construction");
    assert.equal(signPropertyReads, 1, "the signer property is read exactly once during construction");
    assert.equal(originalSignatures, 1, "the originally admitted signer is used");
    assert.equal(replacementSignatures, 0, "later options-object mutation cannot replace the signer");
    assert.equal(originalTransport.calls.length, 2, "the originally admitted transport is used");
    assert.deepEqual(replacementTransport.calls, [], "later options-object mutation cannot redirect FCM traffic");
});

test("buildNotificationRegistry: contains a hostile live FCM accessor and recovers on the next send", async () => {
    const privateCanary = "PRIVATE_FCM_ACCESSOR_CANARY_408f";
    const logger = new CapturingLogger();
    let signatures = 0;
    let accessorThrows = true;
    const transport = fakeTransport();
    const registry = buildNotificationRegistry(NotificationsConfigSchema.parse({ fcm: { enabled: false } }), logger, {
        fcmCredentials: () => {
            if (accessorThrows) throw new Error(`hostile ${privateCanary}`);
            return parseServiceAccount(ACCOUNT);
        },
        fcmFetch: transport.fetch,
        fcmSign: () => {
            signatures++;
            return "UNREACHABLE_SIGNATURE";
        }
    });

    const [delivery] = await registry.dispatch([{ ...fcmDevice, token: privateCanary }], payload);
    assert.ok(delivery && !delivery.result.ok);
    if (delivery.result.ok) assert.fail("the hostile accessor must fail closed");
    assert.equal(delivery.result.error.message, "FCM send failed; details=omitted");
    assert.equal(signatures, 0, "accessor failure cannot reach signing");
    assert.deepEqual(transport.calls, [], "accessor failure cannot reach the physical transport");
    const logs = assertSafeLogCalls(logger, [privateCanary]);
    assert.deepEqual(logs.split("\n"), [
        "default notification provider unavailable; provider=fcm",
        "push delivery failed; provider=fcm target_state=live; details=omitted"
    ]);

    accessorThrows = false;
    assert.equal((await registry.dispatch([fcmDevice], payload))[0]?.result.ok, true);
    assert.equal(signatures, 1, "a later valid accessor result reaches signing once");
    assert.equal(transport.calls.length, 2, "the accessor recovers for one OAuth exchange and one FCM send");
});

test("buildNotificationRegistry: a disabled static FCM caller keeps startup registration semantics", () => {
    const config = NotificationsConfigSchema.parse({ fcm: { enabled: false } });
    assert.equal(buildNotificationRegistry(config, silent).has("fcm"), false);
});

test("buildNotificationRegistry: a static boot registration re-reads credential clear and rotation", async () => {
    const config = NotificationsConfigSchema.parse({ fcm: { enabled: true, serviceAccount: ACCOUNT } });
    const transport = fakeTransport();
    let signatures = 0;
    const registry = buildNotificationRegistry(config, silent, {
        fcmFetch: transport.fetch,
        fcmSign: () => {
            signatures++;
            return `STATIC_FCM_SIGNATURE_${signatures}`;
        }
    });

    assert.equal((await registry.dispatch([fcmDevice], payload))[0]?.result.ok, true);
    assert.equal(signatures, 1);
    assert.equal(transport.calls.length, 2, "account A performs one OAuth exchange and one FCM send");

    config.fcm.serviceAccount = undefined;
    const [cleared] = await registry.dispatch([fcmDevice], payload);
    assert.ok(cleared && !cleared.result.ok);
    if (cleared.result.ok) assert.fail("clearing static credentials must fail closed");
    assert.equal(cleared.result.error.message, "FCM is not configured (no service account)");
    assert.equal(signatures, 1, "a clear performs no additional signing");
    assert.equal(transport.calls.length, 2, "a clear performs no additional network work");

    config.fcm.serviceAccount = {
        project_id: "proj-2",
        client_email: "svc@proj-2.iam.gserviceaccount.com",
        private_key: "PEM-2"
    };
    assert.equal((await registry.dispatch([fcmDevice], payload))[0]?.result.ok, true);
    assert.equal(signatures, 2, "account B mints under its distinct identity");
    assert.equal(transport.calls.length, 4, "account B performs its own OAuth exchange and FCM send");
    assert.equal(
        transport.calls.at(-1)?.url,
        "https://fcm.googleapis.com/v1/projects/proj-2/messages:send",
        "the rotation reaches account B's project"
    );
});

test("buildNotificationRegistry: poisoned truthy FCM enablement and live hooks register nothing", async () => {
    const privateCanary = "PRIVATE_FCM_POISONED_ENABLEMENT_745a";
    const config = NotificationsConfigSchema.parse({ fcm: { enabled: false, serviceAccount: ACCOUNT } });
    (config.fcm as { enabled: unknown }).enabled = privateCanary;
    const transport = fakeTransport();
    let signatures = 0;
    const logger = new CapturingLogger();
    const registry = buildNotificationRegistry(config, logger, {
        fcmFetch: transport.fetch,
        fcmSign: () => {
            signatures++;
            return "POISONED_ENABLEMENT_SIGNATURE";
        }
    });

    assert.equal(registry.has("fcm"), false, "only exact boolean true admits the static provider");
    const [delivery] = await registry.dispatch([fcmDevice], payload);
    assert.ok(delivery && !delivery.result.ok);
    assert.equal(signatures, 0, "poisoned enablement performs no signing");
    assert.deepEqual(transport.calls, [], "poisoned enablement performs no network work");
    const logs = assertSafeLogCalls(logger, [privateCanary]);
    assert.deepEqual(logs.split("\n"), [
        "default notification provider unavailable; provider=fcm",
        "push delivery unavailable; provider=fcm target_state=live"
    ]);

    const poisonedHookRegistry = buildNotificationRegistry(
        NotificationsConfigSchema.parse({ fcm: { enabled: false } }),
        silent,
        { fcmCredentials: privateCanary as unknown as () => FcmServiceAccount | null }
    );
    assert.equal(poisonedHookRegistry.has("fcm"), false, "only a callable live hook admits the dormant provider");
});

test("buildNotificationRegistry: FCM startup diagnostics ignore dormant live availability", () => {
    const logger = new CapturingLogger();
    const registry = buildNotificationRegistry(
        NotificationsConfigSchema.parse({ defaultProvider: "fcm", fcm: { enabled: false } }),
        logger,
        { fcmCredentials: () => parseServiceAccount(ACCOUNT) }
    );

    assert.equal(registry.has("fcm"), true, "the dormant provider is registered for later activation");
    assert.deepEqual(logger.calls, [
        { level: "warn", args: ["default notification provider unavailable; provider=fcm"] }
    ]);
});

test("buildNotificationRegistry: a supplied live-gated Web Push transport activates after a disabled boot", async () => {
    const config = NotificationsConfigSchema.parse({ webpush: { enabled: false } });
    const device: WebPushDevice = {
        id: "webpush-late-enable",
        name: "Browser",
        provider: "webpush",
        subscription: {
            endpoint: "https://push.example.test/late-enable",
            keys: { p256dh: "p256dh", auth: "auth" }
        },
        createdAt: 0
    };
    let enabled = false;
    let enabledReads = 0;
    const sentBodies: string[] = [];
    const registry = buildNotificationRegistry(config, silent, {
        webpush: async (_subscription, body) => void sentBodies.push(body),
        webpushEnabled: () => {
            enabledReads++;
            return enabled;
        }
    });

    assert.equal(enabledReads, 0, "building the registry does not consume the live enabled state");
    assert.equal(registry.has("webpush"), true, "the provider is ready for a later live-config enable");
    assert.equal((await registry.dispatch([device], payload))[0]?.result.ok, false);
    assert.equal(enabledReads, 1, "the current enabled state is read at send admission");
    assert.deepEqual(sentBodies, [], "the registry never reaches the physical transport while disabled");

    enabled = true;
    assert.equal((await registry.dispatch([device], payload))[0]?.result.ok, true);
    assert.equal(enabledReads, 2, "the next send reads the changed state instead of a boot snapshot");
    assert.equal(sentBodies.length, 1, "the same registry delivers after setup without a restart");

    enabled = false;
    assert.equal((await registry.dispatch([device], payload))[0]?.result.ok, false);
    assert.equal(enabledReads, 3, "disabling again is observed by the next admission");
    assert.equal(sentBodies.length, 1, "a later disable cannot reach the physical transport");
});

test("buildNotificationRegistry: owns its injected Web Push functions after construction", async () => {
    const config = NotificationsConfigSchema.parse({ webpush: { enabled: false } });
    const device: WebPushDevice = {
        id: "webpush-owned-functions",
        name: "Browser",
        provider: "webpush",
        subscription: {
            endpoint: "https://push.example.test/owned-functions",
            keys: { p256dh: "p256dh", auth: "auth" }
        },
        createdAt: 0
    };
    let transportPropertyReads = 0;
    let enabledPropertyReads = 0;
    let originalSends = 0;
    let replacementSends = 0;
    const originalEnabled = () => true;
    const transports = {
        get webpush() {
            transportPropertyReads++;
            return async () => void originalSends++;
        },
        get webpushEnabled() {
            enabledPropertyReads++;
            return originalEnabled;
        }
    };
    const registry = buildNotificationRegistry(config, silent, transports);

    Object.defineProperties(transports, {
        webpush: { configurable: true, value: async () => void replacementSends++ },
        webpushEnabled: { configurable: true, value: () => false }
    });
    assert.equal((await registry.dispatch([device], payload))[0]?.result.ok, true);
    assert.equal(transportPropertyReads, 1, "the transport property is read exactly once during construction");
    assert.equal(enabledPropertyReads, 1, "the accessor property is read exactly once during construction");
    assert.equal(originalSends, 1, "the registry owns the originally admitted transport");
    assert.equal(replacementSends, 0, "later options-object mutation cannot redirect delivery");
});

test("buildNotificationRegistry: contains a hostile live-enabled accessor before transport admission", async () => {
    const privateCanary = "PRIVATE_WEBPUSH_ENABLED_CANARY_819c";
    const logger = new CapturingLogger();
    let sends = 0;
    const registry = buildNotificationRegistry(
        NotificationsConfigSchema.parse({ webpush: { enabled: false } }),
        logger,
        {
            webpush: async () => void sends++,
            webpushEnabled: () => {
                throw new Error(`hostile ${privateCanary}`);
            }
        }
    );
    const device: WebPushDevice = {
        id: privateCanary,
        name: privateCanary,
        provider: "webpush",
        subscription: {
            endpoint: `https://push.example.test/${privateCanary}`,
            keys: { p256dh: privateCanary, auth: privateCanary }
        },
        createdAt: 0
    };

    const [delivery] = await registry.dispatch([device], payload);
    assert.ok(delivery && !delivery.result.ok);
    if (delivery.result.ok) assert.fail("the hostile accessor must fail closed");
    assert.equal(delivery.result.error.message, "Web Push availability check failed");
    assert.equal(sends, 0, "accessor failure cannot reach the physical transport");
    const logs = assertSafeLogCalls(logger, [privateCanary]);
    assert.equal(logs, "push delivery failed; provider=webpush target_state=live; details=omitted");
});

test("buildNotificationRegistry: a supplied Web Push transport without a live accessor keeps startup registration", () => {
    const config = NotificationsConfigSchema.parse({ webpush: { enabled: false } });
    let sends = 0;
    const registry = buildNotificationRegistry(config, silent, {
        webpush: async () => void sends++
    });

    assert.equal(registry.has("webpush"), false, "an older static caller retains the disabled snapshot");
    assert.equal(sends, 0);
});

test("buildNotificationRegistry: a static enabled caller keeps its startup decision after config mutation", async () => {
    const config = NotificationsConfigSchema.parse({ webpush: { enabled: true } });
    let sends = 0;
    const registry = buildNotificationRegistry(config, silent, {
        webpush: async () => void sends++
    });
    const device: WebPushDevice = {
        id: "webpush-static-enabled",
        name: "Browser",
        provider: "webpush",
        subscription: {
            endpoint: "https://push.example.test/static-enabled",
            keys: { p256dh: "p256dh", auth: "auth" }
        },
        createdAt: 0
    };

    config.webpush.enabled = false;
    assert.equal((await registry.dispatch([device], payload))[0]?.result.ok, true);
    assert.equal(sends, 1, "without a live accessor, later object mutation cannot change startup behavior");
});

test("buildNotificationRegistry: enabled Web Push still requires a supplied transport", () => {
    const config = NotificationsConfigSchema.parse({ defaultProvider: "webpush", webpush: { enabled: true } });
    const logger = new CapturingLogger();
    assert.equal(buildNotificationRegistry(config, logger).has("webpush"), false);
    assert.deepEqual(logger.calls, [
        { level: "warn", args: ["webpush.enabled but no Web Push transport supplied; skipping Web Push provider"] },
        { level: "warn", args: ["default notification provider unavailable; provider=webpush"] }
    ]);
    assert.equal(buildNotificationRegistry(config, silent, { webpush: async () => {} }).has("webpush"), true);
});
