import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Fastify from "fastify";
import { mountFirebaseSetupRoutes } from "../src/api/firebaseSetupRoutes";
import { buildGoogleAuthUrl, exchangeCodeForToken, type OAuthFetch, type OAuthFetchResponse } from "../src/notifications/fcm/googleOAuth";
import { provisionFirebase } from "../src/notifications/fcm/firebaseProvisioner";
import { FirebaseSetupService, type SetupState } from "../src/notifications/fcm/FirebaseSetupService";
import type { Logger } from "../src/core/logger";
import { formatSafeErrorMetadata } from "../src/core/safeError";

const jsonRes = (v: unknown): OAuthFetchResponse => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(v),
    json: async () => v
});

async function rejectedError(promise: Promise<unknown>): Promise<Error> {
    return promise.then(
        () => {
            throw new Error("expected promise to reject");
        },
        error => {
            assert.ok(error instanceof Error);
            return error;
        }
    );
}

function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
} {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

test("buildGoogleAuthUrl produces a PKCE code-flow consent URL", () => {
    const url = buildGoogleAuthUrl({ clientId: "CID", redirectUri: "http://127.0.0.1:1234/oauth/callback", challenge: "CHAL", state: "ST" });
    assert.ok(url.startsWith("https://accounts.google.com/o/oauth2/v2/auth?"));
    const q = new URL(url).searchParams;
    assert.equal(q.get("client_id"), "CID");
    assert.equal(q.get("redirect_uri"), "http://127.0.0.1:1234/oauth/callback");
    assert.equal(q.get("response_type"), "code");
    assert.equal(q.get("code_challenge"), "CHAL");
    assert.equal(q.get("code_challenge_method"), "S256");
    assert.equal(q.get("state"), "ST");
    assert.ok(url.includes("access_type=offline"));
    assert.ok(q.get("scope")!.includes("cloud-platform"));
});

test("exchangeCodeForToken posts the code+verifier and returns the access token; secret added only when given", async () => {
    const bodies: string[] = [];
    const fetch: OAuthFetch = async (_url, init) => {
        bodies.push(init.body ?? "");
        return jsonRes({ access_token: "ACCESS" });
    };
    const token = await exchangeCodeForToken({ code: "CODE", verifier: "VER", clientId: "CID", redirectUri: "RURI", fetch });
    assert.equal(token, "ACCESS");
    assert.ok(bodies[0]!.includes("grant_type=authorization_code"));
    assert.ok(bodies[0]!.includes("code=CODE"));
    assert.ok(bodies[0]!.includes("code_verifier=VER"));
    assert.ok(!bodies[0]!.includes("client_secret"));

    await exchangeCodeForToken({ code: "C", verifier: "V", clientId: "CID", redirectUri: "R", clientSecret: "SECRET", fetch });
    assert.ok(bodies[1]!.includes("client_secret=SECRET"));
});

test("exchangeCodeForToken throws on a non-2xx response", async () => {
    const providerCanary = "bad token=PRIVATE /Users/alice/oauth.json https://example.test/private";
    let errorBodyRead = false;
    const fetch: OAuthFetch = async () => ({
        ok: false,
        status: 400,
        text: async () => {
            errorBodyRead = true;
            return providerCanary;
        }
    });
    const failure = await rejectedError(
        exchangeCodeForToken({
            code: "AUTH_CODE_CANARY",
            verifier: "VERIFIER_CANARY",
            clientId: "CLIENT_ID_CANARY",
            clientSecret: "CLIENT_SECRET_CANARY",
            redirectUri: "https://example.test/callback?private=yes",
            fetch
        })
    );
    assert.equal(failure.message, "Google token exchange failed; http_status=400");
    assert.equal(errorBodyRead, false);
    for (const canary of [
        providerCanary,
        "AUTH_CODE_CANARY",
        "VERIFIER_CANARY",
        "CLIENT_ID_CANARY",
        "CLIENT_SECRET_CANARY",
        "example.test"
    ]) {
        assert.equal(failure.message.includes(canary), false, `failure leaked ${canary}`);
    }
});

test("exchangeCodeForToken throws when a 2xx response omits access_token", async () => {
    const fetch: OAuthFetch = async () => jsonRes({}); // ok, 200, but no access_token
    await assert.rejects(
        () => exchangeCodeForToken({ code: "c", verifier: "v", clientId: "id", redirectUri: "r", fetch }),
        /missing access_token/
    );
});

test("exchangeCodeForToken classifies Google JSON before Firebase Bearer authority", async () => {
    const privateCanary = "PRIVATE_FIREBASE_OAUTH_CANARY_34d1";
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
        const fetch: OAuthFetch = async () => ({
            ok: true,
            status: 200,
            text: async () => body
        });
        const failure = await rejectedError(
            exchangeCodeForToken({ code: "c", verifier: "v", clientId: "id", redirectUri: "r", fetch })
        );
        assert.match(failure.message, /^Google token response (?:was invalid|missing access_token)$/);
        assert.equal(failure.message.includes(privateCanary), false);
    }

    const fetch: OAuthFetch = async () => jsonRes({
        access_token: "opaque-token",
        token_type: "Bearer",
        refresh_token: privateCanary
    });
    assert.equal(
        await exchangeCodeForToken({ code: "c", verifier: "v", clientId: "id", redirectUri: "r", fetch }),
        "opaque-token",
        "unrelated additive provider fields remain compatible"
    );
});

test("exchangeCodeForToken aborts a stalled request and returns a closed timeout", async () => {
    const privateCanary = "violet oauth secret /Users/alice/key.json https://example.test/?token=x";
    let requestSignal: AbortSignal | undefined;
    const fetch: OAuthFetch = async (_url, init) => {
        requestSignal = init.signal;
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(Object.assign(new Error(privateCanary), { name: "AbortError" })), {
                once: true
            });
        });
    };

    const startedAt = Date.now();
    const failure = await rejectedError(
        exchangeCodeForToken({
            code: "AUTH_CODE_CANARY",
            verifier: "VERIFIER_CANARY",
            clientId: "CLIENT_ID_CANARY",
            clientSecret: "CLIENT_SECRET_CANARY",
            redirectUri: "https://example.test/private",
            fetch,
            requestTimeoutMs: 5
        })
    );
    assert.ok(Date.now() - startedAt < 1000, "the stalled exchange returns within a finite deadline");
    assert.equal(requestSignal?.aborted, true);
    assert.equal(failure.message, "Google token exchange failed; code=TIMEOUT");
    assert.equal(failure.message.includes(privateCanary), false);
    assert.equal(failure.message.includes("AUTH_CODE_CANARY"), false);
    assert.equal(failure.message.includes("CLIENT_SECRET_CANARY"), false);
});

test("exchangeCodeForToken cancels an oversized token response without exposing it", async () => {
    const tokenCanary = "ACCESS_TOKEN_PRIVATE_CANARY";
    const bytes = Buffer.from(JSON.stringify({ access_token: tokenCanary, padding: "x".repeat(256) }));
    let read = false;
    let cancelled = false;
    const fetch: OAuthFetch = async () => ({
        ok: true,
        status: 200,
        text: async () => {
            throw new Error("streaming response must not use text()");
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

    const failure = await rejectedError(
        exchangeCodeForToken({ code: "c", verifier: "v", clientId: "id", redirectUri: "r", fetch, maxResponseBytes: 32 })
    );
    assert.equal(failure.message, "Google token exchange failed; code=RESPONSE_TOO_LARGE");
    assert.equal(cancelled, true);
    assert.equal(failure.message.includes(tokenCanary), false);
});

/**
 * A fake Google that walks the whole provisioning state machine to a key.
 * firebaseAlreadyAdded: addFirebase answers 409, as Google does for a project that already has Firebase.
 * servicesAlreadyEnabled: each enable answers with an operation that is already done, as Google does
 * for an API that is already on.
 */
function googleFake(
    options: {
        existingProjectId?: string;
        serviceAccountId?: string;
        existingUserManagedKeyName?: string;
        firebaseAlreadyAdded?: boolean;
        servicesAlreadyEnabled?: boolean;
    } = {}
) {
    const projectId = options.existingProjectId ?? "gator-abcd";
    const serviceAccountId = options.serviceAccountId ?? "SA123";
    const SA = {
        project_id: projectId,
        client_email: `svc@${projectId}.iam`,
        private_key: "PEM",
        private_key_id: "RAW_PROVIDER_FIELD"
    };
    const calls: { method: string; url: string }[] = [];
    const fetch: OAuthFetch = async (url, init) => {
        calls.push({ method: init.method, url });
        if (url.includes("cloudresourcemanager.googleapis.com/v1/projects?filter")) {
            return jsonRes({
                projects: options.existingProjectId
                    ? [{ projectId: options.existingProjectId, name: "Gator", lifecycleState: "ACTIVE" }]
                    : []
            });
        }
        if (url.endsWith("/v1/projects") && init.method === "POST") return jsonRes({ name: "operations/crm-1" });
        if (url.includes("cloudresourcemanager.googleapis.com/v1/operations/")) return jsonRes({ done: true });
        if (url.endsWith(":enable")) {
            return jsonRes(
                options.servicesAlreadyEnabled
                    ? { name: "operations/noop.DONE_OPERATION", done: true }
                    : { name: "operations/su-1" }
            );
        }
        if (url.includes("serviceusage.googleapis.com/v1/operations/")) return jsonRes({ done: true });
        if (url.includes(":addFirebase")) {
            if (options.firebaseAlreadyAdded) {
                return {
                    ok: false,
                    status: 409,
                    text: async () => '{"error":{"code":409,"status":"ALREADY_EXISTS"}}',
                    json: async () => ({})
                };
            }
            return jsonRes({ name: "operations/fb-1" });
        }
        if (url.includes("firebase.googleapis.com/v1beta1/operations/")) return jsonRes({ done: true });
        if (url.includes("/serviceAccounts") && !url.includes("/keys")) {
            return jsonRes({ accounts: [{ displayName: "firebase-adminsdk-x", uniqueId: serviceAccountId }] });
        }
        if (url.includes("/keys") && init.method === "GET") {
            return jsonRes({
                keys: options.existingUserManagedKeyName
                    ? [{ name: options.existingUserManagedKeyName, keyType: "USER_MANAGED" }]
                    : []
            });
        }
        if (url.includes("/keys") && init.method === "POST") return jsonRes({ privateKeyData: Buffer.from(JSON.stringify(SA)).toString("base64") });
        return jsonRes({});
    };
    return { calls, fetch, SA };
}

test("provisionFirebase walks create→enable→addFirebase→key and returns the service account", async () => {
    const g = googleFake();
    const steps: string[] = [];
    const result = await provisionFirebase({
        accessToken: "ACCESS",
        fetch: g.fetch,
        projectName: "Gator",
        onProgress: s => steps.push(s),
        sleep: async () => undefined,
        suffix: () => "abcd",
        pollAttempts: 3,
        pollDelayMs: 0
    });
    assert.equal(result.projectId, "gator-abcd");
    assert.deepEqual(result.serviceAccount, g.SA);
    // It created the project, enabled APIs, added Firebase, and minted a key.
    assert.ok(g.calls.some(c => c.method === "POST" && c.url.endsWith("/v1/projects")));
    assert.ok(
        g.calls.some(
            c =>
                c.method === "POST" &&
                c.url === "https://serviceusage.googleapis.com/v1/projects/gator-abcd/services/fcm.googleapis.com:enable"
        ),
        "the provisioned project explicitly enables the FCM HTTP v1 API"
    );
    assert.ok(g.calls.some(c => c.url.includes(":addFirebase")));
    assert.ok(g.calls.some(c => c.method === "POST" && c.url.includes("/keys")));
    assert.equal(steps[steps.length - 1], "Key generated.");
    assert.equal(steps.includes("Done."), false);
});

test("provisionFirebase preserves every pre-existing service-account key", async () => {
    const existingProjectId = "gator-existing-42";
    const existingServiceAccountId = "104567890123456789012";
    const existingKeyCanary =
        `projects/${existingProjectId}/serviceAccounts/${existingServiceAccountId}/keys/PREEXISTING_KEY_MUST_SURVIVE`;
    const g = googleFake({
        existingProjectId,
        serviceAccountId: existingServiceAccountId,
        existingUserManagedKeyName: existingKeyCanary
    });

    const result = await provisionFirebase({
        accessToken: "ACCESS",
        fetch: g.fetch,
        projectName: "Gator",
        sleep: async () => undefined,
        suffix: () => "abcd",
        pollAttempts: 3,
        pollDelayMs: 0
    });

    assert.equal(result.projectId, existingProjectId);
    assert.equal(result.serviceAccount.project_id, existingProjectId);
    assert.equal(
        g.calls.some(call => call.method === "POST" && call.url === "https://cloudresourcemanager.googleapis.com/v1/projects"),
        false,
        "an active matching project is reused"
    );
    const keyRequests = g.calls.filter(call => call.url.includes("/keys"));
    assert.deepEqual(keyRequests, [
        {
            method: "POST",
            url: `https://iam.googleapis.com/v1/projects/${existingProjectId}/serviceAccounts/${existingServiceAccountId}/keys`
        }
    ]);
    assert.equal(keyRequests.some(call => call.method === "GET"), false, "existing keys are never listed");
    assert.equal(keyRequests.some(call => call.method === "DELETE"), false, "existing keys are never deleted");
    assert.equal(JSON.stringify(g.calls).includes(existingKeyCanary), false, "the old key is never targeted");
});

test("provisionFirebase re-runs on a Gator project that already has Firebase and its APIs on", async () => {
    const existingProjectId = "gator-existing-42";
    const g = googleFake({ existingProjectId, firebaseAlreadyAdded: true, servicesAlreadyEnabled: true });
    const steps: string[] = [];

    const result = await provisionFirebase({
        accessToken: "ACCESS",
        fetch: g.fetch,
        projectName: "Gator",
        onProgress: s => steps.push(s),
        sleep: async () => undefined,
        suffix: () => "abcd",
        pollAttempts: 3,
        pollDelayMs: 0
    });

    assert.equal(result.projectId, existingProjectId);
    assert.deepEqual(result.serviceAccount, g.SA);
    assert.ok(
        g.calls.some(
            call => call.method === "GET" && call.url === `https://iam.googleapis.com/v1/projects/${existingProjectId}/serviceAccounts`
        ),
        "setup goes on to look up the Firebase service account"
    );
    assert.ok(
        g.calls.some(
            call =>
                call.method === "POST" &&
                call.url === `https://iam.googleapis.com/v1/projects/${existingProjectId}/serviceAccounts/SA123/keys`
        ),
        "setup mints a key"
    );
    assert.equal(
        g.calls.some(call => call.url.includes("noop.DONE_OPERATION")),
        false,
        "an enable answer that is already done is not polled"
    );
    assert.ok(steps.includes("Firebase was already added to this project."));
});

test("provisionFirebase still fails on any other addFirebase error and keeps its HTTP status for the log", async () => {
    const g = googleFake();
    const fetch: OAuthFetch = async (url, init) => {
        if (url.includes(":addFirebase")) {
            return { ok: false, status: 500, text: async () => "PRIVATE_PROVIDER_PROSE", json: async () => ({}) };
        }
        return g.fetch(url, init);
    };

    const failure = await rejectedError(
        provisionFirebase({
            accessToken: "ACCESS",
            fetch,
            projectName: "Gator",
            sleep: async () => undefined,
            suffix: () => "abcd",
            pollAttempts: 3,
            pollDelayMs: 0
        })
    );

    assert.equal(failure.message, "Firebase provisioning request failed; operation=firebase-add; http_status=500");
    assert.equal(formatSafeErrorMetadata(failure), "status=500");
    assert.equal(g.calls.some(call => call.url.includes("/serviceAccounts")), false, "setup stops at the failed step");
});

test("provisionFirebase safely propagates key-create quota and network failures", async () => {
    const privateCanary = "PRIVATE_KEY_CREATE_FAILURE /Users/alice/firebase.json?token=secret";
    const fixtures = [
        {
            kind: "quota",
            expected: "Firebase provisioning request failed; operation=service-account-key-create; http_status=429"
        },
        {
            kind: "network",
            expected: "Firebase provisioning request failed; operation=service-account-key-create; code=NETWORK_ERROR"
        }
    ] as const;

    for (const fixture of fixtures) {
        const g = googleFake();
        let createAttempts = 0;
        let responseBodyRead = false;
        const fetch: OAuthFetch = async (url, init) => {
            if (url.includes("/keys") && init.method === "POST") {
                createAttempts += 1;
                if (fixture.kind === "quota") {
                    return {
                        ok: false,
                        status: 429,
                        text: async () => {
                            responseBodyRead = true;
                            return privateCanary;
                        }
                    };
                }
                throw new Error(privateCanary);
            }
            return g.fetch(url, init);
        };

        const failure = await rejectedError(
            provisionFirebase({
                accessToken: "ACCESS_TOKEN_CANARY",
                fetch,
                projectName: "Gator",
                sleep: async () => undefined,
                suffix: () => "abcd",
                pollAttempts: 3,
                pollDelayMs: 0
            })
        );

        assert.equal(failure.message, fixture.expected, fixture.kind);
        assert.equal(createAttempts, 1, `${fixture.kind}: the key create is attempted exactly once`);
        assert.equal(responseBodyRead, false, `${fixture.kind}: provider prose is never read`);
        assert.equal(failure.message.includes(privateCanary), false, `${fixture.kind}: provider prose stays private`);
        assert.equal(
            g.calls.some(call => call.method === "DELETE"),
            false,
            `${fixture.kind}: a failed create never triggers destructive cleanup`
        );
    }
});

test("provisionFirebase throws when a long-running operation reports an error", async () => {
    const g = googleFake();
    const providerCanary = "private service-account=/Users/alice/key.json https://example.test/?token=x";
    const fetch: OAuthFetch = async (url, init) => {
        // Make the project-creation operation come back done-with-error.
        if (url.includes("cloudresourcemanager.googleapis.com/v1/operations/")) {
            return jsonRes({ done: true, error: { code: 13, message: providerCanary } });
        }
        return g.fetch(url, init);
    };
    const failure = await rejectedError(
        provisionFirebase({
            accessToken: "ACCESS_TOKEN_CANARY",
            fetch,
            projectName: "Gator",
            sleep: async () => undefined,
            suffix: () => "abcd",
            pollAttempts: 3,
            pollDelayMs: 0
        })
    );
    assert.equal(failure.message, "Firebase provisioning operation failed; operation=project-create-poll");
    assert.equal(failure.message.includes(providerCanary), false);
    assert.equal(failure.message.includes("ACCESS_TOKEN_CANARY"), false);
});

test("provisionFirebase rejects malformed consumed provider fields before later mutations", async () => {
    const providerCanary = "PRIVATE_MALFORMED_FIREBASE_RESPONSE_CANARY";
    const noProjectCreate = (call: { method: string; url: string }): boolean =>
        call.method === "POST" && call.url.endsWith("/v1/projects");
    const noManagementMutation = (call: { method: string; url: string }): boolean =>
        call.url.includes(":enable") || call.url.includes(":addFirebase") || call.url.includes("/keys");
    const noServiceAccountOrKeyWork = (call: { method: string; url: string }): boolean =>
        call.url.includes("/serviceAccounts");
    const noKeyMutation = (call: { method: string; url: string }): boolean => call.url.includes("/keys");
    const fixtures = [
        {
            name: "non-object project-list response",
            matches: (url: string, _method: string) => url.includes("/projects?filter="),
            response: [providerCanary],
            operation: "project-list",
            forbidden: noProjectCreate
        },
        {
            name: "non-array projects field",
            matches: (url: string, _method: string) => url.includes("/projects?filter="),
            response: { projects: { providerCanary } },
            operation: "project-list",
            forbidden: noProjectCreate
        },
        {
            name: "non-string project id",
            matches: (url: string, _method: string) => url.includes("/projects?filter="),
            response: { projects: [{ projectId: { providerCanary } }] },
            operation: "project-list",
            forbidden: noProjectCreate
        },
        {
            name: "non-string project-create operation name",
            matches: (url: string, method: string) => method === "POST" && url.endsWith("/v1/projects"),
            response: { name: { providerCanary } },
            operation: "project-create",
            forbidden: noManagementMutation
        },
        {
            name: "non-boolean operation completion",
            matches: (url: string, _method: string) => url.includes("cloudresourcemanager.googleapis.com/v1/operations/"),
            response: { done: "true", providerCanary },
            operation: "project-create-poll",
            forbidden: noManagementMutation
        },
        {
            name: "non-object operation error",
            matches: (url: string, _method: string) => url.includes("cloudresourcemanager.googleapis.com/v1/operations/"),
            response: { done: true, error: providerCanary },
            operation: "project-create-poll",
            forbidden: noManagementMutation
        },
        {
            name: "non-object operation response",
            matches: (url: string, _method: string) => url.includes("cloudresourcemanager.googleapis.com/v1/operations/"),
            response: { done: true, response: providerCanary },
            operation: "project-create-poll",
            forbidden: noManagementMutation
        },
        {
            name: "missing service-enable operation name",
            matches: (url: string, _method: string) => url.endsWith(":enable"),
            response: {},
            operation: "service-enable",
            forbidden: noManagementMutation
        },
        {
            name: "non-string service-enable operation name",
            matches: (url: string, _method: string) => url.endsWith(":enable"),
            response: { name: [providerCanary] },
            operation: "service-enable",
            forbidden: noManagementMutation
        },
        {
            name: "empty firebase-add operation name",
            matches: (url: string, _method: string) => url.endsWith(":addFirebase"),
            response: { name: "" },
            operation: "firebase-add",
            forbidden: noServiceAccountOrKeyWork
        },
        {
            name: "non-array service accounts field",
            matches: (url: string, _method: string) => url.includes("/serviceAccounts") && !url.includes("/keys"),
            response: { accounts: { providerCanary } },
            operation: "service-account-list",
            forbidden: noKeyMutation
        },
        {
            name: "non-string service-account display name",
            matches: (url: string, _method: string) => url.includes("/serviceAccounts") && !url.includes("/keys"),
            response: { accounts: [{ displayName: { providerCanary }, uniqueId: "SA123" }] },
            operation: "service-account-list",
            forbidden: noKeyMutation
        },
        {
            name: "non-string matching service-account id",
            matches: (url: string, _method: string) => url.includes("/serviceAccounts") && !url.includes("/keys"),
            response: { accounts: [{ displayName: "firebase-adminsdk-x", uniqueId: { providerCanary } }] },
            operation: "service-account-list",
            forbidden: noKeyMutation
        },
        {
            name: "non-string key data",
            matches: (url: string, method: string) => method === "POST" && url.includes("/keys"),
            response: { privateKeyData: { providerCanary } },
            operation: "service-account-key-create",
            forbidden: (call: { method: string }) => call.method === "DELETE"
        }
    ];

    for (const fixture of fixtures) {
        const g = googleFake();
        const observed: { method: string; url: string }[] = [];
        const fetch: OAuthFetch = async (url, init) => {
            observed.push({ method: init.method, url });
            if (fixture.matches(url, init.method)) return jsonRes(fixture.response);
            return g.fetch(url, init);
        };

        const failure = await rejectedError(
            provisionFirebase({
                accessToken: "ACCESS_TOKEN_CANARY",
                fetch,
                projectName: "Gator",
                sleep: async () => undefined,
                suffix: () => "abcd",
                pollAttempts: 1,
                pollDelayMs: 0
            })
        );

        const expected = fixture.operation === "service-account-key-create"
            ? "Firebase service-account key response was invalid"
            : `Firebase provisioning response was invalid; operation=${fixture.operation}`;
        assert.equal(failure.message, expected, fixture.name);
        assert.equal(failure.message.includes(providerCanary), false, fixture.name);
        assert.equal(failure.message.includes("ACCESS_TOKEN_CANARY"), false, fixture.name);
        const matchedAt = observed.findIndex(call => fixture.matches(call.url, call.method));
        assert.notEqual(matchedAt, -1, `${fixture.name}: the malformed response fixture was reached`);
        assert.equal(
            observed.slice(matchedAt + 1).some(fixture.forbidden),
            false,
            `${fixture.name}: no later mutation is dispatched`
        );
    }
});

test("provisionFirebase throws when an operation never finishes (poll timeout)", async () => {
    const g = googleFake();
    const fetch: OAuthFetch = async (url, init) => {
        // The project-creation operation never becomes done.
        if (url.includes("cloudresourcemanager.googleapis.com/v1/operations/")) return jsonRes({ done: false });
        return g.fetch(url, init);
    };
    await assert.rejects(
        () =>
            provisionFirebase({
                accessToken: "ACCESS",
                fetch,
                projectName: "Gator",
                sleep: async () => undefined,
                suffix: () => "abcd",
                pollAttempts: 1,
                pollDelayMs: 0
            }),
        /operation timed out/
    );
});

test("provisionFirebase throws when the firebase-adminsdk service account never appears", async () => {
    const g = googleFake();
    const fetch: OAuthFetch = async (url, init) => {
        // The service-account list stays empty, so the adminsdk account is never found.
        if (url.includes("/serviceAccounts") && !url.includes("/keys")) return jsonRes({ accounts: [] });
        return g.fetch(url, init);
    };
    await assert.rejects(
        () =>
            provisionFirebase({
                accessToken: "ACCESS",
                fetch,
                projectName: "Gator",
                sleep: async () => undefined,
                suffix: () => "abcd",
                pollAttempts: 1,
                pollDelayMs: 0
            }),
        /service account was not created in time/
    );
});

test("provisionFirebase closes an HTTP failure without reading or exposing its body, URL, or token", async () => {
    const providerCanary = "private body /Users/alice/service.json https://example.test/?token=x";
    let errorBodyRead = false;
    const fetch: OAuthFetch = async () => ({
        ok: false,
        status: 403,
        text: async () => {
            errorBodyRead = true;
            return providerCanary;
        }
    });

    const failure = await rejectedError(
        provisionFirebase({ accessToken: "ACCESS_TOKEN_CANARY", fetch, projectName: "PROJECT_NAME_CANARY", sleep: async () => undefined })
    );
    assert.equal(failure.message, "Firebase provisioning request failed; operation=project-list; http_status=403");
    assert.equal(errorBodyRead, false);
    for (const canary of [providerCanary, "ACCESS_TOKEN_CANARY", "PROJECT_NAME_CANARY", "googleapis.com"]) {
        assert.equal(failure.message.includes(canary), false, `failure leaked ${canary}`);
    }
});

test("provisionFirebase aborts a stalled API request and returns a closed timeout", async () => {
    const privateCanary = "violet network prose /Users/alice/key.json https://example.test/?secret=x";
    let requestSignal: AbortSignal | undefined;
    const fetch: OAuthFetch = async (_url, init) => {
        requestSignal = init.signal;
        return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(Object.assign(new Error(privateCanary), { name: "AbortError" })), {
                once: true
            });
        });
    };

    const startedAt = Date.now();
    const failure = await rejectedError(
        provisionFirebase({
            accessToken: "ACCESS_TOKEN_CANARY",
            fetch,
            projectName: "Gator",
            sleep: async () => undefined,
            requestTimeoutMs: 5
        })
    );
    assert.ok(Date.now() - startedAt < 1000, "the stalled API request returns within a finite deadline");
    assert.equal(requestSignal?.aborted, true);
    assert.equal(failure.message, "Firebase provisioning request failed; operation=project-list; code=TIMEOUT");
    assert.equal(failure.message.includes(privateCanary), false);
    assert.equal(failure.message.includes("ACCESS_TOKEN_CANARY"), false);
});

test("provisionFirebase cancels an oversized API response without exposing it", async () => {
    const providerCanary = "PRIVATE_SERVICE_ACCOUNT_KEY_CANARY";
    const bytes = Buffer.from(JSON.stringify({ projects: [], private_key: providerCanary, padding: "x".repeat(256) }));
    let read = false;
    let cancelled = false;
    const fetch: OAuthFetch = async () => ({
        ok: true,
        status: 200,
        text: async () => {
            throw new Error("streaming response must not use text()");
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

    const failure = await rejectedError(
        provisionFirebase({
            accessToken: "ACCESS_TOKEN_CANARY",
            fetch,
            projectName: "Gator",
            sleep: async () => undefined,
            maxResponseBytes: 32
        })
    );
    assert.equal(failure.message, "Firebase provisioning request failed; operation=project-list; code=RESPONSE_TOO_LARGE");
    assert.equal(cancelled, true);
    assert.equal(failure.message.includes(providerCanary), false);
    assert.equal(failure.message.includes("ACCESS_TOKEN_CANARY"), false);
});

test("provisionFirebase rejects malformed or incomplete key material without exposing it", async () => {
    const privateCanary = "PRIVATE KEY /Users/alice/service-account.json https://example.test/?token=x";
    const fixtures = [
        { name: "non-JSON key data", decoded: privateCanary },
        { name: "empty JSON object", decoded: "{}" }
    ];

    for (const fixture of fixtures) {
        const g = googleFake();
        const fetch: OAuthFetch = async (url, init) => {
            if (url.includes("/keys") && init.method === "POST") {
                return jsonRes({ privateKeyData: Buffer.from(fixture.decoded).toString("base64") });
            }
            return g.fetch(url, init);
        };

        const failure = await rejectedError(
            provisionFirebase({
                accessToken: "ACCESS_TOKEN_CANARY",
                fetch,
                projectName: "Gator",
                sleep: async () => undefined,
                suffix: () => "abcd",
                pollAttempts: 3,
                pollDelayMs: 0
            })
        );
        assert.equal(failure.message, "Firebase service-account key response was invalid", fixture.name);
        assert.equal(failure.message.includes(privateCanary), false, fixture.name);
        assert.equal(failure.message.includes("ACCESS_TOKEN_CANARY"), false, fixture.name);
    }
});

test("FirebaseSetupService: begin returns a consent URL; wrong state is rejected; happy path saves + completes", async () => {
    const g = googleFake();
    // The service's fetch handles both the token exchange and the provisioning calls.
    const fetch: OAuthFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) return jsonRes({ access_token: "ACCESS" });
        return g.fetch(url, init);
    };
    let saved: Record<string, unknown> | null = null;
    const emitted: string[] = [];
    const svc = new FirebaseSetupService({
        fetch,
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async acc => {
            saved = acc;
        },
        emit: s => emitted.push(s.status),
        projectName: "Gator"
    });

    const { url } = svc.begin({ clientId: "CID" });
    assert.ok(url.includes("client_id=CID"));
    assert.equal(svc.getState().status, "awaiting-consent");
    const state = new URL(url).searchParams.get("state")!;

    // A wrong state is rejected and does NOT consume the pending flow…
    assert.throws(() => svc.complete("authcode", "not-the-state"), /state mismatch/);
    // …so the real callback (correct state) still completes.
    await svc.complete("authcode", state);

    assert.deepEqual(saved, g.SA);
    const completedState = svc.getState();
    assert.ok(completedState.status === "completed");
    assert.ok(completedState.projectId.startsWith("gator-")); // real random suffix
    assert.ok(emitted.includes("provisioning"));
    assert.ok(emitted.includes("completed"));
});

test("Firebase callback rejects unverified admission but keeps accepted provisioning nonblocking", async () => {
    const codeCanary = "PRIVATE_AUTH_CODE_CANARY";
    const stateCanary = "PRIVATE_WRONG_STATE_CANARY";
    const providerCanary = "PRIVATE_PROVIDER_ERROR_CANARY";
    const tokenGate = deferred<OAuthFetchResponse>();
    const tokenStarted = deferred<void>();
    const completed = deferred<void>();
    const g = googleFake();
    let tokenFetches = 0;
    const svc = new FirebaseSetupService({
        fetch: async (url, init) => {
            if (url.includes("oauth2.googleapis.com/token")) {
                tokenFetches += 1;
                tokenStarted.resolve();
                return tokenGate.promise;
            }
            return g.fetch(url, init);
        },
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: state => {
            if (state.status === "completed") completed.resolve();
        }
    });
    const consent = svc.begin({ clientId: "CID" });
    const legitimateState = new URL(consent.url).searchParams.get("state")!;
    const app = Fastify();
    mountFirebaseSetupRoutes(app, svc);

    try {
        const denied = await app.inject({
            method: "GET",
            url: `/oauth/callback?${new URLSearchParams({ error: providerCanary, state: stateCanary })}`,
            remoteAddress: "127.0.0.1"
        });
        assert.equal(denied.statusCode, 400);
        assert.match(denied.body, /could not be verified/i);
        assert.equal(denied.body.includes(providerCanary), false);
        assert.equal(denied.body.includes(stateCanary), false);
        assert.equal(tokenFetches, 0);
        assert.equal(svc.getState().status, "awaiting-consent", "a forged provider response must not consume the real flow");

        const wrongState = await app.inject({
            method: "GET",
            url: `/oauth/callback?${new URLSearchParams({ code: codeCanary, state: stateCanary })}`,
            remoteAddress: "127.0.0.1"
        });
        assert.equal(wrongState.statusCode, 400);
        assert.match(wrongState.body, /could not be verified/i);
        assert.equal(wrongState.body.includes(codeCanary), false);
        assert.equal(wrongState.body.includes(stateCanary), false);
        assert.equal(tokenFetches, 0);
        assert.equal(svc.getState().status, "awaiting-consent", "a forged success response must not consume the real flow");

        const accepted = await app.inject({
            method: "GET",
            url: `/oauth/callback?${new URLSearchParams({ code: codeCanary, state: legitimateState })}`,
            remoteAddress: "127.0.0.1"
        });
        assert.equal(accepted.statusCode, 200);
        assert.match(accepted.body, /setting up Firebase/i);
        assert.equal(accepted.body.includes(codeCanary), false);
        await tokenStarted.promise;
        assert.equal(tokenFetches, 1, "the accepted callback starts exactly one background token exchange");

        const replay = await app.inject({
            method: "GET",
            url: `/oauth/callback?${new URLSearchParams({ code: codeCanary, state: legitimateState })}`,
            remoteAddress: "127.0.0.1"
        });
        assert.equal(replay.statusCode, 400);
        assert.match(replay.body, /could not be verified/i);
        assert.equal(replay.body.includes(codeCanary), false);
        assert.equal(replay.body.includes(legitimateState), false);
        assert.equal(tokenFetches, 1, "a replay must not start another provisioning task");

        tokenGate.resolve(jsonRes({ access_token: "ACCESS" }));
        await completed.promise;
        assert.equal(svc.getState().status, "completed");
    } finally {
        tokenGate.resolve(jsonRes({ access_token: "ACCESS" }));
        await app.close();
    }
});

test("FirebaseSetupService stop synchronously closes admission and aborts its exact active fetch", async () => {
    const privateCanary = "PRIVATE_FIREBASE_STOP_CANARY /Users/alice/oauth.json client_secret=secret";
    const tokenStarted = deferred<void>();
    let rejectToken!: (error: unknown) => void;
    let requestSignal: AbortSignal | undefined;
    const emitted: SetupState[] = [];
    const saved: Record<string, unknown>[] = [];
    const logs: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        logs.push(message);
    };
    logger = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child: () => logger };
    const svc = new FirebaseSetupService({
        fetch: async (_url, init) => {
            requestSignal = init.signal;
            tokenStarted.resolve();
            return new Promise<OAuthFetchResponse>((_resolve, reject) => {
                rejectToken = reject;
                init.signal.addEventListener(
                    "abort",
                    () => reject(Object.assign(new Error(privateCanary), { name: "AbortError" })),
                    { once: true }
                );
            });
        },
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async account => {
            saved.push(account);
        },
        emit: state => emitted.push(state),
        logger
    });
    const consent = svc.begin({ clientId: "CLIENT_ID_CANARY", clientSecret: "CLIENT_SECRET_CANARY" });
    const state = new URL(consent.url).searchParams.get("state")!;
    const completion = svc.complete("AUTH_CODE_CANARY", state);
    await tokenStarted.promise;
    assert.equal(requestSignal?.aborted, false);
    const emissionsAtStop = emitted.length;

    try {
        const stopping = svc.stop();
        assert.equal(svc.stop(), stopping, "concurrent stops share the exact drain promise");
        assert.equal(requestSignal?.aborted, true, "stop aborts the exact admitted request signal synchronously");
        assert.throws(
            () => svc.begin({ clientId: "LATE_CLIENT_CANARY", clientSecret: "LATE_SECRET_CANARY" }),
            { message: "Firebase setup is unavailable while the server is stopping." }
        );
        assert.throws(() => svc.complete("LATE_CODE_CANARY", state), {
            message: "Firebase setup is unavailable while the server is stopping."
        });
        const failure = await rejectedError(completion);
        assert.equal(failure.message, "Firebase setup stopped before completion.");
        await stopping;

        assert.deepEqual(saved, []);
        assert.equal(emitted.length, emissionsAtStop, "no error/completed/progress state is emitted after stop");
        assert.deepEqual(logs, [], "lifecycle cancellation does not log a provider failure");
        const retained = JSON.stringify({ emitted, saved, logs, failure: failure.message });
        for (const canary of [privateCanary, "CLIENT_SECRET_CANARY", "AUTH_CODE_CANARY", "LATE_SECRET_CANARY"]) {
            assert.equal(retained.includes(canary), false, `shutdown retained ${canary}`);
        }
    } finally {
        rejectToken?.(new Error(privateCanary));
        await completion.catch(() => undefined);
    }
});

test("FirebaseSetupService drains an entered save while fencing completion after stop", async () => {
    const g = googleFake();
    const saveStarted = deferred<void>();
    const saveGate = deferred<void>();
    const emitted: SetupState[] = [];
    const logs: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        logs.push(message);
    };
    logger = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child: () => logger };
    const svc = new FirebaseSetupService({
        fetch: async (url, init) => {
            if (url.includes("oauth2.googleapis.com/token")) return jsonRes({ access_token: "ACCESS" });
            return g.fetch(url, init);
        },
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => {
            saveStarted.resolve();
            await saveGate.promise;
        },
        emit: state => emitted.push(state),
        logger
    });
    const consent = svc.begin({ clientId: "CID" });
    const completion = svc.complete("code", new URL(consent.url).searchParams.get("state")!);
    await saveStarted.promise;
    const emissionsAtStop = emitted.length;

    let stopping: Promise<void> | undefined;
    try {
        stopping = svc.stop();
        let stopSettled = false;
        void stopping.then(() => {
            stopSettled = true;
        });
        await Promise.resolve();
        assert.equal(stopSettled, false, "stop drains persistence that was already admitted");
        assert.equal(emitted.length, emissionsAtStop);

        saveGate.resolve();
        const failure = await rejectedError(completion);
        assert.equal(failure.message, "Firebase setup stopped before completion.");
        await stopping;
        assert.equal(emitted.length, emissionsAtStop, "a completed save cannot emit completed after stop");
        assert.deepEqual(logs, []);
    } finally {
        saveGate.resolve();
        await completion.catch(() => undefined);
        await stopping?.catch(() => undefined);
    }
});

test("FirebaseSetupService owns an abort-aware provisioner sleep through shutdown", async () => {
    const sleepStarted = deferred<void>();
    const sleepAborted = deferred<void>();
    const releaseSleep = deferred<void>();
    const emitted: SetupState[] = [];
    const logs: string[] = [];
    const fetchCalls: string[] = [];
    let sleepSignal: AbortSignal | undefined;
    let saves = 0;
    let logger!: Logger;
    const record = (message: string): void => {
        logs.push(message);
    };
    logger = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child: () => logger };
    const svc = new FirebaseSetupService({
        fetch: async (url, init) => {
            fetchCalls.push(url);
            if (url.includes("oauth2.googleapis.com/token")) return jsonRes({ access_token: "ACCESS" });
            if (url.includes("cloudresourcemanager.googleapis.com/v1/projects?filter")) return jsonRes({ projects: [] });
            if (url.endsWith("/v1/projects") && init.method === "POST") return jsonRes({ name: "operations/held" });
            if (url.includes("cloudresourcemanager.googleapis.com/v1/operations/held")) return jsonRes({ done: false });
            throw new Error("PRIVATE_LATE_FIREBASE_POLL_CANARY");
        },
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => {
            saves += 1;
        },
        emit: state => emitted.push(state),
        logger,
        sleep: async (_ms, signal) => {
            sleepSignal = signal;
            signal.addEventListener("abort", () => sleepAborted.resolve(), { once: true });
            sleepStarted.resolve();
            await releaseSleep.promise;
        }
    });
    const consent = svc.begin({ clientId: "CID" });
    const completion = svc.complete("code", new URL(consent.url).searchParams.get("state")!);
    await sleepStarted.promise;
    assert.equal(sleepSignal?.aborted, false);

    const stopping = svc.stop();
    assert.equal(svc.stop(), stopping);
    await sleepAborted.promise;
    assert.equal(sleepSignal?.aborted, true, "the provisioner wait receives the exact lifecycle abort");
    let stopSettled = false;
    void stopping.then(() => {
        stopSettled = true;
    });
    await Promise.resolve();
    assert.equal(stopSettled, false, "stop retains ownership until the admitted wait physically settles");
    const callsAtStop = fetchCalls.length;
    const emissionsAtStop = emitted.length;

    releaseSleep.resolve();
    const failure = await rejectedError(completion);
    assert.equal(failure.message, "Firebase setup stopped before completion.");
    await stopping;
    assert.equal(fetchCalls.length, callsAtStop, "a late wait settlement cannot start another provider poll");
    assert.equal(emitted.length, emissionsAtStop, "a late wait settlement cannot emit more progress or completion");
    assert.equal(saves, 0);
    assert.deepEqual(logs, []);
});

test("FirebaseSetupService stop erases awaiting-consent ownership before a fresh lifecycle", async () => {
    let fetches = 0;
    const svc = new FirebaseSetupService({
        fetch: async () => {
            fetches += 1;
            return jsonRes({});
        },
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: () => undefined
    });
    const old = svc.begin({ clientId: "OLD_CLIENT_CANARY", clientSecret: "OLD_SECRET_CANARY" });
    const oldState = new URL(old.url).searchParams.get("state")!;

    const stopping = svc.stop();
    assert.throws(() => svc.complete("OLD_CODE_CANARY", oldState), {
        message: "Firebase setup is unavailable while the server is stopping."
    });
    await stopping;
    svc.start();
    assert.throws(() => svc.complete("OLD_CODE_CANARY", oldState), /No Firebase setup is in progress/);
    assert.equal(fetches, 0, "the erased verifier/state cannot reach token exchange after restart");
    const fresh = svc.begin({ clientId: "FRESH_CLIENT" });
    assert.equal(new URL(fresh.url).searchParams.get("client_id"), "FRESH_CLIENT");
});

test("backend supervises Firebase setup between config persistence and primary HTTP admission", () => {
    const source = fs.readFileSync(new URL("../src/backend.ts", import.meta.url), "utf8");
    const services = source.slice(source.indexOf("services: ["));
    const databaseIndex = services.indexOf("applicationConfig.databaseService,");
    const firebaseIndex = services.indexOf("notifications.firebaseSetup,");
    const httpIndex = services.indexOf("httpService,");

    assert.ok(databaseIndex >= 0 && firebaseIndex >= 0 && httpIndex >= 0, "all three lifecycle owners are supervised");
    assert.ok(
        databaseIndex < firebaseIndex && firebaseIndex < httpIndex,
        "reverse shutdown must close HTTP first, then Firebase provisioning, then config DB"
    );
});

test("FirebaseSetupService.begin requires a client ID", () => {
    const svc = new FirebaseSetupService({
        fetch: async () => jsonRes({}),
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: () => undefined
    });
    assert.throws(() => svc.begin({ clientId: "" }), /client ID is required/);
});

test("FirebaseSetupService.complete rejects when no flow is in progress", async () => {
    const svc = new FirebaseSetupService({
        fetch: async () => jsonRes({}),
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: () => undefined
    });
    assert.throws(() => svc.complete("authcode", "state"), /No Firebase setup is in progress/);
});

test("FirebaseSetupService.complete rejects an empty authorization code", async () => {
    const svc = new FirebaseSetupService({
        fetch: async () => jsonRes({}),
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: () => undefined
    });
    const { url } = svc.begin({ clientId: "CID" });
    const state = new URL(url).searchParams.get("state")!;
    await assert.rejects(() => svc.complete("", state), /returned no code/);
    assert.equal(svc.getState().status, "error");
    assert.throws(() => svc.complete("authcode", state), /No Firebase setup is in progress/);
});

test("FirebaseSetupService validates cancellation state and consumes an accepted callback once", async () => {
    const svc = new FirebaseSetupService({
        fetch: async () => jsonRes({}),
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: () => undefined
    });
    const { url } = svc.begin({ clientId: "CID" });
    const state = new URL(url).searchParams.get("state")!;

    assert.throws(() => svc.cancel("wrong-state"), /state mismatch/);
    assert.equal(svc.getState().status, "awaiting-consent", "a forged cancellation must not destroy the real flow");

    svc.cancel(state);
    assert.deepEqual(svc.getState(), { status: "error", error: "Google sign-in was cancelled or denied." });
    assert.throws(() => svc.cancel(state), /No Firebase setup is in progress/);
    assert.throws(() => svc.complete("authcode", state), /No Firebase setup is in progress/);
});

test("FirebaseSetupService expires pending state and verifier after the configured lifetime", async () => {
    let now = 1_000;
    const svc = new FirebaseSetupService({
        fetch: async () => jsonRes({}),
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: () => undefined,
        now: () => now,
        flowTtlMs: 60_000
    });
    const { url } = svc.begin({ clientId: "CID", clientSecret: "SECRET" });
    const state = new URL(url).searchParams.get("state")!;

    now += 60_000;
    assert.throws(() => svc.complete("authcode", state), /setup expired/i);
    assert.deepEqual(svc.getState(), { status: "error", error: "Firebase setup expired — restart setup" });
    assert.throws(() => svc.complete("authcode", state), /No Firebase setup is in progress/);
});

test("FirebaseSetupService.complete closes network failures before storing or rethrowing them", async () => {
    const privateCanary = "violet firebase password=private /Users/alice/service-account.json https://user:pass@example.test/?token=x";
    const failure = Object.assign(new Error(privateCanary), { code: "EIO", errno: -5 });
    // The token exchange fails with hostile prose so the outer logging boundary is exercised.
    const fetch: OAuthFetch = async url => {
        if (url.includes("oauth2.googleapis.com/token")) throw failure;
        return jsonRes({});
    };
    const emitted: string[] = [];
    const calls: Array<{ message: string; args: unknown[] }> = [];
    let logger!: Logger;
    const record = (message: string, ...args: unknown[]): void => {
        calls.push({ message, args });
    };
    logger = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child: () => logger };
    const svc = new FirebaseSetupService({
        fetch,
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: s => emitted.push(s.status),
        logger
    });
    const { url } = svc.begin({ clientId: "CID" });
    const state = new URL(url).searchParams.get("state")!;

    const surfaced = await rejectedError(svc.complete("authcode", state));
    assert.notEqual(surfaced, failure, "the raw transport exception must stop at the OAuth boundary");
    assert.equal(surfaced.message, "Firebase setup could not complete. Check the local logs and try again.");
    const errorState = svc.getState();
    assert.ok(errorState.status === "error");
    assert.equal(errorState.error, "Firebase setup could not complete. Check the local logs and try again.");
    assert.ok(emitted.includes("error"));
    assert.deepEqual(calls, [{ message: "Firebase auto-setup failed; details=omitted", args: [] }]);
    assert.ok(!JSON.stringify(calls).includes(privateCanary));
    assert.equal(surfaced.message.includes(privateCanary), false);
    assert.equal(errorState.error.includes(privateCanary), false);
});

test("FirebaseSetupService closes persistence failures before emitting them to clients", async () => {
    const g = googleFake();
    const privateCanary = "Keychain locked at /Users/alice/Library private_key=SECRET";
    const failure = new Error(privateCanary);
    const fetch: OAuthFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) return jsonRes({ access_token: "ACCESS" });
        return g.fetch(url, init);
    };
    const emitted: SetupState[] = [];
    const logMessages: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        logMessages.push(message);
    };
    logger = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child: () => logger };
    const svc = new FirebaseSetupService({
        fetch,
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => {
            throw failure;
        },
        emit: state => emitted.push(state),
        logger
    });
    const { url } = svc.begin({ clientId: "CID" });
    const state = new URL(url).searchParams.get("state")!;

    const surfaced = await rejectedError(svc.complete("authcode", state));
    assert.notEqual(surfaced, failure);
    assert.equal(surfaced.message, "Firebase setup could not complete. Check the local logs and try again.");
    assert.deepEqual(svc.getState(), {
        status: "error",
        error: "Firebase setup could not complete. Check the local logs and try again."
    });
    assert.equal(emitted.some(stateUpdate => stateUpdate.status === "completed"), false);
    assert.equal(
        g.calls.some(call => call.method === "DELETE" && call.url.includes("iam.googleapis.com")),
        false,
        "a persistence failure never deletes an IAM key"
    );
    assert.equal(JSON.stringify(emitted).includes(privateCanary), false);
    assert.equal(JSON.stringify(logMessages).includes(privateCanary), false);

    const retry = svc.begin({ clientId: "RETRY_AFTER_SAVE_FAILURE" });
    assert.equal(new URL(retry.url).searchParams.get("client_id"), "RETRY_AFTER_SAVE_FAILURE");
    assert.equal(svc.getState().status, "awaiting-consent", "a persistence failure releases provisioning admission");
});

test("FirebaseSetupService admits only one provisioning flow and recovers after it completes", async () => {
    const clientSecretCanary = "PRIVATE_CLIENT_SECRET_CANARY";
    const tokenGate = deferred<OAuthFetchResponse>();
    const tokenStarted = deferred<void>();
    const g = googleFake();
    let tokenFetches = 0;
    const fetch: OAuthFetch = async (url, init) => {
        if (url.includes("oauth2.googleapis.com/token")) {
            tokenFetches += 1;
            tokenStarted.resolve();
            return tokenGate.promise;
        }
        return g.fetch(url, init);
    };
    const saved: Record<string, unknown>[] = [];
    const emitted: SetupState[] = [];
    const svc = new FirebaseSetupService({
        fetch,
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async account => {
            saved.push(account);
        },
        emit: state => emitted.push(state)
    });

    const first = svc.begin({ clientId: "FIRST_CLIENT", clientSecret: clientSecretCanary });
    const firstState = new URL(first.url).searchParams.get("state")!;
    const completion = svc.complete("first-code", firstState);
    await tokenStarted.promise;
    assert.equal(tokenFetches, 1, "the first completion reaches its deferred token exchange");
    assert.deepEqual(svc.getState(), { status: "provisioning", step: "Exchanging authorization code…" });

    const stateBeforeRejectedBegin = svc.getState();
    const emissionsBeforeRejectedBegin = emitted.length;
    let overlappingError: Error | null = null;
    try {
        svc.begin({ clientId: "SECOND_CLIENT", clientSecret: "SECOND_SECRET_CANARY" });
    } catch (error) {
        assert.ok(error instanceof Error);
        overlappingError = error;
    }
    const emissionsAfterRejectedBegin = emitted.length;
    const stateAfterRejectedBegin = svc.getState();
    const savesAfterRejectedBegin = saved.length;

    tokenGate.resolve(jsonRes({ access_token: "ACCESS" }));
    await completion;
    assert.equal(overlappingError?.message, "Firebase setup is already in progress. Wait for it to finish.");
    assert.equal(tokenFetches, 1, "a rejected overlapping begin performs no fetch");
    assert.equal(savesAfterRejectedBegin, 0, "a rejected overlapping begin persists nothing");
    assert.equal(emissionsAfterRejectedBegin, emissionsBeforeRejectedBegin, "a rejected overlapping begin emits no status");
    assert.deepEqual(stateAfterRejectedBegin, stateBeforeRejectedBegin, "a rejected overlapping begin mutates no status");
    assert.deepEqual(saved, [g.SA], "the admitted flow saves exactly one service account");
    assert.equal(svc.getState().status, "completed");

    const second = svc.begin({ clientId: "SECOND_CLIENT" });
    assert.equal(new URL(second.url).searchParams.get("client_id"), "SECOND_CLIENT");
    assert.equal(svc.getState().status, "awaiting-consent", "completion releases provisioning admission");
    assert.equal(JSON.stringify(emitted).includes(clientSecretCanary), false);
    assert.equal(JSON.stringify(emitted).includes("SECOND_SECRET_CANARY"), false);
});

test("FirebaseSetupService releases provisioning admission after a closed failure", async () => {
    const privateCanary = "PRIVATE_TOKEN_FAILURE /Users/alice/oauth.json?secret=yes";
    const tokenGate = deferred<OAuthFetchResponse>();
    const tokenStarted = deferred<void>();
    const emitted: SetupState[] = [];
    const logs: string[] = [];
    let logger!: Logger;
    const record = (message: string): void => {
        logs.push(message);
    };
    logger = { trace: record, debug: record, info: record, warn: record, error: record, fatal: record, child: () => logger };
    const svc = new FirebaseSetupService({
        fetch: async () => {
            tokenStarted.resolve();
            return tokenGate.promise;
        },
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: state => emitted.push(state),
        logger
    });

    const first = svc.begin({ clientId: "FIRST_CLIENT" });
    const completion = svc.complete("first-code", new URL(first.url).searchParams.get("state")!);
    await tokenStarted.promise;
    let overlappingError: Error | null = null;
    try {
        svc.begin({ clientId: "BLOCKED_CLIENT" });
    } catch (error) {
        assert.ok(error instanceof Error);
        overlappingError = error;
    }

    tokenGate.reject(new Error(privateCanary));
    const failure = await rejectedError(completion);
    assert.equal(overlappingError?.message, "Firebase setup is already in progress. Wait for it to finish.");
    assert.equal(failure.message, "Firebase setup could not complete. Check the local logs and try again.");
    assert.equal(JSON.stringify(emitted).includes(privateCanary), false);
    assert.equal(JSON.stringify(logs).includes(privateCanary), false);

    const retry = svc.begin({ clientId: "RETRY_CLIENT" });
    assert.equal(new URL(retry.url).searchParams.get("client_id"), "RETRY_CLIENT");
    assert.equal(svc.getState().status, "awaiting-consent", "failure releases provisioning admission");
});

test("FirebaseSetupService acquires provisioning admission before a re-entrant status observer can begin", async () => {
    const g = googleFake();
    let reentrantErrorMessage: string | undefined;
    let svc!: FirebaseSetupService;
    svc = new FirebaseSetupService({
        fetch: async (url, init) => {
            if (url.includes("oauth2.googleapis.com/token")) return jsonRes({ access_token: "ACCESS" });
            return g.fetch(url, init);
        },
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: state => {
            if (state.status !== "provisioning" || reentrantErrorMessage) return;
            try {
                svc.begin({ clientId: "REENTRANT_CLIENT" });
            } catch (error) {
                assert.ok(error instanceof Error);
                reentrantErrorMessage = error.message;
            }
        }
    });

    const first = svc.begin({ clientId: "FIRST_CLIENT" });
    await svc.complete("first-code", new URL(first.url).searchParams.get("state")!);
    assert.equal(reentrantErrorMessage, "Firebase setup is already in progress. Wait for it to finish.");
    assert.equal(svc.getState().status, "completed");
});

test("FirebaseSetupService still lets a new consent request replace one that has not started provisioning", async () => {
    const svc = new FirebaseSetupService({
        fetch: async () => jsonRes({}),
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: () => undefined
    });

    const first = svc.begin({ clientId: "FIRST_CLIENT" });
    const second = svc.begin({ clientId: "SECOND_CLIENT" });
    const firstState = new URL(first.url).searchParams.get("state")!;
    const secondState = new URL(second.url).searchParams.get("state")!;
    assert.notEqual(firstState, secondState);
    assert.throws(() => svc.complete("first-code", firstState), /state mismatch/);
    assert.equal(svc.getState().status, "awaiting-consent", "the rejected old callback does not consume the replacement");
    svc.cancel(secondState);
    assert.equal(svc.getState().status, "error", "the replacement remains the active consent flow");
});

test("FirebaseSetupService does not let an awaiting-consent observer replace the URL being returned", () => {
    let reentrantErrorMessage: string | undefined;
    let reenter = true;
    let svc!: FirebaseSetupService;
    svc = new FirebaseSetupService({
        fetch: async () => jsonRes({}),
        redirectUri: "http://127.0.0.1:1234/oauth/callback",
        saveServiceAccount: async () => undefined,
        emit: state => {
            if (state.status !== "awaiting-consent" || !reenter) return;
            reenter = false;
            try {
                svc.begin({ clientId: "REENTRANT_CLIENT" });
            } catch (error) {
                assert.ok(error instanceof Error);
                reentrantErrorMessage = error.message;
            }
        }
    });

    const first = svc.begin({ clientId: "FIRST_CLIENT" });
    assert.equal(reentrantErrorMessage, "Firebase setup is already in progress. Wait for it to finish.");
    assert.equal(new URL(first.url).searchParams.get("client_id"), "FIRST_CLIENT");
    svc.cancel(new URL(first.url).searchParams.get("state")!);
    assert.equal(svc.getState().status, "error", "the returned URL remains the owned consent flow");
});
