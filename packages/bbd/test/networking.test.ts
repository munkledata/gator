import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import { WebhookDispatcher, isPublicHttpUrl, type WebhookFetch } from "../src/networking/webhook";
import { generatePkce, buildAuthorizationUrl, buildTokenExchangeBody } from "../src/networking/oauthPkce";
import { createConsoleLogger } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const noSleep = async () => {};

test("webhook signs the body with HMAC-SHA256 when a secret is set", async () => {
    let seen: { headers: Record<string, string>; body: string } | null = null;
    const fetchImpl: WebhookFetch = async (_url, init) => {
        seen = init;
        return { ok: true, status: 200 };
    };
    const wh = new WebhookDispatcher({ logger: silent, fetch: fetchImpl, sleep: noSleep });
    const ok = await wh.dispatch({ url: "https://hook.example.com", secret: "shh" }, { type: "new-message", data: { a: 1 } });
    assert.equal(ok, true);
    const expected = "sha256=" + createHmac("sha256", "shh").update(seen!.body).digest("hex");
    assert.equal(seen!.headers["X-BB-Signature"], expected);
});

test("webhook refuses an SSRF target (cloud metadata / private host) via the real isPublicHttpUrl guard", async () => {
    const calls: string[] = [];
    const wh = new WebhookDispatcher({
        logger: silent,
        fetch: async url => {
            calls.push(url);
            return { ok: true, status: 200 };
        },
        allow: isPublicHttpUrl,
        sleep: noSleep
    });
    // Link-local metadata address — rejected because it is link-local (169.254/16), not merely
    // because of its scheme. A toy `startsWith("https")` guard would pass the https case below.
    assert.equal(await wh.dispatch({ url: "http://169.254.169.254/" }, { type: "x", data: {} }), false);
    // A private host over HTTPS is still refused — proving this is the SSRF check, not a scheme check.
    assert.equal(await wh.dispatch({ url: "https://192.168.1.10/hook" }, { type: "x", data: {} }), false);
    assert.deepEqual(calls, [], "no fetch should be attempted for a disallowed target");
    // A genuinely public https target passes the guard and is delivered.
    assert.equal(await wh.dispatch({ url: "https://hooks.example.com/x" }, { type: "x", data: {} }), true);
    assert.deepEqual(calls, ["https://hooks.example.com/x"]);
});

test("webhook retries and eventually succeeds", async () => {
    let attempts = 0;
    const wh = new WebhookDispatcher({
        logger: silent,
        maxRetries: 3,
        sleep: noSleep,
        fetch: async () => {
            attempts++;
            return { ok: attempts >= 3, status: attempts >= 3 ? 200 : 500 };
        }
    });
    assert.equal(await wh.dispatch({ url: "https://h" }, { type: "x", data: {} }), true);
    assert.equal(attempts, 3);
});

test("webhook returns false after exhausting all retries when every attempt fails", async () => {
    let attempts = 0;
    const wh = new WebhookDispatcher({
        logger: silent,
        maxRetries: 3,
        sleep: noSleep,
        fetch: async () => {
            attempts++;
            return { ok: false, status: 500 };
        }
    });
    // Every attempt is a non-2xx: dispatch must resolve false, having tried initial + maxRetries times.
    assert.equal(await wh.dispatch({ url: "https://h" }, { type: "x", data: {} }), false);
    assert.equal(attempts, 4, "initial try + 3 retries");
});

test("webhook catches a thrown fetch and keeps retrying, succeeding on a later attempt", async () => {
    let attempts = 0;
    const wh = new WebhookDispatcher({
        logger: silent,
        maxRetries: 3,
        sleep: noSleep,
        fetch: async () => {
            attempts++;
            if (attempts < 3) throw new Error("ECONNRESET"); // a thrown fetch must be caught, not propagated
            return { ok: true, status: 200 };
        }
    });
    assert.equal(await wh.dispatch({ url: "https://h" }, { type: "x", data: {} }), true);
    assert.equal(attempts, 3, "two thrown attempts were caught, the third succeeded");
});

test("PKCE: challenge is base64url(SHA-256(verifier)); auth URL uses S256", () => {
    const { verifier, challenge } = generatePkce();
    assert.match(verifier, /^[A-Za-z0-9_-]+$/);
    const expected = createHash("sha256").update(verifier).digest("base64url");
    assert.equal(challenge, expected);

    const url = new URL(
        buildAuthorizationUrl({
            authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            clientId: "cid",
            redirectUri: "http://localhost:1234/cb",
            scope: "email",
            challenge,
            state: "st8"
        })
    );
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("code_challenge"), challenge);
    assert.equal(url.searchParams.get("response_type"), "code");

    const body = new URLSearchParams(buildTokenExchangeBody({
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        clientId: "cid",
        redirectUri: "http://localhost:1234/cb",
        code: "abc",
        verifier
    }));
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(body.get("code_verifier"), verifier);
});
