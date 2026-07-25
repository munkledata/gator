import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto, { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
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
import { AcmeService } from "../src/networking/AcmeService";
import { CertificateService } from "../src/networking/CertificateService";
import { createConsoleLogger } from "../src/core/logger";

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

// A single ACME-style response (always carries a replay-nonce so #post can proceed).
const acmeRes = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const h = new Map(
        Object.entries({ "replay-nonce": "nonce-" + Math.floor(performance.now()), ...headers }).map(([k, v]) => [k.toLowerCase(), v])
    );
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return { ok: status < 400, status, headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null }, json: async () => JSON.parse(text), text: async () => text };
};
// A Cloudflare-style response (ok=true; the caller decides success via the body).
const cfRes = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => JSON.stringify(body) });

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

function makeAcmeFetch(opts: { authzPollStatus?: string; orderStatus?: string } = {}) {
    const authzPollStatus = opts.authzPollStatus ?? "valid";
    const orderStatus = opts.orderStatus ?? "valid";
    const base = "https://acme.test";
    const counts: Record<string, number> = {};
    const hit = (k: string): number => (counts[k] = (counts[k] ?? 0) + 1);
    const res = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        const h = new Map(Object.entries({ "replay-nonce": "nonce-" + Math.floor(performance.now()), ...headers }).map(([k, v]) => [k.toLowerCase(), v]));
        const text = typeof body === "string" ? body : JSON.stringify(body);
        return { ok: status < 400, status, headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null }, json: async () => JSON.parse(text), text: async () => text };
    };
    const fetch: AcmeFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (url.endsWith("/directory")) return res(200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order` });
        if (url.endsWith("/nonce") && method === "HEAD") return res(204, "");
        if (url.endsWith("/acct")) return res(201, { status: "valid" }, { location: `${base}/acct/1` });
        if (url.endsWith("/order")) return res(201, { status: "pending", authorizations: [`${base}/authz/1`], finalize: `${base}/finalize/1` }, { location: `${base}/order/1` });
        if (url.endsWith("/authz/1")) {
            // First call returns the challenge; subsequent polls return valid.
            return hit("authz") === 1
                ? res(200, { status: "pending", identifier: { value: "gator.example.com" }, challenges: [{ type: "dns-01", url: `${base}/chal/1`, token: "challtoken", status: "pending" }] })
                : res(200, { status: authzPollStatus });
        }
        if (url.endsWith("/chal/1")) return res(200, { status: "pending" });
        if (url.endsWith("/finalize/1")) return res(200, { status: "processing" });
        if (url.endsWith("/order/1"))
            return orderStatus === "valid" ? res(200, { status: "valid", certificate: `${base}/cert/1` }) : res(200, { status: orderStatus });
        if (url.endsWith("/cert/1")) return res(200, "-----BEGIN CERTIFICATE-----\nMIIFAKE\n-----END CERTIFICATE-----\n");
        return res(404, { detail: "not found" });
    };
    return { fetch, base };
}

test("AcmeClient drives directory -> account -> order -> dns-01 -> finalize -> cert", async () => {
    const { fetch } = makeAcmeFetch();
    const client = new AcmeClient({ fetch, accountKey: loadAccountKey(generateAccountKeyPem()), directoryUrl: "https://acme.test/directory" });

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
    const pem = await client.downloadCertificate(finalOrder.certificate);
    assert.match(pem, /BEGIN CERTIFICATE/);
});

// A minimal fetch that satisfies directory + nonce + account so a bare AcmeClient can
// register (setting its kid) and then exercise one specific endpoint via `handler`.
function makeClientFetch(handler: AcmeFetch): { fetch: AcmeFetch; base: string } {
    const base = "https://acme.test";
    const fetch: AcmeFetch = async (url, init) => {
        if (url.endsWith("/directory")) return acmeRes(200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order` });
        if (url.endsWith("/nonce")) return acmeRes(204, "");
        if (url.endsWith("/acct")) return acmeRes(201, { status: "valid" }, { location: `${base}/acct/1` });
        return handler(url, init);
    };
    return { fetch, base };
}

const newClient = (fetch: AcmeFetch, base: string) =>
    new AcmeClient({ fetch, accountKey: loadAccountKey(generateAccountKeyPem()), directoryUrl: `${base}/directory` });

test("AcmeClient.pollStatus rejects after exhausting attempts on a stuck (always-pending) resource", async () => {
    const { fetch, base } = makeClientFetch(async url =>
        url.endsWith("/authz/stuck") ? acmeRes(200, { status: "pending" }) : acmeRes(404, { detail: "not found" })
    );
    const client = newClient(fetch, base);
    await client.registerAccount("me@example.com");
    await assert.rejects(() => client.pollStatus(`${base}/authz/stuck`, { attempts: 2, sleep: noSleep }), /polling timed out/);
});

test("AcmeClient.getDns01Challenge rejects when the authorization offers no dns-01 challenge", async () => {
    const { fetch, base } = makeClientFetch(async url =>
        url.endsWith("/authz/http")
            ? acmeRes(200, { identifier: { value: "gator.example.com" }, challenges: [{ type: "http-01", url: `${base}/chal/http`, token: "t", status: "pending" }] })
            : acmeRes(404, { detail: "not found" })
    );
    const client = newClient(fetch, base);
    await client.registerAccount("me@example.com");
    await assert.rejects(() => client.getDns01Challenge(`${base}/authz/http`), /no dns-01 challenge/);
});

test("AcmeClient.#post retries once on badNonce and surfaces other non-ok errors", async () => {
    // badNonce on the first POST to /chal/1 -> one retry -> success.
    let chalPosts = 0;
    {
        const { fetch, base } = makeClientFetch(async url => {
            if (url.endsWith("/chal/1")) {
                chalPosts++;
                return chalPosts === 1
                    ? acmeRes(400, { type: "urn:ietf:params:acme:error:badNonce", detail: "bad nonce, retry" })
                    : acmeRes(200, {});
            }
            return acmeRes(404, { detail: "not found" });
        });
        const client = newClient(fetch, base);
        await client.registerAccount("me@example.com");
        await client.submitChallenge(`${base}/chal/1`);
        assert.equal(chalPosts, 2, "badNonce triggered exactly one retry");
    }
    // A non-badNonce error must propagate with the CA's detail.
    {
        const { fetch, base } = makeClientFetch(async url =>
            url.endsWith("/chal/2") ? acmeRes(403, { detail: "unauthorized: bad account" }) : acmeRes(404, { detail: "not found" })
        );
        const client = newClient(fetch, base);
        await client.registerAccount("me@example.com");
        await assert.rejects(() => client.submitChallenge(`${base}/chal/2`), /ACME POST .* failed: unauthorized: bad account/);
    }
});

// ---------- Cloudflare DNS-01 ----------

function makeCfFetch() {
    const calls: { method: string; url: string }[] = [];
    const res = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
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
    assert.ok(cf.calls.some(c => c.method === "POST" && c.url.endsWith("/dns_records")), "created the record");
    assert.ok(cf.calls.some(c => c.method === "DELETE" && c.url.includes("/dns_records/txt1")), "deleted the record");
});

test("CloudflareDns01 surfaces zone-not-found and API-failure errors", async () => {
    // No zone matches the token -> clear "zone not found" error.
    const notFound: CfFetch = async () => cfRes({ success: true, result: [] });
    const dns1 = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch: notFound, logger: silent });
    await assert.rejects(() => dns1.setChallenge("gator.example.com", "txtvalue"), /zone "example.com" not found/);

    // Zone resolves but the record POST returns success:false -> surfaced as a Cloudflare API error.
    const apiFail: CfFetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (url.includes("/zones?name=")) return cfRes({ success: true, result: [{ id: "zone1" }] });
        if (url.includes("/dns_records?type=TXT")) return cfRes({ success: true, result: [] });
        if (url.endsWith("/dns_records") && method === "POST") return cfRes({ success: false, errors: [{ message: "insufficient permissions" }] });
        return cfRes({ success: true, result: [] });
    };
    const dns2 = new CloudflareDns01({ token: "cf-token", zone: "example.com", fetch: apiFail, logger: silent });
    await assert.rejects(() => dns2.setChallenge("gator.example.com", "txtvalue"), /Cloudflare API .*insufficient permissions/);
});

// ---------- Full AcmeService.issue orchestration ----------

test("AcmeService.issue runs the dns-01 flow and persists cert/key + fires onCert", { skip: hasOpenssl ? false : "openssl not available" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bbd-acme-"));
    try {
        const { fetch } = makeAcmeFetch();
        const cf = makeCfFetch();
        let reloaded: { key: string; cert: string } | null = null;
        const svc = new AcmeService({
            certsDir: dir,
            cert: new CertificateService(dir, silent),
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
        assert.ok(fs.existsSync(path.join(dir, "le-cert.pem")));
        assert.equal(fs.statSync(path.join(dir, "le-key.pem")).mode & 0o777, 0o600);
        assert.ok(fs.existsSync(path.join(dir, "acme-account.pem")), "account key persisted");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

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
    domain: "gator.example.com",
    directoryUrl: "https://acme.test/directory",
    cloudflareToken: "cf-token",
    cloudflareZone: "example.com",
    propagationSeconds: 0
});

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
        await assert.rejects(() => svc.issue(), /authorization for .* is invalid/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("AcmeService.issue throws when the final order does not become valid", { skip: hasOpenssl ? false : "openssl not available" }, async () => {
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
        await assert.rejects(() => svc.issue(), /order did not become valid \(status invalid\)/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
