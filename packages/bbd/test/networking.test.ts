import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHmac, createHash } from "node:crypto";
import ts from "typescript";
import { WebhookDispatcher, isPublicHttpUrl, type TestOnlyWebhookFetch } from "../src/networking/webhook";
import type { OutboundResolver } from "../src/networking/outboundRequest";
import { generatePkce, buildAuthorizationUrl, buildTokenExchangeBody } from "../src/networking/oauthPkce";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";

const silent = createConsoleLogger("t", { level: "fatal" });
const noSleep = async () => {};
const resolvePublic: OutboundResolver = async () => [{ address: "93.184.216.34", family: 4 }];

interface CapturedLogCall {
    level: LogLevel;
    message: string;
    args: unknown[];
}

class CapturingLogger implements Logger {
    readonly calls: CapturedLogCall[] = [];

    #write(level: LogLevel, message: string, args: unknown[]): void {
        this.calls.push({ level, message, args });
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

const WEBHOOK_PRIVATE_CANARIES = {
    originHost: "private-origin-canary.example",
    path: "PRIVATE_WEBHOOK_PATH_violet_otter",
    query: "PRIVATE_WEBHOOK_QUERY_TOKEN",
    username: "PRIVATE_WEBHOOK_USERNAME",
    password: "PRIVATE_WEBHOOK_PASSWORD",
    signingSecret: "PRIVATE_WEBHOOK_SIGNING_SECRET",
    payload: "PRIVATE_WEBHOOK_PAYLOAD_PROSE_scarlet_fox",
    redirectLocation: "https://redirect-private.example/PRIVATE_REDIRECT_PATH?token=PRIVATE_REDIRECT_QUERY",
    peerAddress: "142.250.191.46",
    responseBody: "PRIVATE_WEBHOOK_RESPONSE_BODY_amber_wolf",
    errorMessage: "PRIVATE_WEBHOOK_ERROR_PROSE_silver_badger",
    errorPath: "/Users/private/webhooks/PRIVATE_WEBHOOK_ERROR_PATH.json",
    errorUrl: "https://error-user:error-password@errors.example/private?token=PRIVATE_ERROR_QUERY"
} as const;

function privateWebhookUrl(suffix: string): string {
    return (
        `https://${WEBHOOK_PRIVATE_CANARIES.originHost}/${WEBHOOK_PRIVATE_CANARIES.path}/${suffix}` +
        `?token=${WEBHOOK_PRIVATE_CANARIES.query}#PRIVATE_WEBHOOK_FRAGMENT`
    );
}

function assertWebhookLogsSafe(logger: CapturingLogger, urls: readonly string[]): string {
    assert.ok(logger.calls.length > 0, "the fixture must exercise at least one retained webhook log");
    for (const call of logger.calls) {
        assert.deepEqual(call.args, [], "every webhook Logger call must receive exactly one reviewed string");
    }
    const endpointIds = urls.map(raw => {
        const url = new URL(raw);
        url.hash = "";
        return createHash("sha256").update(url.href).digest("hex").slice(0, 12);
    });
    const reachedLogger = JSON.stringify(logger.calls);
    for (const canary of [...Object.values(WEBHOOK_PRIVATE_CANARIES), ...urls, ...endpointIds]) {
        assert.ok(!reachedLogger.includes(canary), `webhook log leaked private canary: ${canary}`);
    }
    return logger.calls.map(call => `${call.level}:${call.message}`).join("\n");
}

test("webhook signs the body with HMAC-SHA256 when a secret is set", async () => {
    let seen: Parameters<TestOnlyWebhookFetch>[1] | null = null;
    const fetchImpl: TestOnlyWebhookFetch = async (_url, init) => {
        seen = init;
        return { ok: true, status: 200, peerAddress: "93.184.216.34" };
    };
    const wh = new WebhookDispatcher({
        logger: silent,
        testOnlyFetch: fetchImpl,
        resolver: resolvePublic,
        sleep: noSleep
    });
    const ok = await wh.dispatch(
        { url: "https://hook.example.com", secret: "shh" },
        { type: "new-message", data: { a: 1 } }
    );
    assert.equal(ok, true);
    const expected = "sha256=" + createHmac("sha256", "shh").update(seen!.body).digest("hex");
    assert.equal(seen!.headers["X-BB-Signature"], expected);
    assert.equal(seen!.redirect, "manual");
    assert.ok(seen!.signal instanceof AbortSignal);
});

test("webhook refuses an SSRF target (cloud metadata / private host) via the real isPublicHttpUrl guard", async () => {
    const calls: string[] = [];
    const wh = new WebhookDispatcher({
        logger: silent,
        testOnlyFetch: async url => {
            calls.push(url);
            return { ok: true, status: 200, peerAddress: "93.184.216.34" };
        },
        allow: isPublicHttpUrl,
        resolver: resolvePublic,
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
        maxRetries: 999,
        sleep: noSleep,
        resolver: resolvePublic,
        testOnlyFetch: async () => {
            attempts++;
            return { ok: attempts >= 3, status: attempts >= 3 ? 200 : 500, peerAddress: "93.184.216.34" };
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
        resolver: resolvePublic,
        testOnlyFetch: async () => {
            attempts++;
            return { ok: false, status: 500, peerAddress: "93.184.216.34" };
        }
    });
    // Every attempt is a non-2xx: dispatch must resolve false, having tried initial + maxRetries times.
    assert.equal(await wh.dispatch({ url: "https://h" }, { type: "x", data: {} }), false);
    assert.equal(attempts, 4, "initial try + 3 retries");
});

test("webhook circuit opens, admits one probe after cooldown, and closes on success", async () => {
    let now = 0;
    let attempts = 0;
    let healthy = false;
    const wh = new WebhookDispatcher({
        logger: silent,
        resolver: resolvePublic,
        maxRetries: 0,
        circuitFailureThreshold: 2,
        circuitCooldownMs: 100,
        circuitNow: () => now,
        testOnlyFetch: async () => {
            attempts += 1;
            return { ok: healthy, status: healthy ? 204 : 500, peerAddress: "93.184.216.34" };
        }
    });
    const target = { url: "https://circuit.example/hook" };
    const event = { type: "x", data: {} };

    assert.equal(await wh.dispatch(target, event), false);
    assert.equal(await wh.dispatch(target, event), false);
    assert.equal(await wh.dispatch(target, event), false, "an open circuit fails without a request");
    assert.equal(attempts, 2);

    now = 100;
    healthy = true;
    assert.equal(await wh.dispatch(target, event), true, "one half-open probe is admitted");
    assert.equal(await wh.dispatch(target, event), true, "the successful probe closes the circuit");
    assert.equal(attempts, 4);
});

test("webhook retry sleep remains inside the logical-delivery concurrency admission", async () => {
    let attempts = 0;
    let enteredSleep!: () => void;
    const sleeping = new Promise<void>(resolve => {
        enteredSleep = resolve;
    });
    let releaseSleep!: () => void;
    const release = new Promise<void>(resolve => {
        releaseSleep = resolve;
    });
    const wh = new WebhookDispatcher({
        logger: silent,
        resolver: resolvePublic,
        maxRetries: 1,
        maxConcurrent: 1,
        maxQueued: 0,
        testOnlyFetch: async () => {
            attempts += 1;
            return { ok: attempts >= 2, status: attempts >= 2 ? 200 : 500, peerAddress: "93.184.216.34" };
        },
        sleep: async () => {
            enteredSleep();
            await release;
        }
    });

    const first = wh.dispatch({ url: "https://sleep.example/hook" }, { type: "x", data: {} });
    await sleeping;
    assert.equal(
        await wh.dispatch({ url: "https://other.example/hook" }, { type: "x", data: {} }),
        false,
        "a second delivery is rejected while the first owns its retry admission"
    );
    assert.equal(attempts, 1);
    releaseSleep();
    assert.equal(await first, true);
});

test("webhook catches a thrown fetch and keeps retrying, succeeding on a later attempt", async () => {
    let attempts = 0;
    const wh = new WebhookDispatcher({
        logger: silent,
        maxRetries: 3,
        sleep: noSleep,
        resolver: resolvePublic,
        testOnlyFetch: async () => {
            attempts++;
            if (attempts < 3) throw new Error("ECONNRESET"); // a thrown fetch must be caught, not propagated
            return { ok: true, status: 200, peerAddress: "93.184.216.34" };
        }
    });
    assert.equal(await wh.dispatch({ url: "https://h" }, { type: "x", data: {} }), true);
    assert.equal(attempts, 3, "two thrown attempts were caught, the third succeeded");
});

test("webhook re-resolves on every retry and stops when DNS changes from public to private", async () => {
    let resolutions = 0;
    let fetches = 0;
    const resolver: OutboundResolver = async () => {
        resolutions += 1;
        return resolutions === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
    };
    const wh = new WebhookDispatcher({
        logger: silent,
        resolver,
        maxRetries: 3,
        sleep: noSleep,
        testOnlyFetch: async () => {
            fetches += 1;
            return { ok: false, status: 500, peerAddress: "93.184.216.34" };
        }
    });

    assert.equal(await wh.dispatch({ url: "https://rebind.example/hook" }, { type: "x", data: {} }), false);
    assert.equal(resolutions, 2, "the retry performs a fresh resolution");
    assert.equal(fetches, 1, "the private rebound answer is rejected before a second fetch");
});

test("webhook disables redirects and does not follow a redirect target", async () => {
    let fetches = 0;
    let cancelled = false;
    const wh = new WebhookDispatcher({
        logger: silent,
        resolver: resolvePublic,
        maxRetries: 3,
        sleep: noSleep,
        testOnlyFetch: async (_url, init) => {
            fetches += 1;
            assert.equal(init.redirect, "manual");
            return {
                ok: false,
                status: 302,
                peerAddress: "93.184.216.34",
                headers: { get: name => (name.toLowerCase() === "location" ? "http://127.0.0.1/admin" : null) },
                body: {
                    getReader: () => ({ read: async () => ({ done: true }), cancel: async () => {} }),
                    cancel: async () => {
                        cancelled = true;
                    }
                }
            };
        }
    });

    assert.equal(await wh.dispatch({ url: "https://hooks.example/redirect" }, { type: "x", data: {} }), false);
    assert.equal(fetches, 1, "3xx is non-retryable and no Location target is fetched");
    assert.equal(cancelled, true, "the unused response stream is released");
});

test("webhook oversize rejection logs no endpoint, credential, or private payload data", async () => {
    const logger = new CapturingLogger();
    const url = privateWebhookUrl("oversize");
    let fetches = 0;
    const wh = new WebhookDispatcher({
        logger,
        maxRequestBytes: 1,
        testOnlyFetch: async () => {
            fetches += 1;
            return { ok: true, status: 200, peerAddress: "93.184.216.34" };
        }
    });

    assert.equal(
        await wh.dispatch(
            { url, secret: WEBHOOK_PRIVATE_CANARIES.signingSecret },
            { type: "private-event", data: { prose: WEBHOOK_PRIVATE_CANARIES.payload } }
        ),
        false
    );
    assert.equal(fetches, 0, "oversized private payloads are rejected before any request");
    assert.equal(
        assertWebhookLogsSafe(logger, [url]),
        "warn:webhook delivery rejected; code=REQUEST_TOO_LARGE"
    );
});

test("webhook validation rejection logs only its closed failure code", async () => {
    const logger = new CapturingLogger();
    const url =
        `https://${WEBHOOK_PRIVATE_CANARIES.username}:${WEBHOOK_PRIVATE_CANARIES.password}` +
        `@${WEBHOOK_PRIVATE_CANARIES.originHost}/${WEBHOOK_PRIVATE_CANARIES.path}` +
        `?token=${WEBHOOK_PRIVATE_CANARIES.query}`;
    let fetches = 0;
    const wh = new WebhookDispatcher({
        logger,
        resolver: resolvePublic,
        maxRetries: 0,
        testOnlyFetch: async () => {
            fetches += 1;
            return { ok: true, status: 200, peerAddress: "93.184.216.34" };
        }
    });

    assert.equal(
        await wh.dispatch({ url }, { type: "private-event", data: WEBHOOK_PRIVATE_CANARIES.payload }),
        false
    );
    assert.equal(fetches, 0, "credential-bearing URLs fail validation before a request");
    assert.equal(
        assertWebhookLogsSafe(logger, [url]),
        "debug:webhook delivery attempt failed; code=URL_USERINFO attempt=1"
    );
});

test("webhook redirect and peer rejection logs omit locations, peer addresses, and bodies", async () => {
    const logger = new CapturingLogger();
    const url = privateWebhookUrl("redirect-peer");
    let fetches = 0;
    let cancellations = 0;
    const responseBody = () => ({
        getReader: () => ({
            read: async () => ({ done: true }),
            cancel: async () => {
                cancellations += 1;
            }
        }),
        cancel: async () => {
            cancellations += 1;
        }
    });
    const wh = new WebhookDispatcher({
        logger,
        resolver: resolvePublic,
        maxRetries: 0,
        testOnlyFetch: async requestUrl => {
            fetches += 1;
            if (fetches === 1) {
                return {
                    ok: false,
                    status: 302,
                    url: WEBHOOK_PRIVATE_CANARIES.redirectLocation,
                    peerAddress: WEBHOOK_PRIVATE_CANARIES.peerAddress,
                    headers: {
                        get: name =>
                            name.toLowerCase() === "location"
                                ? WEBHOOK_PRIVATE_CANARIES.redirectLocation
                                : null
                    },
                    body: responseBody(),
                    text: async () => WEBHOOK_PRIVATE_CANARIES.responseBody
                };
            }
            return {
                ok: false,
                status: 502,
                url: requestUrl,
                peerAddress: WEBHOOK_PRIVATE_CANARIES.peerAddress,
                body: responseBody(),
                text: async () => WEBHOOK_PRIVATE_CANARIES.responseBody
            };
        }
    });

    assert.equal(
        await wh.dispatch({ url }, { type: "private-event", data: WEBHOOK_PRIVATE_CANARIES.payload }),
        false
    );
    assert.equal(
        await wh.dispatch({ url }, { type: "private-event", data: WEBHOOK_PRIVATE_CANARIES.payload }),
        false
    );
    assert.equal(fetches, 2);
    assert.equal(cancellations, 2, "both rejected response streams are released");
    assert.equal(
        assertWebhookLogsSafe(logger, [url]),
        "debug:webhook delivery attempt failed; code=UNEXPECTED_REDIRECT attempt=1\n" +
            "debug:webhook delivery attempt failed; code=PEER_ADDRESS_MISMATCH attempt=1"
    );
});

test("webhook request failures and retries log only bounded attempts, statuses, and codes", async () => {
    const logger = new CapturingLogger();
    const url = privateWebhookUrl("request-retry");
    const requestBodies: string[] = [];
    const signatures: string[] = [];
    const sleeps: number[] = [];
    let attempts = 0;
    let cancellations = 0;
    const hostileError = Object.assign(
        new Error(
            `${WEBHOOK_PRIVATE_CANARIES.errorMessage} ${WEBHOOK_PRIVATE_CANARIES.errorPath} ` +
                WEBHOOK_PRIVATE_CANARIES.errorUrl
        ),
        {
            code: "EACCES",
            path: WEBHOOK_PRIVATE_CANARIES.errorPath,
            url: WEBHOOK_PRIVATE_CANARIES.errorUrl
        }
    );
    const wh = new WebhookDispatcher({
        logger,
        resolver: resolvePublic,
        maxRetries: 2,
        sleep: async ms => {
            sleeps.push(ms);
        },
        testOnlyFetch: async (requestUrl, init) => {
            attempts += 1;
            requestBodies.push(init.body);
            signatures.push(init.headers["X-BB-Signature"] ?? "");
            if (attempts === 1) throw hostileError;
            return {
                ok: false,
                status: attempts === 2 ? 503 : Number.MAX_SAFE_INTEGER,
                url: requestUrl,
                peerAddress: "93.184.216.34",
                headers: {
                    get: name =>
                        name.toLowerCase() === "location"
                            ? WEBHOOK_PRIVATE_CANARIES.redirectLocation
                            : null
                },
                body: {
                    getReader: () => ({
                        read: async () => ({ done: true }),
                        cancel: async () => {
                            cancellations += 1;
                        }
                    }),
                    cancel: async () => {
                        cancellations += 1;
                    }
                },
                text: async () => WEBHOOK_PRIVATE_CANARIES.responseBody
            };
        }
    });

    assert.equal(
        await wh.dispatch(
            { url, secret: WEBHOOK_PRIVATE_CANARIES.signingSecret },
            { type: "private-event", data: { prose: WEBHOOK_PRIVATE_CANARIES.payload } }
        ),
        false
    );
    assert.equal(attempts, 3, "the initial request and two bounded retries still run");
    assert.deepEqual(sleeps, [250, 500], "the retry backoff remains unchanged");
    assert.equal(cancellations, 2, "both non-success response streams are released");
    assert.ok(requestBodies.every(body => body.includes(WEBHOOK_PRIVATE_CANARIES.payload)));
    assert.ok(
        signatures.every(signature => signature === wh.sign(requestBodies[0]!, WEBHOOK_PRIVATE_CANARIES.signingSecret)),
        "the private signing secret still produces the request signature"
    );
    assert.equal(
        assertWebhookLogsSafe(logger, [url]),
        "debug:webhook delivery attempt failed; code=NETWORK_ERROR attempt=1\n" +
            "debug:webhook delivery response rejected; status=503 attempt=2\n" +
            "debug:webhook delivery response rejected; status=invalid attempt=3"
    );
});

test("webhook timeout logs omit the full URL and hostile abort error", async () => {
    const logger = new CapturingLogger();
    const url = privateWebhookUrl("timeout");
    const wh = new WebhookDispatcher({
        logger,
        resolver: resolvePublic,
        requestTimeoutMs: 5,
        maxRetries: 0,
        testOnlyFetch: async (requestUrl, init) =>
            new Promise((_resolve, reject) => {
                init.signal.addEventListener("abort", () => {
                    reject(
                        Object.assign(
                            new Error(
                                `${WEBHOOK_PRIVATE_CANARIES.errorMessage} ${requestUrl} ` +
                                    `${WEBHOOK_PRIVATE_CANARIES.errorPath} ${WEBHOOK_PRIVATE_CANARIES.errorUrl}`
                            ),
                            {
                                code: "ETIMEDOUT",
                                path: WEBHOOK_PRIVATE_CANARIES.errorPath,
                                url: WEBHOOK_PRIVATE_CANARIES.errorUrl
                            }
                        )
                    );
                });
            })
    });

    assert.equal(
        await wh.dispatch(
            { url, secret: WEBHOOK_PRIVATE_CANARIES.signingSecret },
            { type: "private-event", data: WEBHOOK_PRIVATE_CANARIES.payload }
        ),
        false
    );
    assert.equal(
        assertWebhookLogsSafe(logger, [url]),
        "debug:webhook delivery attempt failed; code=TIMEOUT attempt=1"
    );
});

test("webhook full admission logs a fixed queue failure without endpoint data", async () => {
    const logger = new CapturingLogger();
    const firstUrl = privateWebhookUrl("admission-active");
    const secondUrl = privateWebhookUrl("admission-rejected");
    let resolveStarted!: () => void;
    const started = new Promise<void>(resolve => (resolveStarted = resolve));
    let resolveRequest!: (value: {
        ok: boolean;
        status: number;
        peerAddress: string;
    }) => void;
    const pendingRequest = new Promise<{
        ok: boolean;
        status: number;
        peerAddress: string;
    }>(resolve => (resolveRequest = resolve));
    let fetches = 0;
    const wh = new WebhookDispatcher({
        logger,
        resolver: resolvePublic,
        maxConcurrent: 1,
        maxQueued: 0,
        testOnlyFetch: async () => {
            fetches += 1;
            resolveStarted();
            return pendingRequest;
        }
    });
    const first = wh.dispatch(
        { url: firstUrl, secret: WEBHOOK_PRIVATE_CANARIES.signingSecret },
        { type: "private-event", data: WEBHOOK_PRIVATE_CANARIES.payload }
    );
    await started;

    assert.equal(
        await wh.dispatch(
            { url: secondUrl, secret: WEBHOOK_PRIVATE_CANARIES.signingSecret },
            { type: "private-event", data: WEBHOOK_PRIVATE_CANARIES.payload }
        ),
        false
    );
    assert.equal(fetches, 1, "the full zero-capacity queue still rejects before a second request");
    resolveRequest({ ok: true, status: 200, peerAddress: "93.184.216.34" });
    assert.equal(await first, true);
    assert.equal(
        assertWebhookLogsSafe(logger, [firstUrl, secondUrl]),
        "debug:webhook delivery admission failed; code=CONCURRENCY_LIMIT"
    );
});

test("webhook open-circuit logging omits its private endpoint key and payload", async () => {
    const logger = new CapturingLogger();
    const url = privateWebhookUrl("circuit");
    let fetches = 0;
    const wh = new WebhookDispatcher({
        logger,
        resolver: resolvePublic,
        maxRetries: 0,
        circuitFailureThreshold: 1,
        circuitCooldownMs: 1_000,
        testOnlyFetch: async () => {
            fetches += 1;
            return { ok: false, status: 500, peerAddress: "93.184.216.34" };
        }
    });
    const target = { url, secret: WEBHOOK_PRIVATE_CANARIES.signingSecret };
    const event = { type: "private-event", data: WEBHOOK_PRIVATE_CANARIES.payload };

    assert.equal(await wh.dispatch(target, event), false);
    assert.equal(await wh.dispatch(target, event), false);
    assert.equal(fetches, 1, "the open circuit still skips the second request");
    assert.equal(
        assertWebhookLogsSafe(logger, [url]),
        "debug:webhook delivery response rejected; status=500 attempt=1\n" +
            "debug:webhook delivery skipped; code=CIRCUIT_OPEN attempt=1"
    );
});

test("WebhookDispatcher Logger calls have a reviewed one-string-argument AST inventory", () => {
    const sourcePath = new URL("../src/networking/webhook.ts", import.meta.url);
    const source = fs.readFileSync(sourcePath, "utf8");
    const sourceFile = ts.createSourceFile(
        sourcePath.pathname,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS
    );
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

    assert.equal(calls.length, 6, "audit every WebhookDispatcher Logger call");
    for (const call of calls) {
        assert.equal(call.arguments.length, 1, `${call.getText(sourceFile)} must receive exactly one argument`);
        assert.doesNotMatch(
            call.arguments[0]!.getText(sourceFile),
            /endpoint|origin|target\.url|\.message|\.stack|peerAddress|location|\bbody\b|\bevent\b|\bsecret\b/,
            "Logger argument must not read endpoint identity, transport data, payloads, or raw errors"
        );
    }
    assert.deepEqual(
        calls.map(call => call.arguments[0]!.getText(sourceFile)),
        [
            '"webhook delivery rejected; code=REQUEST_TOO_LARGE"',
            '`webhook delivery skipped; code=CIRCUIT_OPEN attempt=${attempt + 1}`',
            '`webhook delivery response rejected; status=${safeHttpStatus(res.status)} attempt=${attempt + 1}`',
            '`webhook delivery attempt failed; code=${code} attempt=${attempt + 1}`',
            '`webhook delivery admission failed; code=${code}`',
            '"webhook dispatcher stop drain expired; outcome=incomplete"'
        ],
        "each retained log has a reviewed fixed context and only bounded metadata"
    );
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

    const body = new URLSearchParams(
        buildTokenExchangeBody({
            tokenEndpoint: "https://oauth2.googleapis.com/token",
            clientId: "cid",
            redirectUri: "http://localhost:1234/cb",
            code: "abc",
            verifier
        })
    );
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(body.get("code_verifier"), verifier);
});
