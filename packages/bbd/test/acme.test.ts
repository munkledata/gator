import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto, { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import {
    generateAccountKeyPem,
    loadAccountKey,
    publicJwk,
    jwkThumbprint,
    signJws,
    dns01TxtValue,
    b64url
} from "../src/networking/acme/jws";
import { AcmeClient, type AcmeFetch } from "../src/networking/acme/AcmeClient";
import { CloudflareDns01, type CfFetch } from "../src/networking/CloudflareDns01";
import { AcmeService, type AcmeSettings } from "../src/networking/AcmeService";
import {
    assertMatchingTlsPair,
    CertificateService as ProductionCertificateService,
    type TlsMaterial
} from "../src/networking/CertificateService";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const hasOpenssl = (() => {
    try {
        execFileSync("openssl", ["version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
})();
const noSleep = async (): Promise<void> => undefined;
const MATERIAL_FILE = "le-material.json";
const MATERIAL_RECORD_MAX_BYTES = 128 * 1024;

const TEST_PRIVATE_TEMPORARY_DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-private-tmp-"));
after(() => fs.rmSync(TEST_PRIVATE_TEMPORARY_DIRECTORY, { recursive: true, force: true }));

type CertificateServiceOptions = Omit<
    ConstructorParameters<typeof ProductionCertificateService>[2],
    "privateTemporaryDirectory"
>;

/** Preserve the pre-migration test call shape while keeping production scratch ownership required. */
class CertificateService extends ProductionCertificateService {
    constructor(certsDir: string, logger: Logger, options: CertificateServiceOptions = {}) {
        super(certsDir, logger, {
            ...options,
            privateTemporaryDirectory: TEST_PRIVATE_TEMPORARY_DIRECTORY
        });
    }
}

function materialRecord(material: TlsMaterial, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ version: 1, cert: material.cert, key: material.key, ...extra });
}

function currentMaterialRecord(material: TlsMaterial, directoryUrl: string): string {
    return JSON.stringify({ version: 2, directoryUrl, cert: material.cert, key: material.key });
}

function writeLegacyMaterial(directory: string, material: TlsMaterial, mode = 0o600): void {
    fs.writeFileSync(path.join(directory, "le-cert.pem"), material.cert, { mode });
    fs.writeFileSync(path.join(directory, "le-key.pem"), material.key, { mode });
}

async function completesWithin<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
            })
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}
const OUTBOUND_BODY_CANARY =
    "PRIVATE_OUTBOUND_BODY_PROSE /Users/private/token.pem https://user:password@example.test/?token=secret";
const VALID_TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDGTCCAgGgAwIBAgIUWxosEetB7CP6PwCZFdfytLZes0UwDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRYWNtZS10ZXN0LmV4YW1wbGUwHhcNMjYwODA1MTE1NzU5
WhcNMzYwODAyMTE1NzU5WjAcMRowGAYDVQQDDBFhY21lLXRlc3QuZXhhbXBsZTCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAKVpKOX4kSk4GWYo3qMoTXtT
rCws8v+ew2Bq3gGgCzjuEIYBmWgJNxN+yxjzltZIY9x4SwLOTH/HvxQhULCg8ADe
RtrznY8KY787LkM6pjeF9RRt5jOkMzUXO0d5Q9u7GCDp0UCyBHdEkngI5/DhHVHm
XfFplFLyx0sNeZcIS+lJqeNccpJCfKxoYD/dil0b5HR8p8KmOVuqYK6Ge1lqQQ29
NGtDxbfL7ooDYMmaUSGizoih9UPfX3O+nW1431woAYTTTk+4uKZ70F2aUvDZxE1h
hiUuPJ4Ipx/0HihUm2xhfyGktq0z1RwnlS1hC27DAB3jqhn5XT+5uPs1E94m4VkC
AwEAAaNTMFEwHQYDVR0OBBYEFN8g8VbM+DCJjdWxwNsluAIAlEL5MB8GA1UdIwQY
MBaAFN8g8VbM+DCJjdWxwNsluAIAlEL5MA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZI
hvcNAQELBQADggEBAHlzgu+tJnp9e2V7Ws2eU8rvyi6z4j/XL2pc3UvTr0YPomHm
YNHZTR7BOH5Moza1s+1LZzL/nTPu56naVavmG1R+AzsqoHYXDv1HmcwyLzsrXOLw
PK2F0It2U0AelqCuQKEZxUj/ANMNECE6g/tlBjsrcY6IKP6hFwJCbnmPD4Igt3G8
Mqldz8VrhNXy/CQB7cAGDlWT5iTk6rIIycH4ucV7sVn8oVJjzKFfQO+tWE1gNEtB
ueT/m+/i6pbHbaDvWm2m+era1oPqqQuQF/6zRPMxbe6cWO/2M4tk4RC0O+wiFK8E
K1piFjzQWSNEqSDeP1ygqIDpm6ume3bTYoReaFY=
-----END CERTIFICATE-----
`;

function testAcmeSettings(domain: string, overrides: Partial<AcmeSettings> = {}): AcmeSettings {
    return {
        enabled: true,
        email: "owner@example.test",
        domain,
        directoryUrl: "https://acme.test/directory",
        cloudflareToken: "offline-token",
        cloudflareZone: "example.test",
        propagationSeconds: 0,
        ...overrides
    };
}

function generateTestCertificate(
    root: string,
    name: string,
    commonName: string,
    subjectAltNames: readonly string[] = []
): TlsMaterial {
    const keyPath = path.join(root, `${name}.key.pem`);
    const certPath = path.join(root, `${name}.cert.pem`);
    const args = [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "3650",
        "-subj",
        `/CN=${commonName}`
    ];
    if (subjectAltNames.length > 0) {
        args.push("-addext", `subjectAltName=${subjectAltNames.join(",")}`);
    }
    execFileSync("openssl", args, { stdio: "ignore" });
    return {
        key: fs.readFileSync(keyPath, "utf8"),
        cert: fs.readFileSync(certPath, "utf8")
    };
}

async function inspectCachedDecision(
    material: TlsMaterial,
    settings: AcmeSettings
): Promise<{
    returned: TlsMaterial | null;
    error: unknown;
    fetches: number;
    settingsReads: number;
}> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-cached-decision-"));
    fs.writeFileSync(path.join(dir, MATERIAL_FILE), currentMaterialRecord(material, settings.directoryUrl), {
        mode: 0o600
    });
    let fetches = 0;
    let settingsReads = 0;
    const svc = new AcmeService({
        certsDir: dir,
        cert: new CertificateService(dir, silent),
        logger: silent,
        settings: () => {
            settingsReads += 1;
            return settings;
        },
        fetch: async () => {
            fetches += 1;
            throw Object.assign(new Error("offline cached-certificate issuance canary"), { code: "EOFFLINE" });
        }
    });
    let returned: TlsMaterial | null = null;
    let error: unknown;
    try {
        returned = await svc.ensure();
    } catch (caught) {
        error = caught;
    } finally {
        await svc.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    return { returned, error, fetches, settingsReads };
}

function rejectWhenAborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
        const fail = (): void => {
            reject(Object.assign(new Error(OUTBOUND_BODY_CANARY), { name: "AbortError" }));
        };
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
    });
}

function stalledBody(signal: AbortSignal, onCancel: () => void = () => undefined) {
    return {
        cancel: async (): Promise<void> => onCancel(),
        getReader: () => ({
            read: () => rejectWhenAborted(signal),
            cancel: async (): Promise<void> => onCancel()
        })
    };
}

function oneChunkBody(bytes: Uint8Array, onCancel: () => void = () => undefined) {
    let delivered = false;
    return {
        cancel: async (): Promise<void> => onCancel(),
        getReader: () => ({
            read: async () => {
                if (delivered) return { done: true };
                delivered = true;
                return { done: false, value: bytes };
            },
            cancel: async (): Promise<void> => onCancel()
        })
    };
}

function permissionMode(target: string): number {
    return fs.statSync(target).mode & 0o777;
}

interface CapturedLogCall {
    level: LogLevel;
    message: string;
    args: unknown[];
}

class CapturingLogger implements Logger {
    readonly calls: CapturedLogCall[] = [];
    readonly #onCall?: (call: CapturedLogCall) => void;

    constructor(onCall?: (call: CapturedLogCall) => void) {
        this.#onCall = onCall;
    }

    #write(level: LogLevel, message: string, args: unknown[]): void {
        const call = { level, message, args };
        this.calls.push(call);
        this.#onCall?.(call);
    }

    trace(message: string, ...args: unknown[]): void {
        this.#write("trace", message, args);
    }
    debug(message: string, ...args: unknown[]): void {
        this.#write("debug", message, args);
    }
    info(message: string, ...args: unknown[]): void {
        this.#write("info", message, args);
    }
    warn(message: string, ...args: unknown[]): void {
        this.#write("warn", message, args);
    }
    error(message: string, ...args: unknown[]): void {
        this.#write("error", message, args);
    }
    fatal(message: string, ...args: unknown[]): void {
        this.#write("fatal", message, args);
    }
    child(_bindings: Record<string, unknown>): Logger {
        return this;
    }
}

const ACME_PRIVATE_CANARIES = {
    domain: "token-password-private.example.test",
    certsDirPart: "ACME_PRIVATE_CERT_PATH_violet_otter",
    directoryUrl: "https://acme.test/private?token=QUERY_CANARY/directory",
    token: "CF_TOKEN_PRIVATE_CANARY",
    zone: "ZONE_PRIVATE_CANARY.example.test",
    email: "private-account+PASSWORD_CANARY@example.test",
    message: "ACME_PRIVATE_ERROR_PROSE_silver_badger",
    key: "PRIVATE_KEY_MATERIAL_CANARY"
} as const;

function assertLoggerCallsSafe(logger: CapturingLogger, canaries: readonly string[], context: string): string {
    assert.ok(logger.calls.length > 0, `the fixture must exercise at least one retained ${context} log`);
    for (const call of logger.calls) {
        assert.deepEqual(call.args, [], `every ${context} Logger call must receive exactly one reviewed string`);
        assert.equal(typeof call.message, "string");
    }
    const reachedLogger = JSON.stringify(logger.calls);
    for (const canary of canaries) {
        assert.ok(!reachedLogger.includes(canary), `${context} log leaked private canary: ${canary}`);
    }
    return logger.calls.map(call => `${call.level}:${call.message}`).join("\n");
}

function assertAcmeLogsSafe(logger: CapturingLogger): string {
    return assertLoggerCallsSafe(logger, Object.values(ACME_PRIVATE_CANARIES), "AcmeService");
}

// A single ACME-style response (always carries a replay-nonce so #post can proceed).
const acmeRes = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const h = new Map(
        Object.entries({ "replay-nonce": "nonce-" + Math.floor(performance.now()), ...headers }).map(([k, v]) => [
            k.toLowerCase(),
            v
        ])
    );
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return {
        ok: status < 400,
        status,
        headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null },
        json: async () => JSON.parse(text),
        text: async () => text
    };
};
// A Cloudflare-style response (ok=true; the caller decides success via the body).
const cfRes = (body: unknown, ok = true, status = 200) => ({
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
});

// ---------- JWS / thumbprint ----------

test("jwkThumbprint is stable and dns01TxtValue follows the RFC formula", () => {
    const key = loadAccountKey(generateAccountKeyPem());
    const jwk = publicJwk(key);
    const tp1 = jwkThumbprint(jwk);
    const tp2 = jwkThumbprint(publicJwk(key));
    assert.equal(tp1, tp2, "thumbprint is deterministic");
    assert.equal(tp1.length, 43, "sha256 base64url is 43 chars");

    const expected = b64url(createHash("sha256").update(`mytoken.${tp1}`).digest());
    assert.equal(dns01TxtValue("mytoken", tp1), expected);
});

test("signJws produces an ES256 signature verifiable with the public key", () => {
    const key = loadAccountKey(generateAccountKeyPem());
    const jwk = publicJwk(key);
    const jws = signJws({ key, url: "https://acme/x", nonce: "nonce1", jwk, payload: { hello: "world" } });
    assert.ok(jws.protected && jws.payload && jws.signature);
    const ok = crypto.verify(
        "sha256",
        Buffer.from(`${jws.protected}.${jws.payload}`),
        { key: crypto.createPublicKey(key), dsaEncoding: "ieee-p1363" },
        Buffer.from(jws.signature, "base64url")
    );
    assert.ok(ok, "signature verifies");
    // POST-as-GET => empty payload segment.
    assert.equal(signJws({ key, url: "u", nonce: "n", kid: "acct", payload: "" }).payload, "");
});

// ---------- A scripted ACME server over an injected fetch ----------

function makeAcmeFetch(
    opts: {
        authzPollStatus?: string;
        orderStatus?: string;
        certificatePem?: string;
    } = {}
) {
    const authzPollStatus = opts.authzPollStatus ?? "valid";
    const orderStatus = opts.orderStatus ?? "valid";
    const base = "https://acme.test";
    const counts: Record<string, number> = {};
    const hit = (k: string): number => (counts[k] = (counts[k] ?? 0) + 1);
    const res = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        const h = new Map(
            Object.entries({ "replay-nonce": "nonce-" + Math.floor(performance.now()), ...headers }).map(([k, v]) => [
                k.toLowerCase(),
                v
            ])
        );
        const text = typeof body === "string" ? body : JSON.stringify(body);
        return {
            ok: status < 400,
            status,
            headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null },
            json: async () => JSON.parse(text),
            text: async () => text
        };
    };
    const fetch: AcmeFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (url.endsWith("/directory"))
            return res(200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order` });
        if (url.endsWith("/nonce") && method === "HEAD") return res(204, "");
        if (url.endsWith("/acct")) return res(201, { status: "valid" }, { location: `${base}/acct/1` });
        if (url.endsWith("/order"))
            return res(
                201,
                { status: "pending", authorizations: [`${base}/authz/1`], finalize: `${base}/finalize/1` },
                { location: `${base}/order/1` }
            );
        if (url.endsWith("/authz/1")) {
            // First call returns the challenge; subsequent polls return valid.
            return hit("authz") === 1
                ? res(200, {
                      status: "pending",
                      identifier: { type: "dns", value: "gator.example.com" },
                      challenges: [{ type: "dns-01", url: `${base}/chal/1`, token: "challtoken", status: "pending" }]
                  })
                : res(200, { status: authzPollStatus });
        }
        if (url.endsWith("/chal/1")) return res(200, { status: "pending" });
        if (url.endsWith("/finalize/1")) return res(200, { status: "processing" });
        if (url.endsWith("/order/1"))
            return orderStatus === "valid"
                ? res(200, { status: "valid", certificate: `${base}/cert/1` })
                : res(200, { status: orderStatus });
        if (url.endsWith("/cert/1")) return res(200, opts.certificatePem ?? VALID_TEST_CERT_PEM);
        return res(404, { detail: "not found" });
    };
    return { fetch, base };
}

test("AcmeClient drives directory -> account -> order -> dns-01 -> finalize -> cert", async () => {
    const { fetch } = makeAcmeFetch();
    const client = new AcmeClient({
        fetch,
        accountKey: loadAccountKey(generateAccountKeyPem()),
        directoryUrl: "https://acme.test/directory"
    });

    const kid = await client.registerAccount("me@example.com");
    assert.match(kid, /acct\/1$/);
    const order = await client.newOrder(["gator.example.com"]);
    assert.equal(order.authorizations.length, 1);

    const { challenge, domain } = await client.getDns01Challenge(order.authorizations[0]!);
    assert.equal(challenge.type, "dns-01");
    assert.equal(domain, "gator.example.com");
    assert.equal(client.dns01Value(challenge.token).length, 43);

    await client.submitChallenge(challenge.url);
    const authz = await client.pollStatus(order.authorizations[0]!, { sleep: noSleep });
    assert.equal(authz.status, "valid");

    const finalOrder = await (async () => {
        await client.finalize(order.finalize, "Zm9v");
        return client.pollStatus(order.url, { sleep: noSleep });
    })();
    assert.equal(finalOrder.status, "valid");
    assert.ok(finalOrder.certificate, "valid order includes a certificate URL");
    const pem = await client.downloadCertificate(finalOrder.certificate);
    assert.match(pem, /BEGIN CERTIFICATE/);
});

// A minimal fetch that satisfies directory + nonce + account so a bare AcmeClient can
// register (setting its kid) and then exercise one specific endpoint via `handler`.
function makeClientFetch(handler: AcmeFetch): { fetch: AcmeFetch; base: string } {
    const base = "https://acme.test";
    const fetch: AcmeFetch = async (url, init) => {
        if (url.endsWith("/directory"))
            return acmeRes(200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order` });
        if (url.endsWith("/nonce")) return acmeRes(204, "");
        if (url.endsWith("/acct")) return acmeRes(201, { status: "valid" }, { location: `${base}/acct/1` });
        return handler(url, init);
    };
    return { fetch, base };
}

const newClient = (fetch: AcmeFetch, base: string) =>
    new AcmeClient({ fetch, accountKey: loadAccountKey(generateAccountKeyPem()), directoryUrl: `${base}/directory` });

test("AcmeClient rejects unsafe configured/provider URLs and never fetches them", async () => {
    const key = loadAccountKey(generateAccountKeyPem());
    assert.throws(
        () =>
            new AcmeClient({
                fetch: async () => acmeRes(500, {}),
                accountKey: key,
                directoryUrl: "http://127.0.0.1/private?token=must-not-leak"
            }),
        error => {
            assert.equal((error as Error).message, "ACME request failed; operation=directory; code=INVALID_URL");
            assert.ok(!(error as Error).message.includes("127.0.0.1"));
            return true;
        }
    );

    const requests: string[] = [];
    const fetch: AcmeFetch = async url => {
        requests.push(url);
        return acmeRes(200, {
            newNonce: "http://127.0.0.1/private-nonce",
            newAccount: "https://other-origin.example/account",
            newOrder: "https://acme.test/order"
        });
    };
    const client = new AcmeClient({
        fetch,
        accountKey: key,
        directoryUrl: "https://acme.test/directory"
    });
    await assert.rejects(client.registerAccount("me@example.com"), error => {
        assert.equal(
            (error as Error).message,
            "ACME request failed; operation=directory; status=200; code=INVALID_RESPONSE"
        );
        assert.ok(!(error as Error).message.includes("127.0.0.1"));
        assert.ok(!(error as Error).message.includes("other-origin"));
        return true;
    });
    assert.deepEqual(requests, ["https://acme.test/directory"]);
});

test("AcmeClient requires manual redirects and rejects a fetch that follows one", async () => {
    let redirectMode: string | undefined;
    const fetch: AcmeFetch = async (_url, init) => {
        redirectMode = init?.redirect;
        return {
            ...acmeRes(200, {
                newNonce: "https://acme.test/nonce",
                newAccount: "https://acme.test/account",
                newOrder: "https://acme.test/order"
            }),
            url: "https://redirected.example/private?token=must-not-leak"
        };
    };
    const client = newClient(fetch, "https://acme.test");

    await assert.rejects(client.registerAccount("me@example.com"), error => {
        assert.equal(
            (error as Error).message,
            "ACME request failed; operation=directory; status=200; code=UNEXPECTED_REDIRECT"
        );
        assert.ok(!(error as Error).message.includes("redirected.example"));
        return true;
    });
    assert.equal(redirectMode, "manual");
});

test("AcmeClient keeps the trusted order Location when a body supplies its own URL", async () => {
    const privateBodyUrl = "http://127.0.0.1/private-order?token=must-not-leak";
    const { fetch, base } = makeClientFetch(async url =>
        url.endsWith("/order")
            ? acmeRes(
                  201,
                  {
                      url: privateBodyUrl,
                      status: "pending",
                      authorizations: [`${base}/authz/1`],
                      finalize: `${base}/finalize/1`
                  },
                  { location: `${base}/order/trusted` }
              )
            : acmeRes(404, {})
    );
    const client = newClient(fetch, base);
    await client.registerAccount("me@example.com");

    const order = await client.newOrder(["example.com"]);
    assert.equal(order.url, `${base}/order/trusted`);
    assert.notEqual(order.url, privateBodyUrl);
});

test("AcmeClient rejects malformed certificate bodies with a fixed error", async () => {
    const privateCertificateBody =
        "PRIVATE_CERT_RESPONSE /Users/private/key.pem https://user:password@example.test/?token=secret";
    const { fetch, base } = makeClientFetch(async url =>
        url.endsWith("/cert/invalid")
            ? acmeRes(200, `-----BEGIN CERTIFICATE-----\n${privateCertificateBody}\n-----END CERTIFICATE-----\n`)
            : acmeRes(404, {})
    );
    const client = newClient(fetch, base);
    await client.registerAccount("me@example.com");

    await assert.rejects(client.downloadCertificate(`${base}/cert/invalid`), error => {
        assert.equal(
            (error as Error).message,
            "ACME request failed; operation=signed_post; status=200; code=INVALID_RESPONSE"
        );
        assert.ok(!(error as Error).message.includes(privateCertificateBody));
        return true;
    });
});

test("AcmeClient.pollStatus rejects after exhausting attempts on a stuck (always-pending) resource", async () => {
    const { fetch, base } = makeClientFetch(async url =>
        url.endsWith("/authz/stuck") ? acmeRes(200, { status: "pending" }) : acmeRes(404, { detail: "not found" })
    );
    const client = newClient(fetch, base);
    await client.registerAccount("me@example.com");
    await assert.rejects(
        () => client.pollStatus(`${base}/authz/stuck`, { attempts: 2, sleep: noSleep }),
        /polling timed out/
    );
});

test("AcmeClient.getDns01Challenge rejects when the authorization offers no dns-01 challenge", async () => {
    const { fetch, base } = makeClientFetch(async url =>
        url.endsWith("/authz/http")
            ? acmeRes(200, {
                  identifier: { type: "dns", value: "gator.example.com" },
                  challenges: [{ type: "http-01", url: `${base}/chal/http`, token: "t", status: "pending" }]
              })
            : acmeRes(404, { detail: "not found" })
    );
    const client = newClient(fetch, base);
    await client.registerAccount("me@example.com");
    await assert.rejects(
        () => client.getDns01Challenge(`${base}/authz/http`),
        /operation=signed_post; status=200; code=INVALID_RESPONSE/
    );
});

test("AcmeClient.#post retries once on badNonce and safely classifies other non-ok errors", async () => {
    // badNonce on the first POST to /chal/1 -> one retry -> success.
    let chalPosts = 0;
    {
        const { fetch, base } = makeClientFetch(async url => {
            if (url.endsWith("/chal/1")) {
                chalPosts++;
                return chalPosts === 1
                    ? acmeRes(400, { type: "urn:ietf:params:acme:error:badNonce", detail: "bad nonce, retry" })
                    : acmeRes(200, { status: "pending" });
            }
            return acmeRes(404, { detail: "not found" });
        });
        const client = newClient(fetch, base);
        await client.registerAccount("me@example.com");
        await client.submitChallenge(`${base}/chal/1`);
        assert.equal(chalPosts, 2, "badNonce triggered exactly one retry");
    }
    // A non-badNonce error keeps fixed operation/status metadata without CA-controlled prose.
    {
        const hostileDetail =
            `${ACME_PRIVATE_CANARIES.message} ${ACME_PRIVATE_CANARIES.directoryUrl} ` +
            `${ACME_PRIVATE_CANARIES.domain} ${ACME_PRIVATE_CANARIES.token}`;
        const { fetch, base } = makeClientFetch(async url =>
            url.endsWith("/chal/2") ? acmeRes(403, { detail: hostileDetail }) : acmeRes(404, { detail: "not found" })
        );
        const client = newClient(fetch, base);
        await client.registerAccount("me@example.com");
        await assert.rejects(
            () => client.submitChallenge(`${base}/chal/2`),
            error => {
                assert.equal(
                    (error as Error).message,
                    "ACME request failed; operation=signed_post; status=403; code=ACME_REJECTED"
                );
                assert.equal((error as { status?: number }).status, 403);
                assert.ok(!(error as Error).message.includes(hostileDetail));
                return true;
            }
        );
    }
});

test("AcmeClient aborts a fetch that exceeds its wall-clock deadline", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetch: AcmeFetch = async (_url, init) => {
        requestSignal = init?.signal;
        assert.ok(requestSignal, "every ACME fetch receives a cancellation signal");
        return rejectWhenAborted(requestSignal);
    };
    const client = new AcmeClient({
        fetch,
        accountKey: loadAccountKey(generateAccountKeyPem()),
        directoryUrl: ACME_PRIVATE_CANARIES.directoryUrl,
        requestTimeoutMs: 10
    });

    await assert.rejects(client.registerAccount(ACME_PRIVATE_CANARIES.email), error => {
        assert.equal((error as Error).message, "ACME request failed; operation=directory; code=TIMEOUT");
        assert.equal((error as { code?: string }).code, "ETIMEDOUT");
        assert.ok(!(error as Error).message.includes(ACME_PRIVATE_CANARIES.directoryUrl));
        return true;
    });
    assert.equal(requestSignal?.aborted, true);
});

test("AcmeClient keeps the deadline active while a response body stalls", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetch: AcmeFetch = async (_url, init) => {
        requestSignal = init?.signal;
        assert.ok(requestSignal, "the body is tied to the request cancellation signal");
        return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            body: stalledBody(requestSignal),
            json: async () => {
                throw new Error("unbounded json() must not be used");
            },
            text: async () => {
                throw new Error("unbounded text() must not be used when a stream exists");
            }
        };
    };
    const client = new AcmeClient({
        fetch,
        accountKey: loadAccountKey(generateAccountKeyPem()),
        directoryUrl: "https://acme.test/directory",
        requestTimeoutMs: 10
    });

    await assert.rejects(client.registerAccount("me@example.com"), /operation=directory; code=TIMEOUT/);
    assert.equal(requestSignal?.aborted, true);
});

test("AcmeClient cancels an oversized response without reflecting its contents", async () => {
    let cancelled = false;
    const fetch: AcmeFetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: oneChunkBody(Buffer.from(OUTBOUND_BODY_CANARY), () => (cancelled = true)),
        json: async () => {
            throw new Error("unbounded json() must not be used");
        },
        text: async () => {
            throw new Error("unbounded text() must not be used when a stream exists");
        }
    });
    const client = new AcmeClient({
        fetch,
        accountKey: loadAccountKey(generateAccountKeyPem()),
        directoryUrl: "https://acme.test/directory",
        maxResponseBytes: 16
    });

    await assert.rejects(client.registerAccount("me@example.com"), error => {
        assert.equal((error as Error).message, "ACME request failed; operation=directory; code=RESPONSE_TOO_LARGE");
        assert.ok(!(error as Error).message.includes(OUTBOUND_BODY_CANARY));
        return true;
    });
    assert.equal(cancelled, true, "the oversized stream reader is cancelled at the cap");
});

test("AcmeClient cancels an HTTP error body without reading hostile prose", async () => {
    let cancelled = false;
    const fetch: AcmeFetch = async () => ({
        ok: false,
        status: 502,
        headers: { get: () => null },
        body: {
            cancel: async () => {
                cancelled = true;
            },
            getReader: () => {
                throw new Error("a non-success directory body must not be read");
            }
        },
        json: async () => {
            throw new Error(OUTBOUND_BODY_CANARY);
        },
        text: async () => OUTBOUND_BODY_CANARY
    });
    const client = new AcmeClient({
        fetch,
        accountKey: loadAccountKey(generateAccountKeyPem()),
        directoryUrl: ACME_PRIVATE_CANARIES.directoryUrl
    });

    await assert.rejects(client.registerAccount(ACME_PRIVATE_CANARIES.email), error => {
        assert.equal((error as Error).message, "ACME request failed; operation=directory; status=502; code=HTTP_ERROR");
        assert.ok(!(error as Error).message.includes(OUTBOUND_BODY_CANARY));
        return true;
    });
    assert.equal(cancelled, true);
});

// ---------- Cloudflare DNS-01 ----------

const CLOUDFLARE_DNS_PRIVATE_CANARIES = {
    domain: "token-password-private.cloudflare-dns.example.test",
    zone: "PRIVATE_CLOUDFLARE_ZONE.example.test",
    token: "PRIVATE_CLOUDFLARE_API_TOKEN",
    challenge: "PRIVATE_DNS_CHALLENGE_VALUE",
    zoneId: "PRIVATE_CLOUDFLARE_ZONE_ID",
    recordId: "PRIVATE_CLOUDFLARE_RECORD_ID",
    path: "/Users/private/cloudflare/PRIVATE_DNS_PATH_CANARY.pem",
    url: "https://private-user:private-password@cloudflare.test/private?token=PRIVATE_QUERY_CANARY",
    message: "PRIVATE_CLOUDFLARE_ERROR_PROSE_scarlet_fox"
} as const;

function makeCfFetch() {
    const calls: { method: string; url: string }[] = [];
    const res = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body)
    });
    const fetch: CfFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url });
        if (url.includes("/zones?name=")) return res({ success: true, result: [{ id: "zone1" }] });
        if (url.includes("/dns_records?type=TXT")) return res({ success: true, result: [] });
        if (url.endsWith("/dns_records") && method === "POST") return res({ success: true, result: { id: "txt1" } });
        if (url.includes("/dns_records/txt1") && method === "DELETE") return res({ success: true, result: {} });
        return res({ success: true, result: [] });
    };
    return { fetch, calls };
}

test("CloudflareDns01 creates and removes the _acme-challenge TXT record", async () => {
    const cf = makeCfFetch();
    const dns = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch: cf.fetch, logger: silent });
    const id = await dns.setChallenge("gator.example.com", "txtvalue");
    assert.equal(id, "txt1");
    await dns.removeChallenge(id);
    assert.ok(
        cf.calls.some(c => c.method === "POST" && c.url.endsWith("/dns_records")),
        "created the record"
    );
    assert.ok(
        cf.calls.some(c => c.method === "DELETE" && c.url.includes("/dns_records/txt1")),
        "deleted the record"
    );
});

test("CloudflareDns01 preserves pre-existing TXT records and refuses unowned cleanup ids", async () => {
    const calls: { method: string; url: string }[] = [];
    const fetch: CfFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        calls.push({ method, url });
        if (url.includes("/zones?name=")) return cfRes({ success: true, result: [{ id: "zone1" }] });
        if (url.endsWith("/dns_records") && method === "POST") {
            return cfRes({ success: true, result: { id: "owned-txt" } });
        }
        if (url.includes("/dns_records/owned-txt") && method === "DELETE") {
            return cfRes({ success: true, result: {} });
        }
        throw new Error(`unexpected Cloudflare request: ${method}`);
    };
    const dns = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch });

    const ownedId = await dns.setChallenge("gator.example.com", "txtvalue");
    await dns.removeChallenge("pre-existing-txt");
    assert.equal(
        calls.some(call => call.url.includes("dns_records?type=TXT")),
        false,
        "challenge setup must not enumerate records it does not own"
    );
    assert.equal(
        calls.some(call => call.method === "DELETE" && call.url.includes("pre-existing-txt")),
        false,
        "an unowned record id must never reach DELETE"
    );

    await dns.removeChallenge(ownedId);
    const deletes = calls.filter(call => call.method === "DELETE");
    assert.deepEqual(
        deletes.map(call => new URL(call.url).pathname.split("/").at(-1)),
        ["owned-txt"]
    );
});

test("CloudflareDns01 coalesces concurrent cleanup and removes each owned id at most once", async () => {
    let releaseDelete!: () => void;
    const deleteBlocked = new Promise<void>(resolve => (releaseDelete = resolve));
    let deleteStarted!: () => void;
    const started = new Promise<void>(resolve => (deleteStarted = resolve));
    let deleteCalls = 0;
    const fetch: CfFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (url.includes("/zones?name=")) return cfRes({ success: true, result: [{ id: "zone1" }] });
        if (url.endsWith("/dns_records") && method === "POST") {
            return cfRes({ success: true, result: { id: "owned-txt" } });
        }
        if (url.includes("/dns_records/owned-txt") && method === "DELETE") {
            deleteCalls += 1;
            deleteStarted();
            await deleteBlocked;
            return cfRes({ success: true, result: {} });
        }
        throw new Error(`unexpected Cloudflare request: ${method}`);
    };
    const dns = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch });
    const ownedId = await dns.setChallenge("gator.example.com", "txtvalue");

    const first = dns.removeChallenge(ownedId);
    await started;
    const second = dns.removeChallenge(ownedId);
    assert.equal(deleteCalls, 1);
    releaseDelete();
    await Promise.all([first, second]);
    await dns.removeChallenge(ownedId);
    assert.equal(deleteCalls, 1, "successful cleanup revokes local ownership of the id");
});

test("CloudflareDns01 safely classifies zone-not-found and API-failure errors", async () => {
    // No zone matches the token -> fixed, non-reflective classification.
    const notFound: CfFetch = async () => cfRes({ success: true, result: [] });
    const dns1 = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch: notFound, logger: silent });
    await assert.rejects(
        () => dns1.setChallenge("gator.example.com", "txtvalue"),
        /operation=zone_lookup; code=ZONE_NOT_FOUND/
    );

    // Zone resolves but record creation returns success:false. Keep only an integer provider code.
    let createAttempts = 0;
    const apiFail: CfFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (url.includes("/zones?name=")) return cfRes({ success: true, result: [{ id: "zone1" }] });
        if (url.includes("/dns_records?type=TXT")) return cfRes({ success: true, result: [] });
        if (url.endsWith("/dns_records") && method === "POST") {
            createAttempts += 1;
            return cfRes({
                success: false,
                errors: [{ code: 9109, message: CLOUDFLARE_DNS_PRIVATE_CANARIES.message }]
            });
        }
        return cfRes({ success: true, result: [] });
    };
    const dns2 = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch: apiFail, logger: silent });
    await assert.rejects(
        () => dns2.setChallenge("gator.example.com", "txtvalue"),
        error => {
            assert.equal(
                (error as Error).message,
                "Cloudflare DNS request failed; operation=record_create; status=200; " +
                    "code=API_REJECTED; provider_code=9109"
            );
            assert.ok(!(error as Error).message.includes(CLOUDFLARE_DNS_PRIVATE_CANARIES.message));
            return true;
        }
    );
    assert.equal(createAttempts, 1, "a failed challenge mutation is never retried");
});

test("CloudflareDns01 validates provider shapes without crossing mutation ownership fences", async () => {
    const invalidZoneBodies: unknown[] = [
        null,
        [],
        {},
        { success: "true", result: [{ id: "zone1" }] },
        { success: true, result: {} },
        { success: true, result: [null] },
        { success: true, result: [{ id: 7 }] }
    ];
    for (const body of invalidZoneBodies) {
        const methods: string[] = [];
        const fetch: CfFetch = async (_url, init) => {
            methods.push(init?.method ?? "GET");
            return cfRes(body);
        };
        const dns = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch });
        await assert.rejects(dns.setChallenge("gator.example.com", "txtvalue"), error => {
            assert.equal((error as { code?: string }).code, "INVALID_RESPONSE");
            assert.match((error as Error).message, /operation=zone_lookup/);
            assert.ok(!(error as Error).message.includes(CLOUDFLARE_DNS_PRIVATE_CANARIES.message));
            return true;
        });
        assert.deepEqual(methods, ["GET"], "malformed zone data cannot reach record creation");
    }

    const invalidCreateBodies: unknown[] = [
        { success: true },
        { success: true, result: [] },
        { success: true, result: {} },
        { success: true, result: { id: 7 } }
    ];
    for (const body of invalidCreateBodies) {
        const methods: string[] = [];
        const fetch: CfFetch = async (url, init) => {
            const method = init?.method ?? "GET";
            methods.push(method);
            if (url.includes("/zones?name=")) {
                return cfRes({ success: true, result: [{ id: "zone1" }] });
            }
            return cfRes(body);
        };
        const dns = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch });
        await assert.rejects(dns.setChallenge("gator.example.com", "txtvalue"), error => {
            assert.equal((error as { code?: string }).code, "INVALID_RESPONSE");
            assert.match((error as Error).message, /operation=record_create/);
            return true;
        });
        assert.deepEqual(methods, ["GET", "POST"], "a malformed create acknowledgement is not retried");
        await dns.removeChallenge("untrusted-provider-id");
        assert.deepEqual(methods, ["GET", "POST"], "malformed create data grants no cleanup ownership");
    }

    const rejected: CfFetch = async url => {
        if (url.includes("/zones?name=")) {
            return cfRes({ success: true, result: [{ id: "zone1" }] });
        }
        return cfRes({
            success: false,
            errors: [{ code: "9109", message: CLOUDFLARE_DNS_PRIVATE_CANARIES.message }]
        });
    };
    const rejectedDns = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch: rejected });
    await assert.rejects(rejectedDns.setChallenge("gator.example.com", "txtvalue"), error => {
        assert.equal((error as { code?: string }).code, "API_REJECTED");
        assert.ok(!(error as Error).message.includes("provider_code="), "string codes are not coerced");
        assert.ok(!(error as Error).message.includes(CLOUDFLARE_DNS_PRIVATE_CANARIES.message));
        return true;
    });

    let deleteAttempts = 0;
    const additiveFetch: CfFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (url.includes("/zones?name=")) {
            return cfRes({ success: true, result: [{ id: "zone1", added: true }], added: true });
        }
        if (url.endsWith("/dns_records") && method === "POST") {
            return cfRes({ success: true, result: { id: "owned-txt", added: true }, added: true });
        }
        if (url.includes("/dns_records/owned-txt") && method === "DELETE") {
            deleteAttempts += 1;
            return deleteAttempts === 1 ? cfRes({ result: {}, added: true }) : cfRes({ success: true, added: true });
        }
        throw new Error(`unexpected Cloudflare request: ${method}`);
    };
    const additiveDns = new CloudflareDns01({
        token: "cf-token",
        zone: "example.com",
        fetch: additiveFetch,
        logger: silent
    });
    const ownedId = await additiveDns.setChallenge("gator.example.com", "txtvalue");
    assert.equal(ownedId, "owned-txt", "unrelated additive fields remain compatible");
    await additiveDns.removeChallenge(ownedId);
    assert.equal(deleteAttempts, 1, "malformed delete acknowledgement keeps local ownership");
    await additiveDns.removeChallenge(ownedId);
    await additiveDns.removeChallenge(ownedId);
    assert.equal(deleteAttempts, 2, "exact success removes ownership after one explicit retry");
});

test("CloudflareDns01 aborts a hung fetch with a fixed timeout error", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetch: CfFetch = async (_url, init) => {
        requestSignal = init?.signal;
        assert.ok(requestSignal, "every Cloudflare DNS fetch receives a cancellation signal");
        return rejectWhenAborted(requestSignal);
    };
    const dns = new CloudflareDns01({
        token: CLOUDFLARE_DNS_PRIVATE_CANARIES.token,
        zone: CLOUDFLARE_DNS_PRIVATE_CANARIES.zone,
        fetch,
        requestTimeoutMs: 10
    });

    await assert.rejects(
        dns.setChallenge(CLOUDFLARE_DNS_PRIVATE_CANARIES.domain, CLOUDFLARE_DNS_PRIVATE_CANARIES.challenge),
        error => {
            assert.equal(
                (error as Error).message,
                "Cloudflare DNS request failed; operation=zone_lookup; code=TIMEOUT"
            );
            assert.equal((error as { code?: string }).code, "ETIMEDOUT");
            for (const canary of Object.values(CLOUDFLARE_DNS_PRIVATE_CANARIES)) {
                assert.ok(!(error as Error).message.includes(canary));
            }
            return true;
        }
    );
    assert.equal(requestSignal?.aborted, true);
});

test("CloudflareDns01 times out while a successful response body stalls", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetch: CfFetch = async (_url, init) => {
        requestSignal = init?.signal;
        assert.ok(requestSignal);
        return {
            ok: true,
            status: 200,
            body: stalledBody(requestSignal),
            json: async () => {
                throw new Error("unbounded json() must not be used");
            },
            text: async () => {
                throw new Error("unbounded text() must not be used when a stream exists");
            }
        };
    };
    const dns = new CloudflareDns01({
        token: "cf-token",
        zone: "example.com",
        fetch,
        requestTimeoutMs: 10
    });

    await assert.rejects(dns.setChallenge("gator.example.com", "txtvalue"), /operation=zone_lookup; code=TIMEOUT/);
    assert.equal(requestSignal?.aborted, true);
});

test("CloudflareDns01 cancels an oversized body at the configured cap", async () => {
    let cancelled = false;
    const fetch: CfFetch = async () => ({
        ok: true,
        status: 200,
        body: oneChunkBody(Buffer.from(OUTBOUND_BODY_CANARY), () => (cancelled = true)),
        json: async () => {
            throw new Error("unbounded json() must not be used");
        },
        text: async () => {
            throw new Error("unbounded text() must not be used when a stream exists");
        }
    });
    const dns = new CloudflareDns01({
        token: CLOUDFLARE_DNS_PRIVATE_CANARIES.token,
        zone: CLOUDFLARE_DNS_PRIVATE_CANARIES.zone,
        fetch,
        maxResponseBytes: 16
    });

    await assert.rejects(
        dns.setChallenge(CLOUDFLARE_DNS_PRIVATE_CANARIES.domain, CLOUDFLARE_DNS_PRIVATE_CANARIES.challenge),
        error => {
            assert.equal(
                (error as Error).message,
                "Cloudflare DNS request failed; operation=zone_lookup; code=RESPONSE_TOO_LARGE"
            );
            assert.ok(!(error as Error).message.includes(OUTBOUND_BODY_CANARY));
            return true;
        }
    );
    assert.equal(cancelled, true);
});

test("CloudflareDns01 cancels non-success bodies without reading hostile prose", async () => {
    let cancelled = false;
    const fetch: CfFetch = async () => ({
        ok: false,
        status: 403,
        body: {
            cancel: async () => {
                cancelled = true;
            },
            getReader: () => {
                throw new Error("non-success Cloudflare bodies must not be read");
            }
        },
        json: async () => {
            throw new Error(OUTBOUND_BODY_CANARY);
        },
        text: async () => OUTBOUND_BODY_CANARY
    });
    const dns = new CloudflareDns01({
        token: CLOUDFLARE_DNS_PRIVATE_CANARIES.token,
        zone: CLOUDFLARE_DNS_PRIVATE_CANARIES.zone,
        fetch
    });

    await assert.rejects(
        dns.setChallenge(CLOUDFLARE_DNS_PRIVATE_CANARIES.domain, CLOUDFLARE_DNS_PRIVATE_CANARIES.challenge),
        error => {
            assert.equal(
                (error as Error).message,
                "Cloudflare DNS request failed; operation=zone_lookup; status=403; code=HTTP_ERROR"
            );
            assert.ok(!(error as Error).message.includes(OUTBOUND_BODY_CANARY));
            return true;
        }
    );
    assert.equal(cancelled, true);
});

test("CloudflareDns01 logs fixed outcomes without private challenge or error data", async () => {
    const logger = new CapturingLogger();
    const requests: { url: string; authorization?: string; body?: string }[] = [];
    const cleanupFailure = Object.assign(
        new Error(
            `${CLOUDFLARE_DNS_PRIVATE_CANARIES.message} ${CLOUDFLARE_DNS_PRIVATE_CANARIES.path} ${CLOUDFLARE_DNS_PRIVATE_CANARIES.url}`
        ),
        {
            code: "EACCES",
            path: CLOUDFLARE_DNS_PRIVATE_CANARIES.path,
            url: CLOUDFLARE_DNS_PRIVATE_CANARIES.url
        }
    );
    const fetch: CfFetch = async (url, init) => {
        requests.push({
            url,
            authorization: init?.headers?.Authorization,
            body: init?.body
        });
        if (url.includes("/zones?name=")) {
            return cfRes({ success: true, result: [{ id: CLOUDFLARE_DNS_PRIVATE_CANARIES.zoneId }] });
        }
        if (url.includes("/dns_records?type=TXT")) return cfRes({ success: true, result: [] });
        if (url.endsWith("/dns_records") && init?.method === "POST") {
            return cfRes({ success: true, result: { id: CLOUDFLARE_DNS_PRIVATE_CANARIES.recordId } });
        }
        if (init?.method === "DELETE") throw cleanupFailure;
        return cfRes({ success: false, errors: [{ message: CLOUDFLARE_DNS_PRIVATE_CANARIES.message }] });
    };
    const dns = new CloudflareDns01({
        token: CLOUDFLARE_DNS_PRIVATE_CANARIES.token,
        zone: CLOUDFLARE_DNS_PRIVATE_CANARIES.zone,
        fetch,
        logger
    });

    const recordId = await dns.setChallenge(
        CLOUDFLARE_DNS_PRIVATE_CANARIES.domain,
        CLOUDFLARE_DNS_PRIVATE_CANARIES.challenge
    );
    assert.equal(recordId, CLOUDFLARE_DNS_PRIVATE_CANARIES.recordId, "the private record id is still returned");
    await dns.removeChallenge(recordId);

    assert.ok(
        requests.some(request => request.body?.includes(CLOUDFLARE_DNS_PRIVATE_CANARIES.domain)),
        "the private challenge name still reaches Cloudflare"
    );
    assert.ok(
        requests.some(request => request.body?.includes(CLOUDFLARE_DNS_PRIVATE_CANARIES.challenge)),
        "the private challenge value still reaches Cloudflare"
    );
    assert.ok(
        requests.some(request => request.url.includes(CLOUDFLARE_DNS_PRIVATE_CANARIES.zone)),
        "the private zone still reaches lookup"
    );
    assert.ok(
        requests.some(request => request.authorization === `Bearer ${CLOUDFLARE_DNS_PRIVATE_CANARIES.token}`),
        "the private token still reaches the authorization header"
    );
    assert.ok(
        requests.some(request => request.url.includes(CLOUDFLARE_DNS_PRIVATE_CANARIES.recordId)),
        "the private record id still reaches cleanup"
    );

    const lines = assertLoggerCallsSafe(logger, Object.values(CLOUDFLARE_DNS_PRIVATE_CANARIES), "CloudflareDns01");
    assert.equal(
        lines,
        "debug:cloudflare dns challenge record created\n" + "debug:cloudflare dns challenge cleanup failed; code=EACCES"
    );
});

// ---------- Cached certificate identity ----------

test(
    "AcmeService never reuses a same-domain certificate with an unrelated private key",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-cached-pair-"));
        try {
            const first = generateTestCertificate(root, "first", "api.example.test", ["DNS:api.example.test"]);
            const second = generateTestCertificate(root, "second", "other.example.test");
            const result = await inspectCachedDecision(
                { cert: first.cert, key: second.key },
                testAcmeSettings("api.example.test")
            );
            assert.ok(result.error, "a mismatched cached pair advances to the offline issuance boundary");
            assert.equal(result.returned, null);
            assert.equal(result.fetches, 1);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService cached identity follows SAN precedence, strict wildcard and IDNA while refusing IP ownership",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-identity-"));
        try {
            const sanMaterial = generateTestCertificate(root, "san", "legacy.example.test", [
                "DNS:api.example.test",
                "DNS:*.wild.example.test",
                "DNS:xn--mnich-kva.example",
                "IP:127.0.0.1",
                "IP:2001:db8::1"
            ]);
            const cnOnlyMaterial = generateTestCertificate(root, "cn-only", "legacy.example.test");
            const partialWildcardMaterial = generateTestCertificate(root, "partial-wildcard", "ignored.example.test", [
                "DNS:f*.partial.example.test"
            ]);
            const ipCnOnlyMaterial = generateTestCertificate(root, "ip-cn-only", "127.0.0.1");

            const expectReuse = async (material: TlsMaterial, domain: string): Promise<void> => {
                const result = await inspectCachedDecision(material, testAcmeSettings(domain));
                assert.equal(result.error, undefined, `${domain} should reuse the cached material`);
                assert.deepEqual(result.returned, material, "ensure returns the checked persisted material");
                assert.equal(result.fetches, 0, "reuse performs no ACME request");
                assert.equal(result.settingsReads, 1, "one decision reads one settings snapshot");
            };
            const expectIssue = async (material: TlsMaterial, domain: string): Promise<void> => {
                const result = await inspectCachedDecision(material, testAcmeSettings(domain));
                assert.ok(result.error, `${domain} must not reuse the cached material`);
                assert.equal(result.returned, null);
                assert.equal(result.fetches, 1, "a valid configured host advances to offline issuance");
                assert.equal(result.settingsReads, 1);
            };
            const expectUnsupportedIp = async (domain: string): Promise<void> => {
                const result = await inspectCachedDecision(sanMaterial, testAcmeSettings(domain));
                assert.equal((result.error as { code?: string })?.code, "DOMAIN_INVALID");
                assert.equal(result.returned, null);
                assert.equal(result.fetches, 0, "DNS-01 rejects IP ownership before outbound I/O");
                assert.equal(result.settingsReads, 1);
            };

            await expectReuse(sanMaterial, "  API.EXAMPLE.TEST.  ");
            await expectReuse(sanMaterial, "MÜNICH.EXAMPLE.");
            await expectIssue(sanMaterial, "legacy.example.test");
            await expectReuse(cnOnlyMaterial, "LEGACY.EXAMPLE.TEST.");

            await expectReuse(sanMaterial, "one.wild.example.test");
            await expectReuse(sanMaterial, "*.WILD.EXAMPLE.TEST.");
            await expectIssue(sanMaterial, "two.one.wild.example.test");
            await expectIssue(partialWildcardMaterial, "foo.partial.example.test");

            await expectUnsupportedIp("127.0.0.1");
            await expectUnsupportedIp("[2001:DB8::1]");
            const ipCnOnly = await inspectCachedDecision(ipCnOnlyMaterial, testAcmeSettings("127.0.0.1"));
            assert.equal((ipCnOnly.error as { code?: string })?.code, "DOMAIN_INVALID");
            assert.equal(ipCnOnly.fetches, 0);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService rejects malformed identity, invalid time, and unsafe renewal settings",
    { skip: hasOpenssl ? false : "openssl not available" },
    async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-validity-"));
        try {
            const material = generateTestCertificate(root, "validity", "api.example.test", ["DNS:api.example.test"]);
            const certificate = new crypto.X509Certificate(material.cert);
            const expectOfflineIssue = async (settings: AcmeSettings, cached = material): Promise<void> => {
                const result = await inspectCachedDecision(cached, settings);
                assert.ok(result.error);
                assert.equal(result.returned, null);
                assert.equal(result.fetches, 1);
            };

            await expectOfflineIssue(testAcmeSettings("api.example.test"), {
                cert: "not a certificate",
                key: "cached-key-canary"
            });

            for (const [domain, code] of [
                ["", "DOMAIN_REQUIRED"],
                ["https://api.example.test", "DOMAIN_INVALID"],
                ["api/example.test", "DOMAIN_INVALID"],
                ["[api.example.test]", "DOMAIN_INVALID"],
                ["f*.example.test", "DOMAIN_INVALID"]
            ] as const) {
                const result = await inspectCachedDecision(material, testAcmeSettings(domain));
                assert.equal((result.error as { code?: string })?.code, code);
                assert.equal(result.fetches, 0, `${domain || "blank host"} fails before outbound I/O`);
            }

            t.mock.method(Date, "now", () => new Date(certificate.validFrom).getTime() - 1);
            await expectOfflineIssue(testAcmeSettings("api.example.test"));
            t.mock.restoreAll();

            t.mock.method(Date, "now", () => new Date(certificate.validTo).getTime());
            await expectOfflineIssue(testAcmeSettings("api.example.test"));
            t.mock.restoreAll();

            t.mock.method(Date, "now", () => new Date(certificate.validTo).getTime() - 15 * 24 * 60 * 60 * 1000);
            await expectOfflineIssue(testAcmeSettings("api.example.test"));
            t.mock.restoreAll();

            t.mock.method(Date, "now", () => Number.NaN);
            await expectOfflineIssue(testAcmeSettings("api.example.test"));
            t.mock.restoreAll();

            for (const renewDaysBefore of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
                await expectOfflineIssue(testAcmeSettings("api.example.test", { renewDaysBefore }));
            }
        } finally {
            t.mock.restoreAll();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService re-evaluates current settings for ensure and renewal, then stop ends renewal",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-current-settings-"));
        const material = generateTestCertificate(root, "current-settings", "api.example.test", [
            "DNS:api.example.test"
        ]);
        const settings = testAcmeSettings("api.example.test");
        let settingsReads = 0;
        let fetches = 0;
        let resolveFirstRenewalCheck!: () => void;
        const firstRenewalCheck = new Promise<void>(resolve => (resolveFirstRenewalCheck = resolve));
        let resolveRenewalRequest!: () => void;
        const renewalRequest = new Promise<void>(resolve => (resolveRenewalRequest = resolve));
        fs.writeFileSync(path.join(root, MATERIAL_FILE), currentMaterialRecord(material, settings.directoryUrl), {
            mode: 0o600
        });
        const svc = new AcmeService({
            certsDir: root,
            cert: new CertificateService(root, silent),
            logger: silent,
            settings: () => {
                settingsReads += 1;
                if (settingsReads === 2) resolveFirstRenewalCheck();
                return settings;
            },
            fetch: async () => {
                fetches += 1;
                resolveRenewalRequest();
                throw Object.assign(new Error("offline renewal canary"), { code: "EOFFLINE" });
            }
        });

        try {
            assert.deepEqual(await svc.ensure(), material);
            assert.equal(settingsReads, 1);

            svc.startRenewal(2);
            await completesWithin(firstRenewalCheck, 500, "matching renewal check did not run");
            assert.equal(fetches, 0, "a matching certificate does not renew");

            settings.domain = "new.example.test";
            await completesWithin(renewalRequest, 500, "changed settings did not trigger renewal");
            await svc.stop();
            const fetchesAtStop = fetches;
            await new Promise(resolve => setTimeout(resolve, 15));
            assert.equal(fetches, fetchesAtStop, "stop prevents any later renewal attempt");
        } finally {
            await svc.stop();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService rejects a conflicting in-flight settings owner before commit or reuse",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-settings-owner-"));
        const issued = generateTestCertificate(root, "settings-owner", "acme-test.example");
        const normal = makeAcmeFetch({ certificatePem: issued.cert });
        const cf = makeCfFetch();
        const settings = testAcmeSettings("acme-test.example");
        let resolveDownloadStarted!: () => void;
        const downloadStarted = new Promise<void>(resolve => (resolveDownloadStarted = resolve));
        let releaseDownload!: () => void;
        const downloadGate = new Promise<void>(resolve => (releaseDownload = resolve));
        let reloads = 0;
        const fetch: AcmeFetch = async (url, init) => {
            if (url.endsWith("/cert/1")) {
                resolveDownloadStarted();
                await downloadGate;
            }
            return normal.fetch(url, init);
        };
        const svc = new AcmeService({
            certsDir: root,
            cert: matchingCertificateStub(issued),
            logger: silent,
            fetch,
            cfFetch: cf.fetch,
            sleep: noSleep,
            settings: () => settings,
            onCert: () => (reloads += 1)
        });

        try {
            const first = svc.issue();
            const firstRejected = assert.rejects(first, error => {
                assert.equal((error as { code?: string }).code, "SETTINGS_CHANGED");
                return true;
            });
            await completesWithin(downloadStarted, 1_000, "certificate download did not start");
            settings.directoryUrl = "https://staging-acme.test/directory";

            await assert.rejects(svc.ensure(), error => {
                assert.equal((error as { code?: string }).code, "SETTINGS_CHANGED");
                return true;
            });
            releaseDownload();
            await firstRejected;

            assert.equal(reloads, 0);
            assert.equal(
                fs.existsSync(path.join(root, MATERIAL_FILE)),
                false,
                "changed directory cannot commit material"
            );
            assert.equal(fs.existsSync(path.join(root, "le-key.pem")), false);
            assert.equal(fs.existsSync(path.join(root, "le-cert.pem")), false);
        } finally {
            releaseDownload();
            await svc.stop();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("AcmeService validates a downloaded leaf before public issue writes or hot-reloads it", async () => {
    for (const [certificatePem, expectedCode] of [
        [VALID_TEST_CERT_PEM, "CERTIFICATE_INVALID"],
        ["not a certificate", "INVALID_RESPONSE"]
    ] as const) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-downloaded-identity-"));
        const acme = makeAcmeFetch({ certificatePem });
        const cf = makeCfFetch();
        let reloads = 0;
        const svc = new AcmeService({
            certsDir: root,
            cert: certificateStub(),
            logger: silent,
            fetch: acme.fetch,
            cfFetch: cf.fetch,
            sleep: noSleep,
            settings: () => testAcmeSettings("different.example.test"),
            onCert: () => (reloads += 1)
        });
        try {
            await assert.rejects(svc.issue(), error => {
                assert.equal((error as { code?: string }).code, expectedCode);
                return true;
            });
            assert.equal(reloads, 0);
            assert.equal(fs.existsSync(path.join(root, "le-key.pem")), false);
            assert.equal(fs.existsSync(path.join(root, "le-cert.pem")), false);
        } finally {
            await svc.stop();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
});

test(
    "AcmeService rejects a same-host downloaded certificate that does not match the generated key",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-downloaded-pair-"));
        try {
            const certificatePair = generateTestCertificate(root, "certificate", "api.example.test", [
                "DNS:api.example.test"
            ]);
            const keyPair = generateTestCertificate(root, "key", "other.example.test");
            const acme = makeAcmeFetch({ certificatePem: certificatePair.cert });
            const cf = makeCfFetch();
            let reloads = 0;
            const svc = new AcmeService({
                certsDir: root,
                cert: matchingCertificateStub(keyPair),
                logger: silent,
                fetch: acme.fetch,
                cfFetch: cf.fetch,
                sleep: noSleep,
                settings: () => testAcmeSettings("api.example.test"),
                onCert: () => (reloads += 1)
            });
            try {
                await assert.rejects(svc.issue(), error => {
                    assert.equal((error as { code?: string }).code, "CERTIFICATE_INVALID");
                    return true;
                });
                assert.equal(reloads, 0);
                assert.equal(fs.existsSync(path.join(root, MATERIAL_FILE)), false);
                assert.equal(fs.existsSync(path.join(root, "le-key.pem")), false);
                assert.equal(fs.existsSync(path.join(root, "le-cert.pem")), false);
            } finally {
                await svc.stop();
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

// ---------- Full AcmeService.issue orchestration ----------

test(
    "AcmeService.issue runs the dns-01 flow and persists cert/key + fires onCert",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-"));
        try {
            const issuedCertificate = generateTestCertificate(dir, "gator-issued", "gator.example.com", [
                "DNS:gator.example.com"
            ]);
            const { fetch } = makeAcmeFetch({ certificatePem: issuedCertificate.cert });
            const cf = makeCfFetch();
            let reloaded: { key: string; cert: string } | null = null;
            const svc = new AcmeService({
                certsDir: dir,
                cert: matchingCertificateStub(issuedCertificate),
                logger: silent,
                fetch,
                cfFetch: cf.fetch,
                sleep: noSleep,
                onCert: m => (reloaded = m),
                settings: () => ({
                    enabled: true,
                    email: "me@example.com",
                    domain: "gator.example.com",
                    directoryUrl: "https://acme.test/directory",
                    cloudflareToken: "cf-token",
                    cloudflareZone: "example.com",
                    propagationSeconds: 0
                })
            });

            const material = await svc.issue();
            assert.match(material.cert, /BEGIN CERTIFICATE/);
            assert.match(material.key, /PRIVATE KEY/);
            assert.ok(reloaded, "onCert hot-reload hook fired");
            // Persisted to disk (owner-only) for reuse across restarts.
            assert.equal(permissionMode(dir), 0o700);
            for (const fileName of ["acme-account.pem", MATERIAL_FILE]) {
                const filePath = path.join(dir, fileName);
                assert.ok(fs.existsSync(filePath), `${fileName} persisted`);
                assert.equal(permissionMode(filePath), 0o600, `${fileName} is owner-only`);
            }
            assert.deepEqual(
                fs.readdirSync(dir).filter(name => name.endsWith(".tmp")),
                [],
                "atomic persistence leaves no temporary material files"
            );
            assert.equal(fs.existsSync(path.join(dir, "le-key.pem")), false);
            assert.equal(fs.existsSync(path.join(dir, "le-cert.pem")), false);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, MATERIAL_FILE), "utf8")), {
                version: 2,
                directoryUrl: "https://acme.test/directory",
                cert: issuedCertificate.cert,
                key: issuedCertificate.key
            });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService rejects an oversized matching material record before persistence or onCert",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-record-write-limit-"));
        let svc: AcmeService | undefined;
        try {
            const issued = generateTestCertificate(dir, "oversized-record", "acme-test.example");
            const privateCanary = "PRIVATE_OVERSIZED_RECORD_CANARY";
            const oversized = {
                cert: issued.cert,
                key: `${issued.key}\n${privateCanary}${" ".repeat(MATERIAL_RECORD_MAX_BYTES)}`
            };
            assert.doesNotThrow(
                () => assertMatchingTlsPair(oversized),
                "trailing PEM whitespace keeps this a genuine matching pair"
            );
            assert.ok(Buffer.byteLength(materialRecord(oversized)) > MATERIAL_RECORD_MAX_BYTES);

            const { fetch } = makeAcmeFetch({ certificatePem: issued.cert });
            const cf = makeCfFetch();
            let reloads = 0;
            svc = new AcmeService({
                certsDir: dir,
                cert: matchingCertificateStub(oversized),
                logger: silent,
                fetch,
                cfFetch: cf.fetch,
                sleep: noSleep,
                settings: issueSettings,
                onCert: () => (reloads += 1)
            });

            await assert.rejects(svc.issue(), error => {
                assert.equal((error as { code?: string }).code, "CERTIFICATE_INVALID");
                assert.equal((error as Error).message, "Issued ACME certificate material is too large");
                assert.ok(!(error as Error).message.includes(privateCanary));
                assert.ok(!(error as Error).message.includes(dir));
                return true;
            });
            assert.equal(fs.existsSync(path.join(dir, MATERIAL_FILE)), false);
            assert.equal(reloads, 0);
        } finally {
            await svc?.stop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("AcmeService.issue surfaces a clear error when Cloudflare creds are missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme2-"));
    try {
        const svc = new AcmeService({
            certsDir: dir,
            cert: new CertificateService(dir, silent),
            logger: silent,
            settings: () => ({
                enabled: true,
                email: "me@example.com",
                domain: "gator.example.com",
                directoryUrl: "https://acme.test/directory",
                cloudflareToken: "",
                cloudflareZone: ""
            })
        });
        await assert.rejects(() => svc.issue(), /Cloudflare API token and zone/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const issueSettings = () => ({
    enabled: true,
    email: "me@example.com",
    domain: "acme-test.example",
    directoryUrl: "https://acme.test/directory",
    cloudflareToken: "cf-token",
    cloudflareZone: "example.com",
    propagationSeconds: 0
});

test(
    "AcmeService coalesces concurrent issuance callers into one external flow",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-single-flight-"));
        try {
            const issued = generateTestCertificate(dir, "single-flight", "acme-test.example");
            const { fetch } = makeAcmeFetch({ certificatePem: issued.cert });
            const cf = makeCfFetch();
            let csrCount = 0;
            let reloadCount = 0;
            const svc = new AcmeService({
                certsDir: dir,
                cert: matchingCertificateStub(issued, () => (csrCount += 1)),
                logger: silent,
                fetch,
                cfFetch: cf.fetch,
                sleep: noSleep,
                settings: issueSettings,
                onCert: () => (reloadCount += 1)
            });

            const first = svc.issue();
            const second = svc.issue();
            assert.equal(first, second, "concurrent callers receive the same tracked operation");
            const [firstMaterial, secondMaterial] = await Promise.all([first, second]);

            assert.equal(firstMaterial, secondMaterial);
            assert.equal(csrCount, 1, "only one key/CSR is generated");
            assert.equal(reloadCount, 1, "only one certificate reload is published");
            assert.equal(
                cf.calls.filter(call => call.method === "POST" && call.url.endsWith("/dns_records")).length,
                1,
                "only one DNS challenge record is created"
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService releases the single-flight slot after a failed issuance",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-single-flight-retry-"));
        try {
            const issued = generateTestCertificate(dir, "single-flight-retry", "acme-test.example");
            const normal = makeAcmeFetch({ certificatePem: issued.cert });
            const cf = makeCfFetch();
            let failFirstRequest = true;
            const fetch: AcmeFetch = async (url, init) => {
                if (failFirstRequest) {
                    failFirstRequest = false;
                    throw Object.assign(new Error("private first-attempt failure"), { code: "EIO" });
                }
                return normal.fetch(url, init);
            };
            const svc = new AcmeService({
                certsDir: dir,
                cert: matchingCertificateStub(issued),
                logger: silent,
                fetch,
                cfFetch: cf.fetch,
                sleep: noSleep,
                settings: issueSettings
            });

            await assert.rejects(svc.issue(), /ACME request failed; operation=directory; code=EIO/);
            const material = await svc.issue();
            assert.match(material.cert, /BEGIN CERTIFICATE/);
            assert.equal(
                cf.calls.filter(call => call.method === "POST" && call.url.endsWith("/dns_records")).length,
                1,
                "the retry performs one fresh DNS challenge flow"
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("AcmeService.issue throws when an authorization does not become valid", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme3-"));
    try {
        const { fetch } = makeAcmeFetch({ authzPollStatus: "invalid" });
        const cf = makeCfFetch();
        const svc = new AcmeService({
            certsDir: dir,
            cert: new CertificateService(dir, silent),
            logger: silent,
            fetch,
            cfFetch: cf.fetch,
            sleep: noSleep,
            settings: issueSettings
        });
        // Fails at authz polling, before any CSR/openssl work — so no openssl gate needed.
        await assert.rejects(() => svc.issue(), /ACME authorization did not become valid/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test(
    "AcmeService.issue throws when the final order does not become valid",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme4-"));
        try {
            const { fetch } = makeAcmeFetch({ orderStatus: "invalid" });
            const cf = makeCfFetch();
            const svc = new AcmeService({
                certsDir: dir,
                cert: new CertificateService(dir, silent),
                logger: silent,
                fetch,
                cfFetch: cf.fetch,
                sleep: noSleep,
                settings: issueSettings
            });
            await assert.rejects(() => svc.issue(), /ACME order did not become valid/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

const privateAcmeSettings = () => ({
    enabled: true,
    email: ACME_PRIVATE_CANARIES.email,
    domain: ACME_PRIVATE_CANARIES.domain,
    directoryUrl: ACME_PRIVATE_CANARIES.directoryUrl,
    cloudflareToken: ACME_PRIVATE_CANARIES.token,
    cloudflareZone: ACME_PRIVATE_CANARIES.zone,
    propagationSeconds: 0
});

function certificateStub(onDomain?: (domain: string) => void): CertificateService {
    return {
        generateKeyAndCsr: async (domain: string) => {
            onDomain?.(domain);
            return { keyPem: ACME_PRIVATE_CANARIES.key, csrDerB64Url: "PRIVATE_CSR_CANARY" };
        }
    } as unknown as CertificateService;
}

function matchingCertificateStub(material: TlsMaterial, onDomain?: (domain: string) => void): CertificateService {
    return {
        generateKeyAndCsr: async (domain: string) => {
            onDomain?.(domain);
            return { keyPem: material.key, csrDerB64Url: "MATCHING_PRIVATE_CSR_CANARY" };
        }
    } as unknown as CertificateService;
}

test(
    "AcmeService reads one exact owner-only material record before untouched legacy PEMs",
    { skip: hasOpenssl ? false : "openssl not available" },
    () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-record-precedence-"));
        const dir = path.join(root, "certs");
        try {
            const active = generateTestCertificate(root, "active", "acme-test.example");
            const legacy = generateTestCertificate(root, "legacy", "legacy.example.test");
            fs.mkdirSync(dir, { mode: 0o755 });
            writeLegacyMaterial(dir, legacy, 0o644);
            fs.writeFileSync(path.join(dir, MATERIAL_FILE), materialRecord(active), { mode: 0o644 });

            const svc = new AcmeService({
                certsDir: dir,
                cert: matchingCertificateStub(active),
                logger: silent,
                settings: issueSettings
            });
            assert.deepEqual(svc.currentMaterial(), active);
            assert.equal(permissionMode(path.join(dir, MATERIAL_FILE)), 0o600);
            assert.equal(permissionMode(path.join(dir, "le-key.pem")), 0o644);
            assert.equal(permissionMode(path.join(dir, "le-cert.pem")), 0o644);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService rejects malformed, non-exact, mismatched, and oversized active records without legacy fallback",
    { skip: hasOpenssl ? false : "openssl not available" },
    () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-record-invalid-"));
        try {
            const first = generateTestCertificate(root, "first", "acme-test.example");
            const second = generateTestCertificate(root, "second", "acme-test.example");
            const cases: Array<{ name: string; contents: string; oversized?: boolean }> = [
                { name: "malformed", contents: "{PRIVATE_RECORD_PARSE_CANARY" },
                { name: "extra", contents: materialRecord(first, { extra: "PRIVATE_EXTRA_CANARY" }) },
                { name: "version", contents: JSON.stringify({ version: 2, cert: first.cert, key: first.key }) },
                { name: "mismatch", contents: materialRecord({ cert: first.cert, key: second.key }) },
                { name: "oversized", contents: " ".repeat(MATERIAL_RECORD_MAX_BYTES + 1), oversized: true }
            ];
            for (const fixture of cases) {
                const dir = path.join(root, fixture.name);
                fs.mkdirSync(dir);
                writeLegacyMaterial(dir, first, 0o644);
                fs.writeFileSync(path.join(dir, MATERIAL_FILE), fixture.contents, { mode: 0o600 });
                const svc = new AcmeService({
                    certsDir: dir,
                    cert: matchingCertificateStub(first),
                    logger: silent,
                    settings: issueSettings
                });
                if (fixture.oversized) {
                    assert.throws(() => svc.currentMaterial(), /file is too large/);
                } else {
                    assert.equal(svc.currentMaterial(), null, fixture.name);
                }
                assert.equal(permissionMode(path.join(dir, "le-key.pem")), 0o644, fixture.name);
                assert.equal(permissionMode(path.join(dir, "le-cert.pem")), 0o644, fixture.name);
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService accepts only a complete matching legacy PEM pair when no record exists",
    { skip: hasOpenssl ? false : "openssl not available" },
    () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-legacy-pair-"));
        try {
            const first = generateTestCertificate(root, "first", "acme-test.example");
            const second = generateTestCertificate(root, "second", "acme-test.example");
            const validDir = path.join(root, "valid");
            fs.mkdirSync(validDir);
            writeLegacyMaterial(validDir, first, 0o644);
            const valid = new AcmeService({
                certsDir: validDir,
                cert: matchingCertificateStub(first),
                logger: silent,
                settings: issueSettings
            });
            assert.deepEqual(valid.currentMaterial(), first);
            assert.equal(permissionMode(path.join(validDir, "le-key.pem")), 0o600);
            assert.equal(permissionMode(path.join(validDir, "le-cert.pem")), 0o600);
            assert.equal(fs.existsSync(path.join(validDir, MATERIAL_FILE)), false, "reads do not migrate by writing");

            const mismatchedDir = path.join(root, "mismatched");
            fs.mkdirSync(mismatchedDir);
            writeLegacyMaterial(mismatchedDir, { cert: first.cert, key: second.key });
            const mismatched = new AcmeService({
                certsDir: mismatchedDir,
                cert: matchingCertificateStub(first),
                logger: silent,
                settings: issueSettings
            });
            assert.equal(mismatched.currentMaterial(), null);

            const incompleteDir = path.join(root, "incomplete");
            fs.mkdirSync(incompleteDir);
            fs.writeFileSync(path.join(incompleteDir, "le-cert.pem"), first.cert, { mode: 0o600 });
            const incomplete = new AcmeService({
                certsDir: incompleteDir,
                cert: matchingCertificateStub(first),
                logger: silent,
                settings: issueSettings
            });
            assert.equal(incomplete.currentMaterial(), null);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService atomic material commit failures retain one complete generation and never publish it",
    { concurrency: false, skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        for (const commitThenThrow of [false, true]) {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-record-commit-"));
            const dir = path.join(root, "certs");
            const originalRenameSync = fs.renameSync;
            let svc: AcmeService | undefined;
            try {
                const prior = generateTestCertificate(root, "prior", "acme-test.example");
                const next = generateTestCertificate(root, "next", "acme-test.example");
                const legacy = generateTestCertificate(root, "legacy", "legacy.example.test");
                fs.mkdirSync(dir);
                writeLegacyMaterial(dir, legacy);
                fs.writeFileSync(path.join(dir, MATERIAL_FILE), materialRecord(prior), { mode: 0o600 });
                const materialPath = path.resolve(fs.realpathSync(dir), MATERIAL_FILE);
                const privateCanary = `PRIVATE_RECORD_COMMIT_${commitThenThrow ? "POST" : "PRE"}`;
                let reloads = 0;
                const { fetch } = makeAcmeFetch({ certificatePem: next.cert });
                const cf = makeCfFetch();
                svc = new AcmeService({
                    certsDir: dir,
                    cert: matchingCertificateStub(next),
                    logger: silent,
                    fetch,
                    cfFetch: cf.fetch,
                    sleep: noSleep,
                    settings: issueSettings,
                    onCert: () => (reloads += 1)
                });
                fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
                    if (path.resolve(String(to)) !== materialPath) return originalRenameSync(from, to);
                    if (commitThenThrow) originalRenameSync(from, to);
                    throw Object.assign(new Error(privateCanary), { code: "EIO" });
                }) as typeof fs.renameSync;

                await assert.rejects(svc.issue(), error => {
                    assert.ok(!(error as Error).message.includes(privateCanary));
                    assert.ok(!(error as Error).message.includes(root));
                    return true;
                });
                fs.renameSync = originalRenameSync;
                assert.equal(reloads, 0);
                assert.deepEqual(svc.currentMaterial(), commitThenThrow ? next : prior);
                assert.deepEqual(
                    {
                        cert: fs.readFileSync(path.join(dir, "le-cert.pem"), "utf8"),
                        key: fs.readFileSync(path.join(dir, "le-key.pem"), "utf8")
                    },
                    legacy,
                    "legacy compatibility files remain inert"
                );
            } finally {
                fs.renameSync = originalRenameSync;
                await svc?.stop();
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    }
);

test(
    "AcmeService validates the committed reread before invoking onCert",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-committed-reread-"));
        const candidate = generateTestCertificate(root, "candidate", "acme-test.example");
        const unrelated = generateTestCertificate(root, "unrelated", "other.example.test");
        const materialPath = path.join(root, MATERIAL_FILE);
        const originalOpenSync = fs.openSync;
        const originalCloseSync = fs.closeSync;
        let materialStageFd: number | null = null;
        let reloads = 0;
        const { fetch } = makeAcmeFetch({ certificatePem: candidate.cert });
        const cf = makeCfFetch();
        const svc = new AcmeService({
            certsDir: root,
            cert: matchingCertificateStub(candidate),
            logger: silent,
            fetch,
            cfFetch: cf.fetch,
            sleep: noSleep,
            settings: issueSettings,
            onCert: () => (reloads += 1)
        });
        try {
            fs.openSync = ((target: fs.PathLike, ...args: unknown[]) => {
                const descriptor = Reflect.apply(originalOpenSync, fs, [target, ...args]) as number;
                const name = path.basename(String(target));
                if (name.startsWith(`.${MATERIAL_FILE}.`) && name.endsWith(".tmp")) {
                    materialStageFd = descriptor;
                }
                return descriptor;
            }) as typeof fs.openSync;
            fs.closeSync = ((descriptor: number) => {
                originalCloseSync(descriptor);
                if (descriptor === materialStageFd) {
                    materialStageFd = null;
                    fs.writeFileSync(
                        materialPath,
                        currentMaterialRecord(
                            { cert: candidate.cert, key: unrelated.key },
                            issueSettings().directoryUrl
                        ),
                        { mode: 0o600 }
                    );
                }
            }) as typeof fs.closeSync;
            await assert.rejects(svc.issue(), error => {
                assert.equal((error as { code?: string }).code, "CERTIFICATE_INVALID");
                return true;
            });
            assert.equal(reloads, 0);
        } finally {
            fs.openSync = originalOpenSync;
            fs.closeSync = originalCloseSync;
            await svc.stop();
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test(
    "AcmeService migrates legacy directory and PEM modes through verified reads",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-migrate-"));
        const dir = path.join(root, "certs");
        const accountPath = path.join(dir, "acme-account.pem");
        const certPath = path.join(dir, "le-cert.pem");
        const keyPath = path.join(dir, "le-key.pem");
        const stopped = new Error("stop after owner-only account-key migration");
        try {
            const legacy = generateTestCertificate(root, "legacy-modes", "acme-test.example");
            fs.mkdirSync(dir, { mode: 0o755 });
            fs.writeFileSync(accountPath, generateAccountKeyPem(), { mode: 0o644 });
            fs.writeFileSync(certPath, legacy.cert, { mode: 0o644 });
            fs.writeFileSync(keyPath, legacy.key, { mode: 0o644 });
            fs.chmodSync(dir, 0o755);
            fs.chmodSync(accountPath, 0o644);
            fs.chmodSync(certPath, 0o644);
            fs.chmodSync(keyPath, 0o644);

            const svc = new AcmeService({
                certsDir: dir,
                cert: certificateStub(),
                logger: silent,
                fetch: async () => {
                    throw stopped;
                },
                sleep: noSleep,
                settings: issueSettings
            });

            assert.equal(permissionMode(dir), 0o700, "construction migrates the app-owned directory");
            assert.deepEqual(svc.currentMaterial(), legacy);
            assert.equal(permissionMode(certPath), 0o600);
            assert.equal(permissionMode(keyPath), 0o600);
            await assert.rejects(() => svc.issue(), /ACME request failed; operation=directory; code=NETWORK_ERROR/);
            assert.equal(permissionMode(accountPath), 0o600, "account-key loading migrates the legacy file");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
);

test("AcmeService rejects a prepared certs directory swap without touching replacement files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-dir-swap-"));
    const dir = path.join(root, "certs");
    const parked = path.join(root, "parked-certs");
    const replacement = path.join(root, "replacement");
    const replacementCert = path.join(replacement, "le-cert.pem");
    const replacementKey = path.join(replacement, "le-key.pem");
    try {
        fs.mkdirSync(dir, { mode: 0o700 });
        fs.mkdirSync(replacement, { mode: 0o700 });
        fs.writeFileSync(replacementCert, "REPLACEMENT_CERT_CANARY", { mode: 0o644 });
        fs.writeFileSync(replacementKey, "REPLACEMENT_KEY_CANARY", { mode: 0o644 });
        fs.chmodSync(replacementCert, 0o644);
        fs.chmodSync(replacementKey, 0o644);
        const svc = new AcmeService({
            certsDir: dir,
            cert: certificateStub(),
            logger: silent,
            settings: issueSettings
        });

        fs.renameSync(dir, parked);
        fs.renameSync(replacement, dir);

        assert.throws(() => svc.currentMaterial(), /changed identity/);
        assert.equal(fs.readFileSync(path.join(dir, "le-cert.pem"), "utf8"), "REPLACEMENT_CERT_CANARY");
        assert.equal(fs.readFileSync(path.join(dir, "le-key.pem"), "utf8"), "REPLACEMENT_KEY_CANARY");
        assert.equal(permissionMode(path.join(dir, "le-cert.pem")), 0o644);
        assert.equal(permissionMode(path.join(dir, "le-key.pem")), 0o644);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test(
    "AcmeService rejects active-file symlink and hardlink substitutions without touching canaries",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const fileNames = ["acme-account.pem", MATERIAL_FILE] as const;
        const linkKinds = ["symlink", "hardlink"] as const;

        for (const linkKind of linkKinds) {
            for (const fileName of fileNames) {
                const root = fs.mkdtempSync(path.join(os.tmpdir(), `bbd-acme-${linkKind}-`));
                const dir = path.join(root, "certs");
                const canaryPath = path.join(root, `${fileName}.canary`);
                const attackedPath = path.join(dir, fileName);
                const canaryContents = `DO_NOT_TOUCH_${linkKind}_${fileName}`;
                let reloaded = false;
                try {
                    fs.mkdirSync(dir, { mode: 0o700 });
                    fs.writeFileSync(canaryPath, canaryContents, { mode: 0o644 });
                    fs.chmodSync(canaryPath, 0o644);
                    if (linkKind === "symlink") fs.symlinkSync(canaryPath, attackedPath);
                    else fs.linkSync(canaryPath, attackedPath);

                    const issued = generateTestCertificate(root, "issued", "acme-test.example");
                    const { fetch } = makeAcmeFetch({ certificatePem: issued.cert });
                    const cf = makeCfFetch();
                    const svc = new AcmeService({
                        certsDir: dir,
                        cert: matchingCertificateStub(issued),
                        logger: silent,
                        fetch,
                        cfFetch: cf.fetch,
                        sleep: noSleep,
                        onCert: () => {
                            reloaded = true;
                        },
                        settings: issueSettings
                    });

                    await assert.rejects(
                        () => svc.issue(),
                        `${linkKind} substitution at ${fileName} must reject issuance`
                    );
                    assert.equal(fs.readFileSync(canaryPath, "utf8"), canaryContents);
                    assert.equal(permissionMode(canaryPath), 0o644, "the foreign inode was not chmodded");
                    assert.equal(reloaded, false, "hostile persisted material never reaches hot reload");
                    assert.deepEqual(
                        fs.readdirSync(dir).filter(name => name.endsWith(".tmp")),
                        [],
                        "a rejected destination leaves no atomic-write temporary file"
                    );
                } finally {
                    fs.rmSync(root, { recursive: true, force: true });
                }
            }
        }
    }
);

test(
    "AcmeService rejects legacy PEM symlink and hardlink substitutions without touching canaries",
    { skip: hasOpenssl ? false : "openssl not available" },
    () => {
        const linkKinds = ["symlink", "hardlink"] as const;
        for (const linkKind of linkKinds) {
            for (const fileName of ["le-key.pem", "le-cert.pem"] as const) {
                const root = fs.mkdtempSync(path.join(os.tmpdir(), `bbd-acme-legacy-${linkKind}-`));
                const dir = path.join(root, "certs");
                const canaryPath = path.join(root, `${fileName}.canary`);
                const canaryContents = `DO_NOT_TOUCH_LEGACY_${linkKind}_${fileName}`;
                try {
                    const pair = generateTestCertificate(root, "legacy", "acme-test.example");
                    fs.mkdirSync(dir, { mode: 0o700 });
                    fs.writeFileSync(canaryPath, canaryContents, { mode: 0o644 });
                    if (fileName === "le-key.pem") {
                        fs.writeFileSync(path.join(dir, "le-cert.pem"), pair.cert, { mode: 0o600 });
                    } else {
                        fs.writeFileSync(path.join(dir, "le-key.pem"), pair.key, { mode: 0o600 });
                    }
                    if (linkKind === "symlink") fs.symlinkSync(canaryPath, path.join(dir, fileName));
                    else fs.linkSync(canaryPath, path.join(dir, fileName));

                    const svc = new AcmeService({
                        certsDir: dir,
                        cert: matchingCertificateStub(pair),
                        logger: silent,
                        settings: issueSettings
                    });
                    assert.throws(() => svc.currentMaterial());
                    assert.equal(fs.readFileSync(canaryPath, "utf8"), canaryContents);
                    assert.equal(permissionMode(canaryPath), 0o644);
                } finally {
                    fs.rmSync(root, { recursive: true, force: true });
                }
            }
        }
    }
);

test(
    "AcmeService issue success logs only fixed lifecycle labels",
    { skip: hasOpenssl ? false : "openssl not available" },
    async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${ACME_PRIVATE_CANARIES.certsDirPart}-`));
        const logger = new CapturingLogger();
        try {
            const issuedCertificate = generateTestCertificate(
                dir,
                "private-domain-issued",
                ACME_PRIVATE_CANARIES.domain,
                [`DNS:${ACME_PRIVATE_CANARIES.domain}`]
            );
            const { fetch } = makeAcmeFetch({ certificatePem: issuedCertificate.cert });
            const cf = makeCfFetch();
            let csrDomain = "";
            let reloaded: { key: string; cert: string } | null = null;
            const svc = new AcmeService({
                certsDir: dir,
                cert: matchingCertificateStub(issuedCertificate, domain => (csrDomain = domain)),
                logger,
                fetch,
                cfFetch: cf.fetch,
                sleep: noSleep,
                onCert: material => (reloaded = material),
                settings: privateAcmeSettings
            });

            const material = await svc.issue();
            assert.equal(csrDomain, ACME_PRIVATE_CANARIES.domain, "the private domain still reaches CSR generation");
            assert.equal(material.key, issuedCertificate.key, "the matching generated key reaches the caller");
            assert.deepEqual(reloaded, material, "the hot-reload callback still receives issued material");
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, MATERIAL_FILE), "utf8")), {
                version: 2,
                directoryUrl: ACME_PRIVATE_CANARIES.directoryUrl,
                cert: issuedCertificate.cert,
                key: issuedCertificate.key
            });

            const lines = assertAcmeLogsSafe(logger);
            assert.match(lines, /info:acme certificate issuance started/);
            assert.match(lines, /info:acme certificate issuance completed/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
);

test("AcmeService issue failure returns a safe boundary error and does not log hostile details", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${ACME_PRIVATE_CANARIES.certsDirPart}-`));
    const logger = new CapturingLogger();
    const failure = Object.assign(new Error(`${Object.values(ACME_PRIVATE_CANARIES).join(" | ")} | ${dir}`), {
        code: "EACCES",
        path: dir,
        url: ACME_PRIVATE_CANARIES.directoryUrl
    });
    try {
        const svc = new AcmeService({
            certsDir: dir,
            cert: certificateStub(),
            logger,
            fetch: async () => {
                throw failure;
            },
            sleep: noSleep,
            settings: privateAcmeSettings
        });

        await assert.rejects(svc.issue(), error => {
            assert.notEqual(error, failure, "the raw transport error must stop at the HTTP boundary");
            assert.equal((error as Error).message, "ACME request failed; operation=directory; code=EACCES");
            for (const canary of Object.values(ACME_PRIVATE_CANARIES)) {
                assert.ok(!(error as Error).message.includes(canary));
            }
            assert.ok(!(error as Error).message.includes(dir));
            return true;
        });

        const lines = assertAcmeLogsSafe(logger);
        assert.equal(lines, "info:acme certificate issuance started");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService stop aborts a renewal fetch, drains finitely when fetch ignores abort, and is one-shot", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${ACME_PRIVATE_CANARIES.certsDirPart}-stop-fetch-`));
    let requestSignal: AbortSignal | undefined;
    let resolveStarted!: () => void;
    const started = new Promise<void>(resolve => (resolveStarted = resolve));
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>(resolve => (releaseFetch = resolve));
    let resolveRenewalSettled!: () => void;
    const renewalSettled = new Promise<void>(resolve => (resolveRenewalSettled = resolve));
    const logger = new CapturingLogger(call => {
        if (call.message.startsWith("acme certificate renewal failed")) resolveRenewalSettled();
    });
    const fetch: AcmeFetch = async (_url, init) => {
        requestSignal = init?.signal;
        resolveStarted();
        // Deliberately ignore AbortSignal until the test releases this hostile dependency.
        await fetchGate;
        return acmeRes(500, {});
    };
    const svc = new AcmeService({
        certsDir: dir,
        cert: certificateStub(),
        logger,
        fetch,
        settings: privateAcmeSettings,
        shutdownTimeoutMs: 20
    });

    try {
        svc.startRenewal(1);
        await completesWithin(started, 1_000, "renewal fetch did not start");
        assert.ok(requestSignal);

        const firstStop = svc.stop();
        const secondStop = svc.stop();
        assert.equal(firstStop, secondStop, "concurrent and repeated stop calls share one drain");
        await assert.rejects(
            completesWithin(firstStop, 250, "ACME stop exceeded its explicit shutdown budget"),
            error => {
                assert.equal((error as { code?: string }).code, "SHUTDOWN_INCOMPLETE");
                return true;
            }
        );

        assert.equal(requestSignal.aborted, true, "the lifecycle signal reaches the in-flight fetch");
        releaseFetch();
        await completesWithin(renewalSettled, 250, "released renewal work was not contained");
        assert.equal(fs.existsSync(path.join(dir, "le-key.pem")), false);
        assert.equal(fs.existsSync(path.join(dir, "le-cert.pem")), false);
        assert.throws(
            () => svc.startRenewal(1),
            /ACME certificate operation cancelled/,
            "the daemon-owned ACME service is deliberately one-shot after stop"
        );
        assertAcmeLogsSafe(logger);
    } finally {
        releaseFetch();
        await assert.rejects(svc.stop(), error => {
            assert.equal((error as { code?: string }).code, "SHUTDOWN_INCOMPLETE");
            return true;
        });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService stop cancels a stalled ACME response body before certificate work", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-stop-body-"));
    let requestSignal: AbortSignal | undefined;
    let resolveBodyRead!: () => void;
    const bodyRead = new Promise<void>(resolve => (resolveBodyRead = resolve));
    let reloadCount = 0;
    const fetch: AcmeFetch = async (_url, init) => {
        requestSignal = init?.signal;
        assert.ok(requestSignal);
        return {
            ...acmeRes(200, {
                newNonce: "https://acme.test/nonce",
                newAccount: "https://acme.test/account",
                newOrder: "https://acme.test/order"
            }),
            body: {
                cancel: async () => undefined,
                getReader: () => ({
                    read: () => {
                        resolveBodyRead();
                        return rejectWhenAborted(requestSignal!);
                    },
                    cancel: async () => undefined
                })
            }
        };
    };
    const svc = new AcmeService({
        certsDir: dir,
        cert: certificateStub(),
        logger: silent,
        fetch,
        settings: issueSettings,
        onCert: () => (reloadCount += 1),
        shutdownTimeoutMs: 100
    });

    try {
        const issue = svc.issue();
        const rejected = assert.rejects(issue, /operation=directory; code=CANCELLED/);
        await completesWithin(bodyRead, 1_000, "ACME response body read did not start");
        await completesWithin(svc.stop(), 250, "ACME body shutdown did not drain");
        await rejected;

        assert.equal(requestSignal?.aborted, true);
        assert.equal(reloadCount, 0);
        assert.equal(fs.existsSync(path.join(dir, "le-key.pem")), false);
        assert.equal(fs.existsSync(path.join(dir, "le-cert.pem")), false);
    } finally {
        await svc.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService stop cancels an injected propagation sleep and starts no cleanup or certificate write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-stop-propagation-"));
    const acme = makeAcmeFetch();
    const cf = makeCfFetch();
    let sleepSignal: AbortSignal | undefined;
    let resolveSleeping!: () => void;
    const sleeping = new Promise<void>(resolve => (resolveSleeping = resolve));
    let csrCount = 0;
    let reloadCount = 0;
    const svc = new AcmeService({
        certsDir: dir,
        cert: certificateStub(() => (csrCount += 1)),
        logger: silent,
        fetch: acme.fetch,
        cfFetch: cf.fetch,
        sleep: async (_ms, signal) => {
            sleepSignal = signal;
            resolveSleeping();
            return await new Promise<void>(() => undefined);
        },
        settings: issueSettings,
        onCert: () => (reloadCount += 1),
        shutdownTimeoutMs: 100
    });

    try {
        const issue = svc.issue();
        const rejected = assert.rejects(issue, /ACME certificate operation cancelled/);
        await completesWithin(sleeping, 1_000, "ACME propagation wait did not start");
        const callsAtStop = cf.calls.length;
        await completesWithin(svc.stop(), 250, "ACME propagation shutdown did not drain");
        await rejected;

        assert.equal(sleepSignal?.aborted, true);
        assert.equal(csrCount, 0);
        assert.equal(reloadCount, 0);
        assert.equal(cf.calls.length, callsAtStop, "stop starts no post-stop Cloudflare cleanup request");
        assert.equal(
            cf.calls.some(call => call.method === "DELETE"),
            false
        );
        assert.equal(fs.existsSync(path.join(dir, "le-key.pem")), false);
        assert.equal(fs.existsSync(path.join(dir, "le-cert.pem")), false);
    } finally {
        await svc.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService stop cancels an ACME polling sleep and prevents another poll", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-stop-poll-"));
    const normal = makeAcmeFetch();
    const cf = makeCfFetch();
    let authorizationCalls = 0;
    const fetch: AcmeFetch = async (url, init) => {
        if (!url.endsWith("/authz/1")) return normal.fetch(url, init);
        authorizationCalls += 1;
        return authorizationCalls === 1
            ? acmeRes(200, {
                  status: "pending",
                  identifier: { type: "dns", value: "gator.example.com" },
                  challenges: [
                      {
                          type: "dns-01",
                          url: "https://acme.test/chal/1",
                          token: "challenge-token",
                          status: "pending"
                      }
                  ]
              })
            : acmeRes(200, { status: "pending" });
    };
    let sleepCalls = 0;
    let pollSignal: AbortSignal | undefined;
    let resolvePollSleep!: () => void;
    const pollSleeping = new Promise<void>(resolve => (resolvePollSleep = resolve));
    let csrCount = 0;
    let reloadCount = 0;
    const svc = new AcmeService({
        certsDir: dir,
        cert: certificateStub(() => (csrCount += 1)),
        logger: silent,
        fetch,
        cfFetch: cf.fetch,
        sleep: async (_ms, signal) => {
            sleepCalls += 1;
            if (sleepCalls === 1) return;
            pollSignal = signal;
            resolvePollSleep();
            return await new Promise<void>(() => undefined);
        },
        settings: issueSettings,
        onCert: () => (reloadCount += 1),
        shutdownTimeoutMs: 100
    });

    try {
        const issue = svc.issue();
        const rejected = assert.rejects(issue, /ACME certificate operation cancelled/);
        await completesWithin(pollSleeping, 1_000, "ACME poll wait did not start");
        await completesWithin(svc.stop(), 250, "ACME poll shutdown did not drain");
        await rejected;

        assert.equal(pollSignal?.aborted, true);
        assert.equal(authorizationCalls, 2, "no post-stop authorization poll is sent");
        assert.equal(csrCount, 0);
        assert.equal(reloadCount, 0);
        assert.equal(fs.existsSync(path.join(dir, "le-key.pem")), false);
        assert.equal(fs.existsSync(path.join(dir, "le-cert.pem")), false);
    } finally {
        await svc.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService stop returns within budget while CSR generation ignores cancellation, then blocks late writes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-stop-csr-"));
    const acme = makeAcmeFetch();
    const cf = makeCfFetch();
    let resolveCsrStarted!: () => void;
    const csrStarted = new Promise<void>(resolve => (resolveCsrStarted = resolve));
    let releaseCsr!: () => void;
    const csrBlocked = new Promise<void>(resolve => (releaseCsr = resolve));
    let reloadCount = 0;
    const cert = {
        generateKeyAndCsr: async () => {
            resolveCsrStarted();
            await csrBlocked;
            return { keyPem: ACME_PRIVATE_CANARIES.key, csrDerB64Url: "PRIVATE_CSR_CANARY" };
        }
    } as unknown as CertificateService;
    const svc = new AcmeService({
        certsDir: dir,
        cert,
        logger: silent,
        fetch: acme.fetch,
        cfFetch: cf.fetch,
        sleep: noSleep,
        settings: issueSettings,
        onCert: () => (reloadCount += 1),
        shutdownTimeoutMs: 20
    });

    try {
        const issue = svc.issue();
        const rejected = assert.rejects(issue, /ACME certificate operation cancelled/);
        await completesWithin(csrStarted, 1_000, "CSR generation did not start");
        await assert.rejects(
            completesWithin(svc.stop(), 250, "ACME stop waited past the CSR shutdown budget"),
            error => {
                assert.equal((error as { code?: string }).code, "SHUTDOWN_INCOMPLETE");
                return true;
            }
        );
        assert.equal(fs.existsSync(path.join(dir, "le-key.pem")), false);
        assert.equal(fs.existsSync(path.join(dir, "le-cert.pem")), false);

        releaseCsr();
        await rejected;
        assert.equal(reloadCount, 0, "a late CSR result cannot hot-reload after stop");
        assert.equal(fs.existsSync(path.join(dir, "le-key.pem")), false, "a late CSR result cannot persist a key");
        assert.equal(fs.existsSync(path.join(dir, "le-cert.pem")), false, "a late CSR result cannot persist a cert");
    } finally {
        releaseCsr();
        await assert.rejects(svc.stop(), error => {
            assert.equal((error as { code?: string }).code, "SHUTDOWN_INCOMPLETE");
            return true;
        });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService replaces hostile certificate dependency failures at its public boundary", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${ACME_PRIVATE_CANARIES.certsDirPart}-cert-error-`));
    const acme = makeAcmeFetch();
    const cf = makeCfFetch();
    const failure = Object.assign(new Error(`${ACME_PRIVATE_CANARIES.domain} ${ACME_PRIVATE_CANARIES.certsDirPart}`), {
        code: "EACCES",
        path: dir
    });
    const cert = {
        generateKeyAndCsr: async () => {
            throw failure;
        }
    } as unknown as CertificateService;
    const svc = new AcmeService({
        certsDir: dir,
        cert,
        logger: silent,
        fetch: acme.fetch,
        cfFetch: cf.fetch,
        sleep: noSleep,
        settings: privateAcmeSettings
    });

    try {
        await assert.rejects(svc.issue(), error => {
            assert.notEqual(error, failure);
            assert.equal((error as Error).message, "ACME certificate operation failed; code=EACCES");
            assert.ok(!(error as Error).message.includes(ACME_PRIVATE_CANARIES.domain));
            assert.ok(!(error as Error).message.includes(dir));
            return true;
        });
    } finally {
        await svc.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService renewal failure logs only safe error metadata", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${ACME_PRIVATE_CANARIES.certsDirPart}-`));
    let resolveWarning!: () => void;
    const warning = new Promise<void>(resolve => (resolveWarning = resolve));
    const logger = new CapturingLogger(call => {
        if (call.level === "warn") resolveWarning();
    });
    const failure = Object.assign(new Error(Object.values(ACME_PRIVATE_CANARIES).join(" | ")), {
        code: "ETIMEDOUT",
        path: dir,
        url: ACME_PRIVATE_CANARIES.directoryUrl
    });
    const svc = new AcmeService({
        certsDir: dir,
        cert: certificateStub(),
        logger,
        fetch: async () => {
            throw failure;
        },
        sleep: noSleep,
        settings: privateAcmeSettings
    });

    try {
        svc.startRenewal(1);
        await Promise.race([
            warning,
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("timed out waiting for renewal warning")), 1000)
            )
        ]);
    } finally {
        await svc.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const lines = assertAcmeLogsSafe(logger);
    assert.match(lines, /info:acme certificate renewal started/);
    assert.match(lines, /info:acme certificate issuance started/);
    assert.match(lines, /warn:acme certificate renewal failed; code=ETIMEDOUT/);
});

test("AcmeService Logger calls have a one-string-argument AST contract", () => {
    const sourcePath = new URL("../src/networking/AcmeService.ts", import.meta.url);
    const source = fs.readFileSync(sourcePath, "utf8");
    const sourceFile = ts.createSourceFile(sourcePath.pathname, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const calls: ts.CallExpression[] = [];
    const methods = new Set(["trace", "debug", "info", "warn", "error", "fatal"]);
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.expression.getText(sourceFile) === "this.#logger" &&
            methods.has(node.expression.name.text)
        ) {
            calls.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    assert.equal(calls.length, 5, "audit every AcmeService Logger call");
    for (const call of calls) {
        assert.equal(call.arguments.length, 1, `${call.getText(sourceFile)} must receive exactly one argument`);
        assert.doesNotMatch(
            call.arguments[0]!.getText(sourceFile),
            /\.message|\.stack|s\.domain|directoryUrl|cloudflareToken|certsDir/,
            "Logger argument must not read private runtime fields or raw error prose"
        );
    }
});
