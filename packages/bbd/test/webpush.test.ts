import { test } from "node:test";
import assert from "node:assert/strict";
import crypto, { createECDH, createHmac, createDecipheriv, createPublicKey, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { encryptAes128gcm } from "../src/notifications/webpush/encrypt";
import { generateVapidKeys, vapidAuthorization } from "../src/notifications/webpush/vapid";
import { createWebPushTransport } from "../src/notifications/webpush/WebPushSender";
import { PushHttpError } from "../src/notifications/pushErrors";
import { OutboundRequestError, type OutboundResolver } from "../src/networking/outboundRequest";
import { createConsoleLogger, type Logger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const dec = (b64: string): Buffer => Buffer.from(b64, "base64url");
const hmac = (k: Buffer, d: Buffer): Buffer => createHmac("sha256", k).update(d).digest();
const resolvePublic: OutboundResolver = async () => [{ address: "93.184.216.34", family: 4 }];

function recordingLogger(): { logger: Logger; calls: Array<{ message: string; args: unknown[] }> } {
    const calls: Array<{ message: string; args: unknown[] }> = [];
    let logger!: Logger;
    const record = (message: string, ...args: unknown[]): void => {
        calls.push({ message, args });
    };
    logger = {
        trace: record,
        debug: record,
        info: record,
        warn: record,
        error: record,
        fatal: record,
        child: () => logger
    };
    return { logger, calls };
}

interface Deferred<T> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function completesWithin<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                    () => reject(new Error("operation did not settle within the test bound")),
                    timeoutMs
                );
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// ---- RFC 8291 §5 test vector ----
const V = {
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
    uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
    asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
    asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    salt: "DGv6ra1nlYgDCS1FRnbzlw",
    plaintext: "When I grow up, I want to be a watermelon",
    cek: "oIhVW04MRdy2XN9CiKLxTg",
    nonce: "4h_95klXJ5E_qnoN"
};

/** Independent RFC-8291 decrypt (receiver side), to round-trip-verify our encryption. */
function decryptAes128gcm(body: Buffer, uaPrivB64: string, authB64: string): Buffer {
    const salt = body.subarray(0, 16);
    const idlen = body.readUInt8(20);
    const asPublic = body.subarray(21, 21 + idlen);
    const payload = body.subarray(21 + idlen);

    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(dec(uaPrivB64));
    const uaPublic = ecdh.getPublicKey();
    const ecdhSecret = ecdh.computeSecret(asPublic);

    const prkKey = hmac(dec(authB64), ecdhSecret);
    const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
    const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])])).subarray(0, 32);
    const prk = hmac(salt, ikm);
    const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(
        0,
        16
    );
    const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(
        0,
        12
    );

    const tag = payload.subarray(payload.length - 16);
    const ct = payload.subarray(0, payload.length - 16);
    const d = createDecipheriv("aes-128-gcm", cek, nonce);
    d.setAuthTag(tag);
    const out = Buffer.concat([d.update(ct), d.final()]);
    let end = out.length - 1;
    while (end >= 0 && out[end] === 0) end--; // strip zero padding
    return out.subarray(0, end); // drop the 0x02 delimiter
}

test("encryptAes128gcm matches the RFC 8291 §5 key schedule (CEK/NONCE)", () => {
    const r = encryptAes128gcm(Buffer.from(V.plaintext), V.uaPublic, V.auth, {
        serverPrivateKey: dec(V.asPrivate),
        salt: dec(V.salt)
    });
    // Deriving the server public key from the vector's private key must match the vector.
    assert.equal(r.serverPublicKey.toString("base64url"), V.asPublic);
    // The content-encryption key + nonce are the authoritative interop check.
    assert.equal(r.cek.toString("base64url"), V.cek);
    assert.equal(r.nonce.toString("base64url"), V.nonce);
});

test("encrypt -> decrypt round-trips with the RFC receiver key (framing correct)", () => {
    const r = encryptAes128gcm(Buffer.from(V.plaintext), V.uaPublic, V.auth, {
        serverPrivateKey: dec(V.asPrivate),
        salt: dec(V.salt)
    });
    assert.equal(decryptAes128gcm(r.body, V.uaPrivate, V.auth).toString("utf8"), V.plaintext);
});

test("encrypt with a random ephemeral key + salt still round-trips for a fresh subscription", () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const p256dh = ua.getPublicKey().toString("base64url");
    const auth = randomBytes(16).toString("base64url");
    const uaPriv = ua.getPrivateKey().toString("base64url");
    const msg = JSON.stringify({ type: "new-message", data: { guid: "g1" } });
    const r = encryptAes128gcm(Buffer.from(msg), p256dh, auth);
    assert.equal(decryptAes128gcm(r.body, uaPriv, auth).toString("utf8"), msg);
});

test("encryptAes128gcm rejects a payload too large for a single record", () => {
    // Force the RFC 8188 single-record guard (record.length + 16 > rs) with a small recordSize.
    const rs = 64;
    const big = Buffer.alloc(rs); // plaintext(64) + 0x02 + 16-byte tag >> 64
    assert.throws(
        () =>
            encryptAes128gcm(Buffer.from(big), V.uaPublic, V.auth, {
                serverPrivateKey: dec(V.asPrivate),
                salt: dec(V.salt),
                recordSize: rs
            }),
        /too large for a single 64-byte record/
    );
    // A payload that fits the same record size still encrypts (guard isn't over-eager).
    assert.ok(
        encryptAes128gcm(Buffer.from("hi"), V.uaPublic, V.auth, {
            serverPrivateKey: dec(V.asPrivate),
            salt: dec(V.salt),
            recordSize: rs
        }).body.length > 0
    );
});

test("generateVapidKeys yields a 65-byte uncompressed point; vapidAuthorization signs a verifiable ES256 JWT", () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const pub = dec(publicKey);
    assert.equal(pub.length, 65);
    assert.equal(pub[0], 4);

    const header = vapidAuthorization({
        endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
        subject: "mailto:me@example.com",
        publicKey,
        privateKey
    });
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    assert.ok(m, "header shape is 'vapid t=<jwt>, k=<key>'");
    assert.equal(m![2], publicKey);
    const [h, p, s] = m![1]!.split(".");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    assert.equal(claims.aud, "https://fcm.googleapis.com");
    assert.equal(claims.sub, "mailto:me@example.com");
    assert.ok(claims.exp > Math.floor(Date.now() / 1000));

    const pubKey = createPublicKey({
        key: {
            kty: "EC",
            crv: "P-256",
            x: pub.subarray(1, 33).toString("base64url"),
            y: pub.subarray(33, 65).toString("base64url")
        },
        format: "jwk"
    });
    const ok = crypto.verify(
        "sha256",
        Buffer.from(`${h}.${p}`),
        { key: pubKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(s!, "base64url")
    );
    assert.ok(ok, "VAPID JWT signature verifies against the public key");
});

test("vapidAuthorization rejects a public key that is not a 65-byte uncompressed P-256 point", () => {
    const { privateKey } = generateVapidKeys();
    const args = {
        endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
        subject: "mailto:me@example.com",
        privateKey
    };
    // Wrong length (32 bytes) — not a full point.
    assert.throws(
        () => vapidAuthorization({ ...args, publicKey: randomBytes(32).toString("base64url") }),
        /uncompressed P-256 point/
    );
    // Correct length but wrong leading byte (0x02 compressed prefix, not 0x04).
    const compressed = Buffer.concat([Buffer.from([2]), randomBytes(64)]);
    assert.throws(
        () => vapidAuthorization({ ...args, publicKey: compressed.toString("base64url") }),
        /uncompressed P-256 point/
    );
});

test("createWebPushTransport POSTs an encrypted body with VAPID + aes128gcm headers", async () => {
    let captured: any = null;
    const fetch = async (url: string, init: any) => {
        captured = { url, init };
        return { ok: true, status: 201, text: async () => "", peerAddress: "93.184.216.34" };
    };
    const { publicKey, privateKey } = generateVapidKeys();
    const transport = createWebPushTransport({
        logger: silent,
        testOnlyFetch: fetch,
        resolver: resolvePublic,
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });

    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/xyz",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };

    await transport(sub, JSON.stringify({ type: "new-message", data: {} }), { urgency: "high" });
    assert.equal(captured.url, sub.endpoint);
    assert.equal(captured.init.headers["Content-Encoding"], "aes128gcm");
    assert.match(captured.init.headers["Authorization"], /^vapid t=/);
    assert.equal(captured.init.headers["Urgency"], "high");
    assert.equal(captured.init.redirect, "manual", "the HTTP client must not auto-follow redirects");
    assert.ok(captured.init.signal instanceof AbortSignal, "the request carries a deadline signal");
    assert.ok(captured.init.body.length > 80, "binary encrypted body present");
    // The receiver can decrypt it.
    assert.equal(
        decryptAes128gcm(
            Buffer.from(captured.init.body),
            ua.getPrivateKey().toString("base64url"),
            sub.keys.auth
        ).toString("utf8"),
        JSON.stringify({ type: "new-message", data: {} })
    );
});

test("transport throws when VAPID is unconfigured and on a non-OK push response", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const privateEndpoint = "https://private-canary.example.com/s?token=webpush-secret";
    const privateBody = "attacker-controlled-secret-response /Users/alice/private-message.txt";
    const sub = {
        endpoint: privateEndpoint,
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    const { publicKey, privateKey } = generateVapidKeys();

    const noVapid = createWebPushTransport({
        logger: silent,
        testOnlyFetch: async () => ({ ok: true, status: 201, text: async () => "", peerAddress: "93.184.216.34" }),
        vapid: () => null
    });
    await assert.rejects(() => noVapid(sub, "{}", { urgency: "normal" }), /not configured/);

    const captured = recordingLogger();
    const gone = createWebPushTransport({
        logger: captured.logger,
        testOnlyFetch: async () => ({
            ok: false,
            status: 410,
            text: async () => privateBody,
            peerAddress: "93.184.216.34"
        }),
        resolver: resolvePublic,
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });
    await assert.rejects(
        () => gone(sub, "{}", { urgency: "normal" }),
        (err: unknown) => {
            // The message is nice-to-have; the load-bearing contract is the typed status the
            // registry prunes dead subscriptions on (isDeadTargetError). A regression that dropped
            // the status or threw a plain Error must fail here.
            assert.ok(err instanceof PushHttpError, "throws a typed PushHttpError, not a plain Error");
            assert.equal(err.status, 410, "carries the HTTP status for pruning");
            assert.match(err.message, /HTTP 410/);
            assert.doesNotMatch(err.message, /attacker-controlled|secret-response/);
            return true;
        }
    );
    assert.deepEqual(captured.calls, [{ message: "web push delivery rejected; status=410", args: [] }]);
    assert.ok(!JSON.stringify(captured.calls).includes(privateEndpoint));
    assert.ok(!JSON.stringify(captured.calls).includes(privateBody));
});

test("transport refuses a non-public endpoint without fetching it (audit F16 SSRF)", async () => {
    let fetched = 0;
    const { publicKey, privateKey } = generateVapidKeys();
    const transport = createWebPushTransport({
        logger: silent,
        testOnlyFetch: async () => {
            fetched++;
            return { ok: true, status: 201, text: async () => "", peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });
    const localSub = { endpoint: "https://127.0.0.1:1234/api/v1/admin/command", keys: { p256dh: "x", auth: "y" } };
    await assert.rejects(
        () => transport(localSub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "NON_PUBLIC_ADDRESS"
    );
    assert.equal(fetched, 0, "a non-public endpoint is never fetched");
});

test("transport rejects a mixed public/private DNS answer and revalidates every send", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/rebinding",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };

    let fetches = 0;
    const mixed = createWebPushTransport({
        logger: silent,
        resolver: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: "127.0.0.1", family: 4 }
        ],
        testOnlyFetch: async () => {
            fetches++;
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });
    await assert.rejects(
        () => mixed(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "NON_PUBLIC_ADDRESS"
    );
    assert.equal(fetches, 0, "one unsafe DNS answer rejects the entire target");

    let resolutions = 0;
    const rebinding = createWebPushTransport({
        logger: silent,
        resolver: async () => {
            resolutions++;
            return [{ address: resolutions === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
        },
        testOnlyFetch: async () => {
            fetches++;
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });
    await rebinding(sub, "{}", { urgency: "normal" });
    await assert.rejects(
        () => rebinding(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "NON_PUBLIC_ADDRESS"
    );
    assert.equal(resolutions, 2, "DNS is resolved immediately before every send");
    assert.equal(fetches, 1, "the rebound private address is never fetched");
});

test("transport refuses redirects, times out stalled sends, and caps error bodies", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/limits",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    const vapid = () => ({ publicKey, privateKey, subject: "mailto:me@example.com" });

    let redirectMode: unknown;
    const redirect = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        testOnlyFetch: async (_url, init) => {
            redirectMode = init.redirect;
            return { ok: false, status: 302, text: async () => "redirect refused", peerAddress: "93.184.216.34" };
        },
        vapid
    });
    await assert.rejects(
        () => redirect(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof PushHttpError && error.status === 302
    );
    assert.equal(redirectMode, "manual");

    const stalled = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        requestTimeoutMs: 5,
        testOnlyFetch: async (_url, init) =>
            new Promise((_resolve, reject) => {
                init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
                    once: true
                });
            }),
        vapid
    });
    await assert.rejects(
        () => stalled(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "TIMEOUT"
    );

    let cancelled = false;
    let reads = 0;
    const oversized = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        maxResponseBytes: 4,
        testOnlyFetch: async () => ({
            ok: false,
            status: 500,
            peerAddress: "93.184.216.34",
            body: {
                getReader: () => ({
                    read: async () => {
                        reads++;
                        return reads === 1 ? { done: false, value: new Uint8Array(5) } : { done: true };
                    },
                    cancel: async () => {
                        cancelled = true;
                    }
                }),
                cancel: async () => {
                    cancelled = true;
                }
            }
        }),
        vapid
    });
    await assert.rejects(
        () => oversized(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "RESPONSE_TOO_LARGE"
    );
    assert.equal(cancelled, true, "the response stream is cancelled as soon as its cap is crossed");
});

test("transport rejects work beyond its concurrency and queue caps", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/concurrency",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => {
        signalStarted = resolve;
    });
    let releaseFetch!: () => void;
    const release = new Promise<void>(resolve => {
        releaseFetch = resolve;
    });
    const transport = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        maxConcurrent: 1,
        maxQueued: 0,
        testOnlyFetch: async () => {
            signalStarted();
            await release;
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });

    const first = transport(sub, "{}", { urgency: "normal" });
    await started;
    await assert.rejects(
        () => transport(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "CONCURRENCY_LIMIT"
    );
    releaseFetch();
    await first;
});

test("Web Push timeouts count once, open the circuit, and recover through one probe", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/circuit",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    let now = 0;
    let fetches = 0;
    let healthy = false;
    const transport = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        requestTimeoutMs: 5,
        circuitFailureThreshold: 2,
        circuitCooldownMs: 100,
        circuitNow: () => now,
        testOnlyFetch: async () => {
            fetches += 1;
            if (!healthy) return new Promise(() => {}); // Deliberately ignores AbortSignal.
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });

    for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(
            () => transport(sub, "{}", { urgency: "normal" }),
            (error: unknown) => error instanceof OutboundRequestError && error.code === "TIMEOUT"
        );
    }
    assert.equal(fetches, 2, "each timeout is counted once; the second attempt is not blocked early");
    await assert.rejects(
        () => transport(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "CIRCUIT_OPEN"
    );
    assert.equal(fetches, 2, "an open circuit performs no request");

    now = 100;
    healthy = true;
    await transport(sub, "{}", { urgency: "normal" });
    await transport(sub, "{}", { urgency: "normal" });
    assert.equal(fetches, 4, "the successful half-open probe closes the circuit");
});

test("an oversized body is refused locally and never opens the circuit", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/oversized",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    let fetches = 0;
    const transport = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        circuitFailureThreshold: 1,
        testOnlyFetch: async () => {
            fetches += 1;
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });
    const isTooLarge = (error: unknown) => error instanceof OutboundRequestError && error.code === "REQUEST_TOO_LARGE";

    await assert.rejects(() => transport(sub, "x".repeat(4_100), { urgency: "normal" }), isTooLarge);
    assert.equal(fetches, 0, "an oversized body never reaches the network");
    await transport(sub, "{}", { urgency: "normal" });
    assert.equal(fetches, 1, "the next small push is still sent, so the circuit stayed closed");

    // The limit is exactly one aes128gcm record: the largest body that fits is still sent.
    await transport(sub, "x".repeat(4_079), { urgency: "normal" });
    assert.equal(fetches, 2);
    await assert.rejects(() => transport(sub, "x".repeat(4_080), { urgency: "normal" }), isTooLarge);
    assert.equal(fetches, 2);
});

test("Web Push request timeout fences a resolver that ignores its aborted signal", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/late-timeout-resolver",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    const resolverStarted = deferred<void>();
    const releaseResolver = deferred<readonly [{ address: string; family: 4 }]>();
    let fetchCalls = 0;
    const transport = createWebPushTransport({
        logger: silent,
        requestTimeoutMs: 5,
        resolver: async () => {
            resolverStarted.resolve();
            return await releaseResolver.promise;
        },
        testOnlyFetch: async () => {
            fetchCalls += 1;
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });

    const sending = transport(sub, "{}", { urgency: "normal" });
    await resolverStarted.promise;
    await assert.rejects(
        () => sending,
        (error: unknown) => error instanceof OutboundRequestError && error.code === "TIMEOUT"
    );
    releaseResolver.resolve([{ address: "93.184.216.34", family: 4 }]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(fetchCalls, 0, "a resolver finishing after the exposed deadline cannot invoke fetch");
    await transport.stop();
});

test("Web Push stop closes admission, aborts active work, cancels queued work, and restarts fresh", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/lifecycle",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    const activeStarted = deferred<AbortSignal>();
    let healthy = false;
    let fetchCalls = 0;
    let vapidReads = 0;
    let reentrantStop: Promise<void> | undefined;
    const transport = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        maxConcurrent: 1,
        maxQueued: 1,
        stopDrainMs: 100,
        testOnlyFetch: async (_url, init) => {
            fetchCalls += 1;
            if (healthy) {
                assert.equal(init.signal.aborted, false, "a restarted generation receives a fresh signal");
                return { ok: true, status: 201, peerAddress: "93.184.216.34" };
            }
            activeStarted.resolve(init.signal);
            return await new Promise((_resolve, reject) => {
                init.signal.addEventListener(
                    "abort",
                    () => {
                        reentrantStop = transport.stop();
                        reject(new DOMException("aborted", "AbortError"));
                    },
                    { once: true }
                );
            });
        },
        vapid: () => {
            vapidReads += 1;
            return { publicKey, privateKey, subject: "mailto:me@example.com" };
        }
    });

    const active = transport(sub, "{}", { urgency: "normal" });
    const activeSignal = await activeStarted.promise;
    const queued = transport(sub, "{}", { urgency: "normal" });
    const stopping = transport.stop();
    assert.equal(reentrantStop, stopping, "an abort listener observes the already-installed stop fence");
    assert.equal(transport.stop(), stopping, "concurrent stops return the exact same Promise");
    assert.equal(activeSignal.aborted, true, "stop aborts the active request synchronously");
    const readsAtStop = vapidReads;
    await assert.rejects(
        () => transport(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "CANCELLED"
    );
    assert.equal(vapidReads, readsAtStop, "closed admission performs no credential read");
    await completesWithin(stopping);
    const stoppedResults = await Promise.allSettled([active, queued]);
    assert.ok(
        stoppedResults.every(
            result =>
                result.status === "rejected" &&
                result.reason instanceof OutboundRequestError &&
                result.reason.code === "CANCELLED"
        ),
        "active and queued callers receive the same safe cancellation"
    );
    assert.equal(fetchCalls, 1, "queued work performs no fetch while stopping");

    healthy = true;
    await transport.start();
    await transport(sub, "{}", { urgency: "high" });
    assert.equal(fetchCalls, 2);
    await transport.stop();
});

test("Web Push snapshots mutable subscription and VAPID inputs before queueing", async () => {
    const vapidA = generateVapidKeys();
    const vapidB = generateVapidKeys();
    const liveVapid = { ...vapidA, subject: "mailto:a@example.com" };
    const blockerUa = createECDH("prime256v1");
    blockerUa.generateKeys();
    const blocker = {
        endpoint: "https://push.example.com/sub/blocker",
        keys: {
            p256dh: blockerUa.getPublicKey().toString("base64url"),
            auth: randomBytes(16).toString("base64url")
        }
    };
    const uaA = createECDH("prime256v1");
    uaA.generateKeys();
    const authA = randomBytes(16).toString("base64url");
    const mutable = {
        endpoint: "https://push.example.com/sub/snapshot-a",
        keys: { p256dh: uaA.getPublicKey().toString("base64url"), auth: authA }
    };
    const uaB = createECDH("prime256v1");
    uaB.generateKeys();
    const releaseBlocker = deferred<void>();
    const blockerStarted = deferred<void>();
    const calls: Array<{ url: string; authorization: string; urgency: string; body: Uint8Array }> = [];
    const transport = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        maxConcurrent: 1,
        maxQueued: 1,
        testOnlyFetch: async (url, init) => {
            const authorization = init.headers.Authorization;
            const urgency = init.headers.Urgency;
            assert.ok(authorization, "the request carries an Authorization header");
            assert.ok(urgency, "the request carries an Urgency header");
            calls.push({
                url,
                authorization,
                urgency,
                body: init.body
            });
            if (calls.length === 1) {
                blockerStarted.resolve();
                await releaseBlocker.promise;
            }
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => liveVapid
    });

    const first = transport(blocker, "blocker", { urgency: "normal" });
    await blockerStarted.promise;
    const mutableOpts: { urgency: "normal" | "high" } = { urgency: "high" };
    const queued = transport(mutable, "snapshot-body", mutableOpts);
    mutable.endpoint = "https://push.example.com/sub/snapshot-b";
    mutable.keys = {
        p256dh: uaB.getPublicKey().toString("base64url"),
        auth: randomBytes(16).toString("base64url")
    };
    liveVapid.publicKey = vapidB.publicKey;
    liveVapid.privateKey = vapidB.privateKey;
    liveVapid.subject = "mailto:b@example.com";
    mutableOpts.urgency = "normal";
    releaseBlocker.resolve();
    await Promise.all([first, queued]);

    assert.equal(calls[1]?.url, "https://push.example.com/sub/snapshot-a");
    assert.match(calls[1]!.authorization, new RegExp(`, k=${vapidA.publicKey}$`));
    assert.equal(calls[1]?.urgency, "high");
    const jwt = /vapid t=([^,]+), k=/.exec(calls[1]!.authorization)?.[1];
    assert.ok(jwt, "the queued request carries a VAPID JWT");
    const [header, payload, signature] = jwt.split(".");
    assert.equal(JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")).sub, "mailto:a@example.com");
    const vapidPoint = Buffer.from(vapidA.publicKey, "base64url");
    const vapidPublicKey = createPublicKey({
        key: {
            kty: "EC",
            crv: "P-256",
            x: vapidPoint.subarray(1, 33).toString("base64url"),
            y: vapidPoint.subarray(33, 65).toString("base64url")
        },
        format: "jwk"
    });
    assert.equal(
        crypto.verify(
            "sha256",
            Buffer.from(`${header}.${payload}`),
            { key: vapidPublicKey, dsaEncoding: "ieee-p1363" },
            Buffer.from(signature!, "base64url")
        ),
        true,
        "the queued JWT is signed by the snapshotted private key"
    );
    assert.equal(
        decryptAes128gcm(Buffer.from(calls[1]!.body), uaA.getPrivateKey().toString("base64url"), authA).toString(
            "utf8"
        ),
        "snapshot-body"
    );
    await transport.stop();
});

test("Web Push fences an abort-ignoring resolver before fetch and isolates restarted ownership", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const privateCanary = "PRIVATE_WEBPUSH_RESOLVER_CANARY";
    const oldSub = {
        endpoint: `https://push.example.com/sub/old?token=${privateCanary}`,
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    const freshSub = { ...oldSub, endpoint: "https://push.example.com/sub/fresh" };
    const resolverStarted = deferred<void>();
    const releaseResolver = deferred<readonly [{ address: string; family: 4 }]>();
    let resolverCalls = 0;
    let fetchCalls = 0;
    const captured = recordingLogger();
    const transport = createWebPushTransport({
        logger: captured.logger,
        resolver: async () => {
            resolverCalls += 1;
            if (resolverCalls === 1) {
                resolverStarted.resolve();
                return await releaseResolver.promise;
            }
            return [{ address: "93.184.216.34", family: 4 }];
        },
        testOnlyFetch: async () => {
            fetchCalls += 1;
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" }),
        stopDrainMs: 5
    });

    const oldSend = transport(oldSub, "{}", { urgency: "normal" });
    await resolverStarted.promise;
    await assert.rejects(() => completesWithin(transport.stop(), 250), {
        message: "web push transport shutdown did not complete"
    });
    await transport.start();
    await transport(freshSub, "{}", { urgency: "normal" });
    releaseResolver.resolve([{ address: "93.184.216.34", family: 4 }]);
    await assert.rejects(
        () => oldSend,
        (error: unknown) => error instanceof OutboundRequestError && error.code === "CANCELLED"
    );
    assert.equal(fetchCalls, 1, "late generation A DNS cannot invoke transport after B starts");
    assert.equal(JSON.stringify(captured.calls).includes(privateCanary), false);
    assert.ok(
        captured.calls.some(call => call.message === "web push transport stop drain expired; outcome=incomplete"),
        "a finite detached drain emits one fixed value-free warning"
    );
    await transport.stop();
});

test("Web Push late response settlement cannot log or mutate the restarted breaker", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/late-response",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    const oldFetchStarted = deferred<void>();
    const oldResponse = deferred<{
        ok: false;
        status: 500;
        peerAddress: string;
        body: {
            getReader(): {
                read(): Promise<{ done: boolean }>;
                cancel(): Promise<void>;
            };
            cancel(): Promise<void>;
        };
    }>();
    let fetchCalls = 0;
    let lateResponseDiscarded = false;
    const captured = recordingLogger();
    const transport = createWebPushTransport({
        logger: captured.logger,
        resolver: resolvePublic,
        maxConcurrent: 1,
        maxQueued: 1,
        testOnlyFetch: async () => {
            fetchCalls += 1;
            if (fetchCalls === 1) {
                oldFetchStarted.resolve();
                return await oldResponse.promise;
            }
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" }),
        circuitFailureThreshold: 1,
        stopDrainMs: 5
    });

    const oldSend = transport(sub, "{}", { urgency: "normal" });
    await oldFetchStarted.promise;
    await assert.rejects(() => completesWithin(transport.stop(), 250), {
        message: "web push transport shutdown did not complete"
    });
    await transport.start();
    await transport(sub, "{}", { urgency: "normal" });
    oldResponse.resolve({
        ok: false,
        status: 500,
        peerAddress: "93.184.216.34",
        body: {
            getReader: () => ({
                read: async () => ({ done: true }),
                cancel: async () => {
                    lateResponseDiscarded = true;
                }
            }),
            cancel: async () => {
                lateResponseDiscarded = true;
            }
        }
    });
    await assert.rejects(
        () => oldSend,
        (error: unknown) => error instanceof OutboundRequestError && error.code === "CANCELLED"
    );
    await transport(sub, "{}", { urgency: "normal" });
    assert.equal(fetchCalls, 3, "generation B remains healthy after A's late 500 response");
    assert.equal(lateResponseDiscarded, true, "a stale response is still safely discarded");
    assert.equal(
        captured.calls.some(call => call.message.includes("status=500")),
        false,
        "stale response details are never logged"
    );
    await transport.stop();
});

test("Web Push final stop intent defeats a start queued behind the shared stop", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/intent",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    let fetchCalls = 0;
    const transport = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        testOnlyFetch: async () => {
            fetchCalls += 1;
            return { ok: true, status: 201, peerAddress: "93.184.216.34" };
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });

    const stopping = transport.stop();
    const queuedStart = transport.start();
    assert.equal(transport.stop(), stopping);
    await Promise.all([stopping, queuedStart]);
    await assert.rejects(
        () => transport(sub, "{}", { urgency: "normal" }),
        (error: unknown) => error instanceof OutboundRequestError && error.code === "CANCELLED"
    );
    assert.equal(fetchCalls, 0);

    await transport.start();
    await transport(sub, "{}", { urgency: "normal" });
    assert.equal(fetchCalls, 1);
    await transport.stop();
});

test("Web Push honors a start requested reentrantly by an abort listener", async () => {
    const { publicKey, privateKey } = generateVapidKeys();
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const sub = {
        endpoint: "https://push.example.com/sub/reentrant-start",
        keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }
    };
    const firstFetchStarted = deferred<void>();
    let fetchCalls = 0;
    let reentrantStart: Promise<void> | undefined;
    const transport = createWebPushTransport({
        logger: silent,
        resolver: resolvePublic,
        testOnlyFetch: async (_url, init) => {
            fetchCalls += 1;
            if (fetchCalls > 1) return { ok: true, status: 201, peerAddress: "93.184.216.34" };
            firstFetchStarted.resolve();
            return await new Promise((_resolve, reject) => {
                init.signal.addEventListener(
                    "abort",
                    () => {
                        reentrantStart = transport.start();
                        reject(new DOMException("aborted", "AbortError"));
                    },
                    { once: true }
                );
            });
        },
        vapid: () => ({ publicKey, privateKey, subject: "mailto:me@example.com" })
    });

    const active = transport(sub, "{}", { urgency: "normal" });
    const activeOutcome = active.then(
        () => null,
        (error: unknown) => error
    );
    await firstFetchStarted.promise;
    const stopping = transport.stop();
    assert.ok(reentrantStart, "the abort listener synchronously requested a restart");
    await Promise.all([stopping, reentrantStart]);
    const cancelled = await activeOutcome;
    assert.ok(cancelled instanceof OutboundRequestError);
    assert.equal(cancelled.code, "CANCELLED");

    await transport(sub, "{}", { urgency: "normal" });
    assert.equal(fetchCalls, 2, "the resolved reentrant start leaves a fresh generation open");
    await transport.stop();
});

test("backend supervises Web Push after accepted producers and before config database shutdown", () => {
    const source = readFileSync(new URL("../src/backend.ts", import.meta.url), "utf8");
    const composition = readFileSync(new URL("../src/notifications/composeNotifications.ts", import.meta.url), "utf8");
    const services = source.slice(source.indexOf("services: ["), source.indexOf("hostPlatform: host"));
    const sendIdempotency = services.indexOf("sendIdempotencyRuntime.service");
    const webhook = services.indexOf("webhooks.service");
    const webpush = services.indexOf("notifications.services.webPushTransport");
    const transport = services.indexOf("httpService");
    const domainDrain = services.indexOf("messageFanout.drainService");

    assert.ok(
        [sendIdempotency, webhook, webpush, transport, domainDrain].every(index => index >= 0),
        "every lifecycle owner is present in the supervised service graph"
    );
    assert.ok(
        sendIdempotency < webhook && webhook < webpush && webpush < transport && transport < domainDrain,
        "forward order starts Web Push before direct producers and stops it after their drain"
    );
    assert.match(
        composition,
        /const webPushTransport = createWebPushTransport[\s\S]*const webPushTransportService: Service = \{[\s\S]*start: \(\) => webPushTransport\.start\(\)[\s\S]*stop: \(\) => webPushTransport\.stop\(\)/,
        "the provider and lifecycle service retain the same managed callable"
    );
});
