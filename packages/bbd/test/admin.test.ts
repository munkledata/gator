import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {
    buildAdminOperations as buildAdminOperationsWithRequiredHealth,
    buildTlsIssuanceOperations,
    createNetworkTransitionCoordinator,
    createTlsIssuanceCoordinator,
    type AdminOperationDeps
} from "../src/api/operations/adminOperations";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import type { HealthStatus } from "../src/core/lifecycle";
import { createConsoleLogger } from "../src/core/logger";
import { ADMIN_PATH_PREFIX } from "../src/api/socketAdapter";
import { SecretStorageUnavailableError } from "../src/data/config-db/VaultedConfigStore";
import {
    ACCEPTED_CONFIG_PATCH_KEYS,
    AdminDashboardOperations,
    ConfigSnapshotResultSchema,
    ISSUE_LETSENCRYPT_SUCCESS_FIXTURE,
    TLS_RUNTIME_STATUS_FALLBACK_FIXTURE
} from "@bluebubbles/admin-contract";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };
const TEST_ISSUED_CERT_PEM = `-----BEGIN CERTIFICATE-----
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
-----END CERTIFICATE-----`;

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

type AdminOperationFixtureDeps = Omit<AdminOperationDeps, "health"> & Partial<Pick<AdminOperationDeps, "health">>;

/** Supply the production-required health reader for admin fixtures that do not exercise health. */
function buildAdminOperations(deps: AdminOperationFixtureDeps) {
    const { health = () => ({}), ...rest } = deps;
    return buildAdminOperationsWithRequiredHealth({ ...rest, health });
}

function setup(initial?: unknown, overrides: Partial<AdminOperationDeps> = {}) {
    const store = new InMemoryConfigStore(initial);
    const bus = new EventBus<ConfigEvents>();
    const svc = new ConfigService(store, bus, silent);
    const emitted: Array<{ event: string; data: unknown }> = [];
    const ops = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        now: () => 5000,
        emit: (event, data) => emitted.push({ event, data }),
        ...overrides
    });
    const byName = (n: string) => ops.find(o => o.name === n)!;
    return { svc, bus, emitted, ops, byName };
}

type CapturedAdminEvent = Readonly<{ event: string; data: unknown }>;

/** Each committed config change publishes exactly one valid config-snapshot event, in revision order. */
function assertConfigSnapshots(
    events: readonly CapturedAdminEvent[],
    expectedCommits: number,
    message?: string
): void {
    assert.equal(events.length, expectedCommits, message);
    let previousRevision = 0;
    let generation: string | undefined;
    for (let index = 0; index < expectedCommits; index += 1) {
        const snapshot = events[index];
        assert.equal(snapshot?.event, "config-snapshot", `commit ${index + 1} publishes the config snapshot`);
        const parsed = ConfigSnapshotResultSchema.safeParse(snapshot?.data);
        assert.equal(parsed.success, true, `commit ${index + 1} publishes a valid canonical snapshot`);
        if (parsed.success) {
            generation ??= parsed.data.authority.generation;
            assert.equal(parsed.data.authority.generation, generation);
            assert.ok(parsed.data.authority.revision > previousRevision);
            previousRevision = parsed.data.authority.revision;
        }
    }
}

function firebaseConsentUrl(clientId = "example.apps.googleusercontent.com"): string {
    const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:1234/oauth/callback",
        scope: "example-scope",
        state: "example-state",
        code_challenge: "example-challenge",
        code_challenge_method: "S256",
        access_type: "offline",
        prompt: "consent"
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${query}`;
}

test("admin-update-config keeps its canonical response and emits one validated config snapshot", async () => {
    const { svc, bus, emitted, byName } = setup();
    const reconciled: string[][] = [];
    bus.on("config-changed", changes => reconciled.push(changes.map(change => change.key)));
    const r = await executeOperation(
        byName("admin-update-config"),
        {
            input: {
                socketPort: 7777,
                password: "topsecret-value",
                cloudflareDdnsApiToken: "cf-token",
                messageBackupSmbPassword: "smb-pw",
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
    const fcm = (data["notifications"] as { fcm?: Record<string, unknown> })?.fcm ?? {};
    const webpush = (data["notifications"] as { webpush?: Record<string, unknown> })?.webpush ?? {};
    assert.equal(fcm["serviceAccount"], undefined);
    assert.equal(fcm["oauthClientSecret"], undefined);
    assert.equal(webpush["vapidPrivateKey"], undefined);
    // the patch itself still applied, and the persisted secret is really there (proving the
    // strip happens on the response, not by dropping the write).
    assert.equal(svc.get().socketPort, 7777);
    assert.equal((svc.get() as unknown as Record<string, unknown>)["cloudflareDdnsApiToken"], "cf-token");
    assert.equal(reconciled.length, 1, "the update still runs through ConfigService's reconcile event");
    assert.ok(reconciled[0]?.includes("socketPort"));
    assertConfigSnapshots(emitted, 1);
    const snapshot = emitted[0]?.data as { config: Record<string, unknown> };
    assert.deepEqual(snapshot.config, data, "the snapshot carries the same sanitized config as the response");
});

test("admin-update-config keeps saved push settings it does not name", async () => {
    // Fake values built at run time. No real credential is used.
    const notifications = {
        defaultProvider: "fcm",
        fcm: {
            enabled: true,
            serviceAccount: {
                project_id: `fake-project-${randomUUID()}`,
                client_email: `fake-${randomUUID()}@example.test`,
                private_key: `fake-private-key-${randomUUID()}`
            },
            oauthClientId: `fake-client-${randomUUID()}`,
            oauthClientSecret: `fake-oauth-secret-${randomUUID()}`
        },
        webpush: {
            enabled: true,
            vapidPublicKey: `fake-vapid-public-${randomUUID()}`,
            vapidPrivateKey: `fake-vapid-${randomUUID()}`,
            vapidSubject: "mailto:owner@example.test"
        }
    };
    // The exact public block that GET /api/v1/config returns for these settings.
    const publicNotifications = {
        defaultProvider: notifications.defaultProvider,
        fcm: { enabled: notifications.fcm.enabled, oauthClientId: notifications.fcm.oauthClientId },
        webpush: {
            enabled: notifications.webpush.enabled,
            vapidPublicKey: notifications.webpush.vapidPublicKey,
            vapidSubject: notifications.webpush.vapidSubject
        }
    };

    for (const patch of [{ webpush: { enabled: false } }, publicNotifications]) {
        const { svc, byName } = setup({ notifications });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: { notifications: patch }, trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200);
        const saved = svc.get().notifications;
        assert.equal(saved.webpush.enabled, patch.webpush.enabled, "the field the patch names still applies");
        assert.deepEqual(saved.fcm.serviceAccount, notifications.fcm.serviceAccount);
        assert.equal(saved.fcm.oauthClientSecret, notifications.fcm.oauthClientSecret);
        assert.equal(saved.webpush.vapidPrivateKey, notifications.webpush.vapidPrivateKey);
        assert.equal(saved.webpush.vapidPublicKey, notifications.webpush.vapidPublicKey);
    }
});

test("admin-update-config offers each durable server-address save to paired devices", async () => {
    const rotations: string[] = [];
    const { svc, byName } = setup(
        { serverAddress: "https://before.example.test" },
        { publishServerAddressRotation: url => rotations.push(url) }
    );
    const operation = byName("admin-update-config");

    const rejected = await executeOperation(
        operation,
        { input: { serverAddress: "http://public.example.test" }, trusted: true },
        ctx,
        auth
    );
    assert.equal(rejected.status, 400);
    assert.deepEqual(rotations, [], "a rejected address never reaches devices");

    const saved = await executeOperation(
        operation,
        { input: { serverAddress: "https://next.example.test" }, trusted: true },
        ctx,
        auth
    );
    assert.equal(saved.status, 200);
    assert.equal(svc.get().serverAddress, "https://next.example.test");
    assert.deepEqual(rotations, ["https://next.example.test"]);

    const retried = await executeOperation(
        operation,
        { input: { serverAddress: "https://next.example.test" }, trusted: true },
        ctx,
        auth
    );
    assert.equal(retried.status, 200);
    assert.deepEqual(rotations, ["https://next.example.test", "https://next.example.test"]);
});

test("admin operations expose the five first-class FCM and Firebase setup operations", () => {
    const { byName } = setup();
    for (const name of [
        "admin-set-fcm-service-account",
        "admin-clear-fcm-service-account",
        "admin-set-fcm-oauth-client",
        "admin-start-firebase-setup",
        "admin-get-firebase-setup-status"
    ]) {
        assert.ok(byName(name), `${name} must be registered`);
    }
});

test("the admin builder registers exactly the reviewed first-class operations", () => {
    const { byName, ops } = setup();
    assert.equal(ops.length, 15, "the admin builder has every reviewed first-class operation");
    assert.equal(byName("admin-reinject-helper"), undefined, "the retired reinject control is gone");
});

test("typed Let's Encrypt issuance is one strict local-admin-only operation outside the broad builder", async () => {
    const observed: unknown[] = [];
    const operations = buildTlsIssuanceOperations({
        tlsIssuance: {
            issue: async input => {
                observed.push(input);
                return ISSUE_LETSENCRYPT_SUCCESS_FIXTURE;
            }
        }
    });
    assert.equal(operations.length, 1);
    const operation = operations[0]!;
    assert.equal(operation.name, "admin-issue-letsencrypt");
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/admin/tls/letsencrypt/issue");
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.deepEqual(
        operation.errors?.map(error => ({
            status: error.status,
            type: error.type,
            retryable: error.retryable
        })),
        [
            { status: 409, type: "tls_issuance_conflict", retryable: true },
            { status: 503, type: "tls_issuance_unconfirmed", retryable: false }
        ]
    );
    assert.equal(setup().ops.length, 15, "the existing broad admin builder count stays unchanged");

    assert.equal(
        (
            await executeOperation(
                operation,
                {
                    input: { email: "owner@example.test", domain: "bb.example.test", staging: false }
                },
                ctx,
                auth
            )
        ).status,
        401
    );
    assert.equal(
        (
            await executeOperation(
                operation,
                {
                    input: { email: "owner@example.test", domain: "bb.example.test", staging: false },
                    credential: "pw"
                },
                ctx,
                auth
            )
        ).status,
        403
    );
    assert.equal(
        (
            await executeOperation(
                operation,
                {
                    input: {
                        email: "owner@example.test",
                        domain: "bb.example.test",
                        staging: false,
                        privateToken: "PRIVATE_TLS_ROUTE_INPUT_CANARY"
                    },
                    trusted: true
                },
                ctx,
                auth
            )
        ).status,
        400
    );
    assert.deepEqual(observed, [], "authentication and strict validation run before issuance");

    assert.deepEqual(
        await executeOperation(
            operation,
            {
                input: {
                    email: "  owner@example.test  ",
                    domain: "  bb.example.test  ",
                    staging: true
                },
                trusted: true
            },
            ctx,
            auth
        ),
        {
            status: 200,
            message: "Success",
            data: ISSUE_LETSENCRYPT_SUCCESS_FIXTURE
        }
    );
    assert.deepEqual(observed, [
        {
            email: "owner@example.test",
            domain: "bb.example.test",
            staging: true
        }
    ]);

    const privateCanary = "PRIVATE_TLS_ROUTE_OUTPUT_CANARY /Users/private/le-key.pem";
    const malformed = buildTlsIssuanceOperations({
        tlsIssuance: {
            issue: async () =>
                ({
                    ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE,
                    status: { ...ISSUE_LETSENCRYPT_SUCCESS_FIXTURE.status, privateCanary }
                }) as never
        }
    })[0]!;
    const contained = await executeOperation(
        malformed,
        {
            input: { email: "owner@example.test", domain: "bb.example.test", staging: false },
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(contained.status, 503);
    assert.deepEqual(contained.error, {
        message: "Let's Encrypt issuance could not be confirmed. Review HTTPS status before trying again.",
        type: "tls_issuance_unconfirmed",
        retryable: false
    });
    assert.doesNotMatch(JSON.stringify(contained), /PRIVATE_TLS_ROUTE_OUTPUT_CANARY|le-key\.pem/);

    for (const hostileCoordinator of [
        {
            issue: async () =>
                new Proxy(ISSUE_LETSENCRYPT_SUCCESS_FIXTURE, {
                    ownKeys() {
                        throw new Error("PRIVATE_TLS_OUTPUT_PROXY_CANARY");
                    }
                }) as never
        },
        {
            issue: () =>
                Promise.reject(
                    new Proxy(new Error("PRIVATE_TLS_REJECTION_PROXY_CANARY"), {
                        getPrototypeOf() {
                            throw new Error("PRIVATE_TLS_REJECTION_TRAP_CANARY");
                        }
                    })
                )
        }
    ]) {
        const hostileOperation = buildTlsIssuanceOperations({
            tlsIssuance: hostileCoordinator
        })[0]!;
        const hostileResult = await executeOperation(
            hostileOperation,
            {
                input: { email: "owner@example.test", domain: "bb.example.test", staging: false },
                trusted: true
            },
            ctx,
            auth
        );
        assert.equal(hostileResult.status, 503);
        assert.equal(hostileResult.error?.type, "tls_issuance_unconfirmed");
        assert.equal(hostileResult.error?.retryable, false);
        assert.doesNotMatch(JSON.stringify(hostileResult), /PRIVATE_TLS_(?:OUTPUT|REJECTION)(?:_PROXY|_TRAP)?_CANARY/);
    }
});

test("final REST-only admin operations traverse real Fastify without live host work", async () => {
    const localToken = "local-admin-token";
    let healthCalls = 0;
    let tlsIssueCalls = 0;
    const observedTlsInputs: unknown[] = [];
    const { byName } = setup(undefined, {
        health: () => {
            healthCalls += 1;
            return {
                tls: {
                    ok: true,
                    detail: "PRIVATE_ADMIN_HEALTH_DETAIL_CANARY",
                    classification: { state: "healthy", requirement: "required" }
                }
            };
        }
    });
    const serverStatus = byName("admin-server-status");
    const adminHealth = byName(AdminDashboardOperations.getAdminHealth.name);
    const tlsIssuance = buildTlsIssuanceOperations({
        tlsIssuance: {
            issue: async input => {
                tlsIssueCalls += 1;
                observedTlsInputs.push(input);
                return ISSUE_LETSENCRYPT_SUCCESS_FIXTURE;
            }
        }
    })[0]!;
    const operations = [serverStatus, adminHealth, tlsIssuance];

    assert.deepEqual(
        operations.map(operation => ({
            name: operation.name,
            method: operation.method,
            path: operation.path,
            auth: operation.auth,
            adminOnly: operation.adminOnly,
            deviceScopes: operation.deviceScopes
        })),
        [
            {
                name: "admin-server-status",
                method: "GET",
                path: "/api/v1/admin/status",
                auth: true,
                adminOnly: undefined,
                deviceScopes: ["server:read"]
            },
            {
                name: "admin-health",
                method: "GET",
                path: "/api/v1/admin/health",
                auth: true,
                adminOnly: true,
                deviceScopes: undefined
            },
            {
                name: "admin-issue-letsencrypt",
                method: "POST",
                path: "/api/v1/admin/tls/letsencrypt/issue",
                auth: true,
                adminOnly: true,
                deviceScopes: undefined
            }
        ]
    );
    assert.equal(
        operations.every(operation => operation.path.startsWith(ADMIN_PATH_PREFIX)),
        true,
        "all three routes remain under the prefix intentionally excluded from Socket.IO"
    );

    const app = Fastify();
    mountFastify(app, new OperationRegistry().registerAll(operations), {
        logger: silent,
        auth: { password: auth.password, localToken },
        allowLocalAdmin: true
    });
    const adminOnlyDenied = {
        status: 403,
        message: "Forbidden",
        error: {
            type: "admin_only",
            message: "admin operation requires local access"
        }
    };

    try {
        const statusResponse = await app.inject({
            method: "GET",
            url: serverStatus.path,
            headers: { authorization: `Bearer ${auth.password}` }
        });
        assert.equal(statusResponse.statusCode, 200);
        assert.deepEqual(statusResponse.json(), {
            status: 200,
            message: "Success",
            data: { version: "2.0.0", uptimeMs: 5000, sendLedger: null }
        });

        const passwordHealth = await app.inject({
            method: "GET",
            url: adminHealth.path,
            headers: { authorization: `Bearer ${auth.password}` }
        });
        assert.equal(passwordHealth.statusCode, 403);
        assert.deepEqual(passwordHealth.json(), adminOnlyDenied);
        assert.equal(healthCalls, 0, "shared-password auth cannot read local daemon health");

        const localHealth = await app.inject({
            method: "GET",
            url: adminHealth.path,
            headers: { "x-bbd-local-auth": localToken }
        });
        assert.equal(localHealth.statusCode, 200);
        assert.deepEqual(localHealth.json(), {
            status: 200,
            message: "Success",
            data: {
                ready: true,
                state: "healthy",
                services: {
                    tls: {
                        ok: true,
                        classification: { state: "healthy", requirement: "required" }
                    }
                }
            }
        });
        assert.equal(healthCalls, 1);
        assert.doesNotMatch(localHealth.body, /PRIVATE_ADMIN_HEALTH_DETAIL_CANARY/);

        const tlsInput = {
            email: "  owner@example.test  ",
            domain: "  bb.example.test  ",
            staging: true
        };
        const passwordIssuance = await app.inject({
            method: "POST",
            url: tlsIssuance.path,
            headers: { authorization: `Bearer ${auth.password}` },
            payload: tlsInput
        });
        assert.equal(passwordIssuance.statusCode, 403);
        assert.deepEqual(passwordIssuance.json(), adminOnlyDenied);
        assert.equal(tlsIssueCalls, 0, "shared-password auth cannot reach the TLS coordinator");

        const localIssuance = await app.inject({
            method: "POST",
            url: tlsIssuance.path,
            headers: { "x-bbd-local-auth": localToken },
            payload: tlsInput
        });
        assert.equal(localIssuance.statusCode, 200);
        assert.deepEqual(localIssuance.json(), {
            status: 200,
            message: "Success",
            data: ISSUE_LETSENCRYPT_SUCCESS_FIXTURE
        });
        assert.equal(tlsIssueCalls, 1);
        assert.deepEqual(observedTlsInputs, [
            {
                email: "owner@example.test",
                domain: "bb.example.test",
                staging: true
            }
        ]);
    } finally {
        await app.close();
    }
});

test("admin health summarizes required, optional, empty, and unclassified reporters", async () => {
    const cases: Array<{
        name: string;
        services: Record<string, HealthStatus>;
        expected: { ready: boolean; state: "healthy" | "degraded" | "unhealthy" };
    }> = [
        {
            name: "empty",
            services: {},
            expected: { ready: false, state: "unhealthy" }
        },
        {
            name: "required healthy",
            services: {
                tls: {
                    ok: true,
                    classification: { state: "healthy", requirement: "required" }
                }
            },
            expected: { ready: true, state: "healthy" }
        },
        {
            name: "required degraded",
            services: {
                tls: {
                    ok: false,
                    classification: { state: "degraded", requirement: "required" }
                }
            },
            expected: { ready: false, state: "degraded" }
        },
        {
            name: "required unhealthy",
            services: {
                tls: {
                    ok: false,
                    classification: { state: "unhealthy", requirement: "required" }
                }
            },
            expected: { ready: false, state: "unhealthy" }
        },
        {
            name: "optional unhealthy beside required healthy",
            services: {
                tls: {
                    ok: true,
                    classification: { state: "healthy", requirement: "required" }
                },
                findMy: {
                    ok: false,
                    classification: { state: "unhealthy", requirement: "optional" }
                }
            },
            expected: { ready: true, state: "degraded" }
        },
        {
            name: "unclassified healthy",
            services: { legacy: { ok: true } },
            expected: { ready: false, state: "degraded" }
        },
        {
            name: "unclassified unhealthy",
            services: { legacy: { ok: false } },
            expected: { ready: false, state: "unhealthy" }
        }
    ];

    for (const scenario of cases) {
        const { byName } = setup(undefined, { health: () => scenario.services });
        const response = await executeOperation(
            byName(AdminDashboardOperations.getAdminHealth.name),
            { input: {}, trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, scenario.name);
        const data = response.data as { ready: boolean; state: "healthy" | "degraded" | "unhealthy" };
        assert.deepEqual({ ready: data.ready, state: data.state }, scenario.expected, scenario.name);
    }
});

test("Let's Encrypt coordinator canonicalizes, coalesces identical work, and conflicts before effects", async () => {
    const store = new InMemoryConfigStore({
        tlsEnabled: false,
        tlsMode: "self-signed",
        tlsCertPath: "/kept/custom-cert.pem",
        tlsKeyPath: "/kept/custom-key.pem",
        acmeEmail: "stale@example.test",
        tlsDomain: "stale.example.test",
        acmeStaging: false
    });
    const configService = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
    const issueEntered = deferred<void>();
    const issueGate = deferred<{ cert: string; key: string }>();
    const order: string[] = [];
    const emitted: unknown[] = [];
    let issueCalls = 0;
    let statusReads = 0;
    const coordinator = createTlsIssuanceCoordinator({
        configService,
        emit: (event, data) => {
            order.push(event);
            emitted.push(data);
        },
        logger: silent,
        issueCertificate: async () => {
            issueCalls += 1;
            order.push("issue");
            issueEntered.resolve();
            return issueGate.promise;
        },
        status: () => {
            statusReads += 1;
            order.push("status");
            return TLS_RUNTIME_STATUS_FALLBACK_FIXTURE;
        }
    });
    const first = coordinator.issue({
        email: "  owner@example.test  ",
        domain: "  bb.example.test  ",
        staging: true
    });
    await issueEntered.promise;
    const second = coordinator.issue({
        email: "owner@example.test",
        domain: "bb.example.test",
        staging: true
    });
    assert.equal(second, first, "canonical-equivalent callers share the exact Promise");
    assert.equal(issueCalls, 1);
    assert.equal(statusReads, 0);
    assert.deepEqual(order, ["config-snapshot", "issue"]);

    await assert.rejects(
        coordinator.issue({
            email: "other@example.test",
            domain: "other.example.test",
            staging: false
        }),
        error => {
            assert.equal((error as { status?: unknown }).status, 409);
            assert.equal((error as { type?: unknown }).type, "tls_issuance_conflict");
            assert.equal((error as { retryable?: unknown }).retryable, true);
            assert.equal((error as Error).message, "A different Let's Encrypt issuance is already in progress.");
            return true;
        }
    );
    assert.equal(issueCalls, 1, "a conflicting request performs no config or certificate work");

    issueGate.resolve({ cert: TEST_ISSUED_CERT_PEM, key: "PRIVATE_KEY_BYTES_NEVER_RETURNED" });
    assert.deepEqual(await first, ISSUE_LETSENCRYPT_SUCCESS_FIXTURE);
    assert.deepEqual(await second, ISSUE_LETSENCRYPT_SUCCESS_FIXTURE);
    assert.equal(statusReads, 1);
    assert.deepEqual(order, ["config-snapshot", "issue", "status"]);
    assert.equal(store.getConfig().tlsEnabled, true);
    assert.equal(store.getConfig().tlsMode, "letsencrypt");
    assert.equal(store.getConfig().acmeEmail, "owner@example.test");
    assert.equal(store.getConfig().tlsDomain, "bb.example.test");
    assert.equal(store.getConfig().acmeStaging, true);
    assert.equal(store.getConfig().tlsCertPath, "/kept/custom-cert.pem");
    assert.equal(store.getConfig().tlsKeyPath, "/kept/custom-key.pem");
    assert.equal(emitted.length, 1);
    const snapshot = ConfigSnapshotResultSchema.safeParse(emitted[0]);
    assert.equal(snapshot.success, true);
    assert.deepEqual(
        snapshot.success
            ? {
                  tlsEnabled: snapshot.data.config.tlsEnabled,
                  tlsMode: snapshot.data.config.tlsMode,
                  acmeEmail: snapshot.data.config.acmeEmail,
                  tlsDomain: snapshot.data.config.tlsDomain,
                  acmeStaging: snapshot.data.config.acmeStaging
              }
            : null,
        {
            tlsEnabled: true,
            tlsMode: "letsencrypt",
            acmeEmail: "owner@example.test",
            tlsDomain: "bb.example.test",
            acmeStaging: true
        },
        "the snapshot carries the committed issuance settings"
    );
    assert.doesNotMatch(JSON.stringify(emitted), /PRIVATE_KEY_BYTES_NEVER_RETURNED|cloudflare.*token/i);
});

test("Let's Encrypt coordinator contains uncertain boundaries, recovers, and ignores publication failures", async () => {
    const privateCanary = "PRIVATE_TLS_ISSUANCE_FAILURE /Users/private/certs/le-key.pem";
    const store = new InMemoryConfigStore();
    const originalSetConfig = store.setConfig.bind(store);
    let failConfig = true;
    store.setConfig = async patch => {
        if (failConfig) throw new Error(privateCanary);
        return originalSetConfig(patch);
    };
    let issueCalls = 0;
    let failIssue = false;
    let loggerCalls = 0;
    const logger = {
        ...silent,
        warn: () => {
            loggerCalls += 1;
            throw new Error("PRIVATE_TLS_LOGGER_CANARY");
        },
        child: () => logger
    };
    const coordinator = createTlsIssuanceCoordinator({
        configService: new ConfigService(store, new EventBus<ConfigEvents>(), silent),
        emit: () => {
            throw new Error("PRIVATE_TLS_EVENT_CANARY");
        },
        logger,
        issueCertificate: async () => {
            issueCalls += 1;
            if (failIssue) throw new Error(privateCanary);
            return { cert: TEST_ISSUED_CERT_PEM, key: "PRIVATE_KEY_BYTES_NEVER_RETURNED" };
        },
        status: () => TLS_RUNTIME_STATUS_FALLBACK_FIXTURE
    });
    const input = { email: "owner@example.test", domain: "bb.example.test", staging: false };

    await assert.rejects(coordinator.issue(input), error => {
        assert.equal((error as { status?: unknown }).status, 503);
        assert.equal((error as { type?: unknown }).type, "tls_issuance_unconfirmed");
        assert.equal((error as { retryable?: unknown }).retryable, false);
        assert.doesNotMatch((error as Error).message, /PRIVATE_TLS_ISSUANCE_FAILURE|le-key\.pem/);
        return true;
    });
    assert.equal(issueCalls, 0, "an unconfirmed config write starts no certificate request");
    assert.equal(loggerCalls, 1, "a throwing diagnostic sink cannot replace the fixed config failure");

    failConfig = false;
    failIssue = true;
    await assert.rejects(coordinator.issue(input), error => {
        assert.equal((error as { type?: unknown }).type, "tls_issuance_unconfirmed");
        assert.doesNotMatch((error as Error).message, /PRIVATE_TLS_ISSUANCE_FAILURE|le-key\.pem/);
        return true;
    });
    assert.equal(issueCalls, 1);
    assert.equal(loggerCalls, 3, "publication and certificate diagnostics are both attempted and contained");

    failIssue = false;
    assert.deepEqual(await coordinator.issue(input), ISSUE_LETSENCRYPT_SUCCESS_FIXTURE);
    assert.equal(issueCalls, 2, "a rejected attempt releases the single-flight owner");
    assert.equal(loggerCalls, 4, "a later successful attempt survives the throwing publication logger");

    const invalidCertificate = createTlsIssuanceCoordinator({
        configService: new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent),
        emit: () => undefined,
        logger: silent,
        issueCertificate: async () => ({ cert: privateCanary, key: privateCanary }),
        status: () => TLS_RUNTIME_STATUS_FALLBACK_FIXTURE
    });
    await assert.rejects(invalidCertificate.issue(input), error => {
        assert.equal((error as { type?: unknown }).type, "tls_issuance_unconfirmed");
        assert.doesNotMatch((error as Error).message, /PRIVATE_TLS_ISSUANCE_FAILURE|le-key\.pem/);
        return true;
    });
});

test("Let's Encrypt uncertainty logs only a closed stage and safe error metadata", async () => {
    const privateCanary = "PRIVATE_TLS_STAGE_FAILURE /Users/private/certs/le-key.pem";
    const input = { email: "owner@example.test", domain: "bb.example.test", staging: false };

    for (const stage of ["config", "certificate", "result"] as const) {
        const store = new InMemoryConfigStore();
        if (stage === "config") {
            store.setConfig = async () => {
                throw Object.assign(new Error(privateCanary), {
                    code: "EIO",
                    path: "/Users/private/certs/le-key.pem"
                });
            };
        }
        const logs: string[] = [];
        let logger = {
            ...silent,
            warn: (message: string) => logs.push(message),
            child: () => logger
        };
        const failure = Object.assign(new Error(privateCanary), {
            code: "EIO",
            path: "/Users/private/certs/le-key.pem"
        });
        const coordinator = createTlsIssuanceCoordinator({
            configService: new ConfigService(store, new EventBus<ConfigEvents>(), silent),
            emit: () => undefined,
            logger,
            issueCertificate: async () => {
                if (stage === "certificate") throw failure;
                return { cert: TEST_ISSUED_CERT_PEM, key: "PRIVATE_KEY_BYTES_NEVER_RETURNED" };
            },
            status: () => {
                if (stage === "result") throw failure;
                return TLS_RUNTIME_STATUS_FALLBACK_FIXTURE;
            }
        });

        await assert.rejects(coordinator.issue(input), error => {
            assert.equal((error as { status?: unknown }).status, 503);
            assert.equal((error as { type?: unknown }).type, "tls_issuance_unconfirmed");
            return true;
        });
        assert.deepEqual(logs, [`TLS issuance failed; stage=${stage}; code=EIO`]);
        assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_TLS_STAGE_FAILURE|Users\/private|le-key\.pem/);
    }
});

test("first-class Cloudflare routes preserve auth, strict input, and every service outcome", async () => {
    const syncResults = [
        { ok: false, changed: true, message: "previous settings updated" },
        { ok: true, changed: false, ip: "8.8.8.8", record: "bb.example.com", message: "already current" }
    ];
    let publicIpCalls = 0;
    let syncCalls = 0;
    const { byName } = setup(undefined, {
        cloudflareDdns: {
            getPublicIp: async () => {
                publicIpCalls += 1;
                return "8.8.4.4";
            },
            syncOnce: async () => {
                syncCalls += 1;
                return syncResults.shift()!;
            }
        }
    });
    const getPublicIp = byName("admin-get-public-ip");
    const syncCloudflare = byName("admin-sync-cloudflare-ddns");

    assert.ok(getPublicIp);
    assert.equal(getPublicIp.auth, true);
    assert.equal(getPublicIp.adminOnly, undefined);
    assert.deepEqual(getPublicIp.deviceScopes, ["server:read"]);
    assert.ok(getPublicIp.path.startsWith(ADMIN_PATH_PREFIX));
    assert.ok(syncCloudflare);
    assert.equal(syncCloudflare.auth, true);
    assert.equal(syncCloudflare.adminOnly, true);
    assert.ok(syncCloudflare.path.startsWith(ADMIN_PATH_PREFIX));

    assert.deepEqual(await executeOperation(getPublicIp, { input: {}, credential: "pw" }, ctx, auth), {
        status: 200,
        message: "Success",
        data: { ip: "8.8.4.4" }
    });
    assert.equal(
        (await executeOperation(syncCloudflare, { input: {}, credential: "pw" }, ctx, auth)).status,
        403,
        "password auth cannot perform the manual mutation"
    );
    assert.deepEqual(
        await executeOperation(syncCloudflare, { input: {}, credential: "pw", trusted: true }, ctx, auth),
        { status: 200, message: "Success", data: { ok: false, changed: true, message: "previous settings updated" } }
    );
    assert.deepEqual(
        await executeOperation(syncCloudflare, { input: {}, credential: "pw", trusted: true }, ctx, auth),
        {
            status: 200,
            message: "Success",
            data: { ok: true, changed: false, ip: "8.8.8.8", record: "bb.example.com", message: "already current" }
        }
    );
    const extra = await executeOperation(
        syncCloudflare,
        { input: { privateToken: "PRIVATE_INPUT_CANARY" }, credential: "pw", trusted: true },
        ctx,
        auth
    );
    assert.equal(extra.status, 400);
    assert.equal(syncCalls, 2, "strict validation runs before service work");
    assert.equal(publicIpCalls, 1);
    assert.doesNotMatch(JSON.stringify(extra), /PRIVATE_INPUT_CANARY/);
});

test("public-IP lookup degrades failures and non-public values to a stable null", async () => {
    const values: Array<string | Error> = [
        Object.assign(new Error("PRIVATE_LOOKUP_CANARY"), { code: "ECONNREFUSED" }),
        "192.168.1.2",
        "008.008.008.008"
    ];
    const logs: string[] = [];
    const logger = createConsoleLogger("cloudflare-admin", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });
    const { byName } = setup(undefined, {
        cloudflareDdns: {
            getPublicIp: async () => {
                const value = values.shift()!;
                if (value instanceof Error) throw value;
                return value;
            },
            syncOnce: async () => ({ ok: true, changed: false, message: "disabled" })
        },
        logger
    });
    const operation = byName("admin-get-public-ip");
    for (let index = 0; index < 3; index += 1) {
        const response = await executeOperation(operation, { input: {}, credential: "pw" }, { logger }, auth);
        assert.deepEqual(response.data, { ip: null });
    }
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_LOOKUP_CANARY/);
});

test("first-class FCM mutations persist only canonical credentials and publish secret-free snapshots", async () => {
    const starts: Array<{ clientId: string; clientSecret?: string }> = [];
    const { svc, emitted, byName } = setup(undefined, {
        firebaseSetup: {
            begin: options => {
                starts.push(options);
                return { url: firebaseConsentUrl(options.clientId) };
            },
            getState: () => ({ status: "awaiting-consent" })
        }
    });
    const call = (name: string, input: unknown, trusted = true) =>
        executeOperation(byName(name), { input, credential: "pw", trusted }, ctx, auth);
    const privateKey = "FCM_PRIVATE_ROUTE_CANARY";
    const oauthSecret = "FCM_OAUTH_ROUTE_CANARY";

    const saved = await call("admin-set-fcm-service-account", {
        projectId: "route-project",
        clientEmail: "firebase@example.test",
        privateKey
    });
    assert.deepEqual(saved.data, {
        success: true,
        projectId: "route-project",
        clientEmail: "firebase@example.test"
    });
    assert.deepEqual(svc.get().notifications.fcm.serviceAccount, {
        project_id: "route-project",
        client_email: "firebase@example.test",
        private_key: privateKey
    });

    const oauth = await call("admin-set-fcm-oauth-client", {
        clientId: "  route-client.apps.googleusercontent.com  ",
        clientSecret: `  ${oauthSecret}  `
    });
    assert.deepEqual(oauth.data, { success: true, configured: true });
    assert.equal(svc.get().notifications.fcm.oauthClientId, "route-client.apps.googleusercontent.com");
    assert.equal(svc.get().notifications.fcm.oauthClientSecret, oauthSecret);

    const started = await call("admin-start-firebase-setup", {});
    assert.equal(started.status, 200);
    assert.deepEqual(starts, [
        {
            clientId: "route-client.apps.googleusercontent.com",
            clientSecret: oauthSecret
        }
    ]);
    assert.deepEqual(await call("admin-get-firebase-setup-status", {}, false), {
        status: 200,
        message: "Success",
        data: { status: "awaiting-consent" }
    });

    const cleared = await call("admin-clear-fcm-service-account", {});
    assert.deepEqual(cleared.data, { success: true });
    assert.equal(svc.get().notifications.fcm.enabled, false);
    assert.equal(svc.get().notifications.fcm.serviceAccount, undefined);
    assertConfigSnapshots(emitted, 3, "save, OAuth, and clear each publish one config snapshot");
    assert.doesNotMatch(
        JSON.stringify({ saved, oauth, started, cleared, emitted }),
        new RegExp(`${privateKey}|${oauthSecret}`)
    );
});

test("first-class FCM validation and coordinator ordering run before persistence or setup side effects", async () => {
    let begins = 0;
    const capturedClients: string[] = [];
    const { svc, emitted, byName } = setup(undefined, {
        firebaseSetup: {
            begin: options => {
                begins += 1;
                capturedClients.push(options.clientId);
                return { url: firebaseConsentUrl(options.clientId) };
            },
            getState: () => ({ status: "idle" })
        }
    });
    const invalid = await executeOperation(
        byName("admin-set-fcm-service-account"),
        {
            input: {
                projectId: "project",
                clientEmail: "firebase@example.test",
                privateKey: "",
                extra: "PRIVATE_REJECTED_FIELD"
            },
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(invalid.status, 400);
    assert.equal(svc.get().notifications.fcm.serviceAccount, undefined);
    assert.deepEqual(emitted, []);

    for (const clientId of ["A".repeat(1_025), "client!punctuation", "client\ncontrol", "client-é"]) {
        const response = await executeOperation(
            byName("admin-set-fcm-oauth-client"),
            { input: { clientId }, trusted: true },
            ctx,
            auth
        );
        assert.equal(response.status, 400);
    }
    const oversizedSecret = await executeOperation(
        byName("admin-set-fcm-oauth-client"),
        { input: { clientId: "valid-client", clientSecret: "S".repeat(4_097) }, trusted: true },
        ctx,
        auth
    );
    assert.equal(oversizedSecret.status, 400);
    assert.equal(begins, 0);
    assert.equal(svc.get().notifications.fcm.oauthClientId, undefined);
    assert.deepEqual(emitted, []);

    const boundaryId = "A".repeat(1_024);
    assert.equal(
        (
            await executeOperation(
                byName("admin-set-fcm-oauth-client"),
                { input: { clientId: boundaryId, clientSecret: "S".repeat(4_096) }, trusted: true },
                ctx,
                auth
            )
        ).status,
        200
    );
    assert.equal(svc.get().notifications.fcm.oauthClientSecret?.length, 4_096);
    const started = await executeOperation(
        byName("admin-start-firebase-setup"),
        { input: {}, trusted: true },
        ctx,
        auth
    );
    assert.equal(started.status, 200);
    assert.equal(begins, 1);
    assert.deepEqual(capturedClients, [boundaryId]);
    const url = (started.data as { url: string }).url;
    assert.ok(new TextEncoder().encode(url).byteLength <= 2_048);
});

test("admin-update-config publishes one strict, checked sanitized-config example", () => {
    const { byName } = setup();
    const operation = byName("admin-update-config");

    assert.equal(operation.name, AdminDashboardOperations.updateConfig.name);
    assert.equal(operation.method, AdminDashboardOperations.updateConfig.method);
    assert.equal(operation.path, AdminDashboardOperations.updateConfig.path);
    assert.equal(operation.input, AdminDashboardOperations.updateConfig.inputSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.updateConfig.outputSchema);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.equal(
        operation.input.safeParse({ futureConfigKey: "preserved" }).success,
        false,
        "the shared update input rejects arbitrary future keys"
    );
    assert.equal(ACCEPTED_CONFIG_PATCH_KEYS.length, 52);
    for (const [name, input] of [
        ["current canonical", { socketPort: 4321 }],
        ["runtime-only canonical enable", { enableZrok: true }]
    ] as const) {
        assert.equal(operation.input.safeParse(input).success, true, name);
    }
    for (const [name, input] of [
        ["old snake_case spelling", { socket_port: 4321 }],
        ["old snake_case Zrok enable", { enable_zrok: false }],
        ["retired canonical token", { zrokToken: "PRIVATE_RUNTIME_TOKEN_CANARY" }],
        ["retired legacy token", { zrok_token: "PRIVATE_RUNTIME_TOKEN_ALIAS_CANARY" }],
        ["retired canonical token tombstone", { zrokToken: undefined }],
        ["retired legacy token tombstone", { zrok_token: undefined }]
    ] as const) {
        assert.equal(operation.input.safeParse(input).success, false, name);
    }
    assert.ok(operation.outputSchema, "config updates have a runtime response contract");
    assert.equal(operation.examples?.length, 1, "config updates publish one checked example");
    const example = operation.examples![0]!;
    assert.deepEqual(example.input, { socketPort: 4321, autoStartMethod: "login-item" });
    assert.equal((example.output as { socketPort: number }).socketPort, 4321);

    const unknownField = operation.outputSchema.safeParse({
        ...(example.output as Record<string, unknown>),
        futureConfigCredential: "MUST_NOT_BECOME_PUBLIC"
    });
    assert.equal(unknownField.success, false, "unreviewed output fields fail the strict contract");
});

test("admin-update-config rejects every unknown top-level key before service or side effects", async () => {
    const ownUnknown = (key: string, value: unknown, password: string): Record<string, unknown> =>
        Object.defineProperty({ autoCaffeinate: true, password }, key, {
            value,
            enumerable: true,
            configurable: true,
            writable: true
        });
    const fixtures: Array<{
        name: string;
        key: string;
        input: Record<string, unknown>;
        canaries: string[];
    }> = [
        {
            name: "mixed valid and arbitrary future key",
            key: "futureConfigKey",
            input: ownUnknown("futureConfigKey", "PRIVATE_FUTURE_CONFIG_CANARY", "PRIVATE_FUTURE_PASSWORD_CANARY"),
            canaries: ["PRIVATE_FUTURE_CONFIG_CANARY", "PRIVATE_FUTURE_PASSWORD_CANARY"]
        },
        {
            name: "unknown own undefined",
            key: "futureConfigKey",
            input: ownUnknown("futureConfigKey", undefined, "PRIVATE_UNDEFINED_PASSWORD_CANARY"),
            canaries: ["PRIVATE_UNDEFINED_PASSWORD_CANARY"]
        },
        {
            name: "dormant reserved-token canonical spelling",
            key: "zrokReservedToken",
            input: ownUnknown(
                "zrokReservedToken",
                "PRIVATE_RESERVED_TOKEN_CANARY",
                "PRIVATE_RESERVED_TOKEN_PASSWORD_CANARY"
            ),
            canaries: ["PRIVATE_RESERVED_TOKEN_CANARY", "PRIVATE_RESERVED_TOKEN_PASSWORD_CANARY"]
        },
        {
            name: "dormant reserved-token legacy spelling",
            key: "zrok_reserved_token",
            input: ownUnknown(
                "zrok_reserved_token",
                "PRIVATE_RESERVED_TOKEN_ALIAS_CANARY",
                "PRIVATE_RESERVED_TOKEN_ALIAS_PASSWORD_CANARY"
            ),
            canaries: ["PRIVATE_RESERVED_TOKEN_ALIAS_CANARY", "PRIVATE_RESERVED_TOKEN_ALIAS_PASSWORD_CANARY"]
        },
        {
            name: "plugin-shaped field",
            key: "legacy_plugin_value",
            input: ownUnknown(
                "legacy_plugin_value",
                { secret: "PRIVATE_PLUGIN_CONFIG_CANARY" },
                "PRIVATE_PLUGIN_PASSWORD_CANARY"
            ),
            canaries: ["PRIVATE_PLUGIN_CONFIG_CANARY", "PRIVATE_PLUGIN_PASSWORD_CANARY"]
        },
        ...["__proto__", "constructor", "prototype"].map(key => ({
            name: `prototype-like own field ${key}`,
            key,
            input: ownUnknown(
                key,
                `PRIVATE_${key.toUpperCase()}_CONFIG_CANARY`,
                `PRIVATE_${key.toUpperCase()}_PASSWORD_CANARY`
            ),
            canaries: [`PRIVATE_${key.toUpperCase()}_CONFIG_CANARY`, `PRIVATE_${key.toUpperCase()}_PASSWORD_CANARY`]
        }))
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-unknown-config-key-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore({
            autoCaffeinate: false,
            password: "before-password"
        });
        let storageCalls = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            storageCalls += 1;
            return originalSetConfig(patch);
        };
        const bus = new EventBus<ConfigEvents>();
        const changes: unknown[] = [];
        bus.on("config-changed", event => changes.push(event));
        const service = new ConfigService(store, bus, logger);
        let serviceCalls = 0;
        const originalUpdate = service.update.bind(service);
        service.update = (...args: Parameters<ConfigService["update"]>) => {
            serviceCalls += 1;
            return originalUpdate(...args);
        };
        const emitted: Array<{ event: string; data: unknown }> = [];
        let postCommitEffects = 0;
        const operation = buildAdminOperations({
            configService: service,
            version: "2.0.0",
            startedAt: 0,
            emit: (event, data) => {
                postCommitEffects += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        const before = structuredClone(service.get());

        assert.equal(
            operation.input.safeParse(fixture.input).success,
            false,
            `${fixture.name}: the shared input contract rejects the field`
        );
        const response = await executeOperation(
            operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger },
            auth
        );

        assert.equal(response.status, 400, fixture.name);
        assert.deepEqual(response.error, {
            message: "configuration patch validation failed",
            type: "validation",
            retryable: false
        });
        assert.equal(serviceCalls, 0, `${fixture.name}: the handler never calls ConfigService`);
        assert.equal(storageCalls, 0, `${fixture.name}: storage is never entered`);
        assert.deepEqual(service.get(), before, `${fixture.name}: the mixed patch stays atomic`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config event is published`);
        assert.equal(postCommitEffects, 0, `${fixture.name}: no post-commit publisher runs`);
        assert.deepEqual(logs, [], `${fixture.name}: input validation is not logged`);
        const observable = JSON.stringify({ response, stored: service.get(), changes, emitted, logs });
        assert.equal(observable.includes(fixture.key), false, `${fixture.name}: the rejected key is not reflected`);
        for (const canary of fixture.canaries) {
            assert.equal(observable.includes(canary), false, `${fixture.name}: private input is not reflected`);
        }
    }
});

test("admin-update-config contains malformed sanitized output without logging its canary", async () => {
    const canary = "MALFORMED_ADMIN_CONFIG_CANARY";
    const malformed = {
        ...new InMemoryConfigStore().getConfig(),
        socketPort: Number.NaN,
        serverAddress: canary
    };
    const malformedService = {
        update: async () => malformed
    } as unknown as ConfigService;
    const emitted: Array<{ event: string; data: unknown }> = [];
    const operation = buildAdminOperations({
        configService: malformedService,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => emitted.push({ event, data })
    }).find(item => item.name === "admin-update-config")!;
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-config-contract-test", {
        level: "debug",
        sink: (_level, line) => logs.push(line)
    });

    const response = await executeOperation(
        operation,
        { input: { socketPort: 4321 }, credential: "pw", trusted: true },
        { logger },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /admin-update-config.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
    assert.doesNotMatch(JSON.stringify(response), new RegExp(canary));
    assert.deepEqual(emitted, [], "an invalid public snapshot must never be published");
});

test("admin-server-status reports version and uptime", async () => {
    const { byName } = setup();
    const operation = byName("admin-server-status");
    assert.ok(operation.outputSchema, "daemon status is runtime validated");
    assert.ok((operation.examples?.length ?? 0) > 0, "daemon status has a checked public example");
    const r = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { version: "2.0.0", uptimeMs: 5000, sendLedger: null });
});

test("admin-server-status reports the send ledger's row counts by state", async () => {
    const shape = { reserved: 1, provisional: 2, success: 30, failure: 4, legacyUnknown: 5 };
    const { byName } = setup(undefined, { sendLedger: () => shape });
    const r = await executeOperation(byName("admin-server-status"), { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { version: "2.0.0", uptimeMs: 5000, sendLedger: shape });
});

test("first-class Web Push routes are admin-only, strict, and preserve safe mutation events", async () => {
    const store = new InMemoryConfigStore({
        notifications: {
            webpush: {
                enabled: false,
                vapidPublicKey: "EXISTING_PUBLIC",
                vapidPrivateKey: "EXISTING_PRIVATE",
                vapidSubject: "mailto:existing@example.test"
            }
        }
    });
    const bus = new EventBus<ConfigEvents>();
    const configService = new ConfigService(store, bus, silent);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let generated = 0;
    const operations = buildAdminOperations({
        configService,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => emitted.push({ event, data }),
        generateVapidKeys: () => {
            generated += 1;
            return { publicKey: "NEW_PUBLIC", privateKey: "NEW_PRIVATE" };
        }
    });
    const byName = (name: string) => operations.find(operation => operation.name === name)!;
    const generate = byName("admin-generate-vapid-keys");
    const setSubject = byName("admin-set-webpush-subject");
    const disable = byName("admin-disable-webpush");

    assert.deepEqual(
        [generate, setSubject, disable].map(operation => ({
            name: operation.name,
            method: operation.method,
            path: operation.path,
            auth: operation.auth,
            adminOnly: operation.adminOnly
        })),
        [
            {
                name: "admin-generate-vapid-keys",
                method: "POST",
                path: "/api/v1/admin/notifications/webpush/keys",
                auth: true,
                adminOnly: true
            },
            {
                name: "admin-set-webpush-subject",
                method: "PUT",
                path: "/api/v1/admin/notifications/webpush/subject",
                auth: true,
                adminOnly: true
            },
            {
                name: "admin-disable-webpush",
                method: "POST",
                path: "/api/v1/admin/notifications/webpush/disable",
                auth: true,
                adminOnly: true
            }
        ]
    );

    const denied = await executeOperation(
        generate,
        { input: { subject: "mailto:owner@example.test" }, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(denied.status, 403);
    assert.equal(generated, 0);

    const generatedResponse = await executeOperation(
        generate,
        { input: { subject: "  mailto:owner@example.test  " }, trusted: true },
        ctx,
        auth
    );
    assert.deepEqual(generatedResponse, {
        status: 200,
        message: "Success",
        data: { success: true, publicKey: "NEW_PUBLIC" }
    });
    assert.equal(generated, 1);
    assert.equal(store.getConfig().notifications.webpush.vapidPrivateKey, "NEW_PRIVATE");
    assert.equal(JSON.stringify(generatedResponse).includes("NEW_PRIVATE"), false);
    assertConfigSnapshots(emitted, 1);
    assert.equal(JSON.stringify(emitted).includes("NEW_PRIVATE"), false);

    const subjectResponse = await executeOperation(
        setSubject,
        { input: { subject: "https://example.test/contact" }, trusted: true },
        ctx,
        auth
    );
    assert.deepEqual(subjectResponse.data, { success: true });
    assert.equal(store.getConfig().notifications.webpush.vapidSubject, "https://example.test/contact");
    assertConfigSnapshots(emitted, 1, "subject-only updates retain the no-commit behavior");

    const disabledResponse = await executeOperation(disable, { input: {}, trusted: true }, ctx, auth);
    assert.deepEqual(disabledResponse.data, { success: true });
    assert.equal(store.getConfig().notifications.webpush.enabled, false);
    assertConfigSnapshots(emitted, 2, "disable publishes one snapshot of its config commit");
});

test("first-class Web Push validation runs before generation, persistence, and events", async () => {
    const store = new InMemoryConfigStore();
    const bus = new EventBus<ConfigEvents>();
    const configService = new ConfigService(store, bus, silent);
    const before = structuredClone(store.getConfig());
    let generated = 0;
    let writes = 0;
    let events = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writes += 1;
        return originalSetConfig(patch);
    };
    const operations = buildAdminOperations({
        configService,
        version: "2.0.0",
        startedAt: 0,
        emit: () => {
            events += 1;
        },
        generateVapidKeys: () => {
            generated += 1;
            return { publicKey: "PUBLIC", privateKey: "PRIVATE" };
        }
    });
    const generate = operations.find(operation => operation.name === "admin-generate-vapid-keys")!;
    const response = await executeOperation(
        generate,
        { input: { subject: "mailto:%2Eowner@example.test" }, trusted: true },
        ctx,
        auth
    );

    assert.equal(response.status, 400);
    assert.equal(generated, 0);
    assert.equal(writes, 0);
    assert.equal(events, 0);
    assert.deepEqual(store.getConfig(), before);
    assert.doesNotMatch(JSON.stringify(response), /%2Eowner/);
});

test("all first-class push credential mutations publish the same fixed retryable vault 503", async () => {
    const privateCanary = "PRIVATE_KEYCHAIN_FAILURE_CANARY /Users/alice/Library/Keychains";
    const config = new InMemoryConfigStore({
        notifications: {
            webpush: {
                enabled: true,
                vapidPublicKey: "EXISTING_PUBLIC",
                vapidPrivateKey: "EXISTING_PRIVATE",
                vapidSubject: "mailto:existing@example.test"
            }
        }
    }).getConfig();
    const failingService = {
        get: () => config,
        updateFromCurrent: async () => {
            throw new SecretStorageUnavailableError(privateCanary);
        }
    } as unknown as ConfigService;
    const emitted: CapturedAdminEvent[] = [];
    const operations = buildAdminOperations({
        configService: failingService,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => emitted.push({ event, data }),
        generateVapidKeys: () => ({ publicKey: "NEW_PUBLIC", privateKey: "NEW_PRIVATE" })
    });
    const invocations = [
        ["admin-generate-vapid-keys", { subject: "mailto:owner@example.test" }],
        ["admin-set-webpush-subject", { subject: "https://example.test/contact" }],
        ["admin-disable-webpush", {}],
        [
            "admin-set-fcm-service-account",
            {
                projectId: "project",
                clientEmail: "firebase@example.test",
                privateKey: "PRIVATE_INPUT"
            }
        ],
        ["admin-clear-fcm-service-account", {}],
        ["admin-set-fcm-oauth-client", { clientId: "client.apps.googleusercontent.com" }]
    ] as const;

    for (const [name, input] of invocations) {
        const operation = operations.find(candidate => candidate.name === name)!;
        assert.ok(operation.errors?.some(error => error.type === "secret_storage_unavailable"));
        const response = await executeOperation(operation, { input, trusted: true }, ctx, auth);
        assert.deepEqual(response, {
            status: 503,
            message: "Service Unavailable",
            error: {
                message:
                    "Secure credential storage is unavailable. Unlock the macOS login Keychain, then quit and reopen Gator.",
                type: "secret_storage_unavailable",
                retryable: true
            }
        });
        assert.doesNotMatch(JSON.stringify(response), new RegExp(privateCanary));
        assert.doesNotMatch(JSON.stringify(response), /NEW_PRIVATE/);
    }
    assert.deepEqual(emitted, []);
});

test("admin-server-status contains a malformed version as a contract error", async () => {
    const store = new InMemoryConfigStore();
    const svc = new ConfigService(store, new EventBus(), silent);
    const operation = buildAdminOperations({
        configService: svc,
        version: "",
        startedAt: 0,
        now: () => 5000,
        emit: () => undefined
    }).find(item => item.name === "admin-server-status")!;

    const response = await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth);

    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.data, undefined);
});

test("admin operations require auth", async () => {
    const { byName } = setup();
    const r = await executeOperation(byName("admin-server-status"), { input: {} }, ctx, auth);
    assert.equal(r.status, 401);
});

test("typed Zrok start is strict, local-admin-only, and reads no tunnel state before admission", async () => {
    let starts = 0;
    let reads = 0;
    const networkTransitions = {
        activateLan: async () => ({
            success: true as const,
            serverAddress: "http://192.168.1.2:1234",
            proxyService: "lan-url" as const,
            tunnelProvider: "none" as const,
            restartRequired: true as const
        }),
        startZrok: async () => {
            starts += 1;
            reads += 1;
            return {
                running: true,
                url: "https://share.example.test",
                available: true,
                readiness: "ready" as const
            };
        },
        restartZrokIfRunning: async () => undefined
    };
    const { byName } = setup(undefined, { networkTransitions });
    const operation = byName("admin-start-zrok");

    assert.ok(operation);
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/admin/network/zrok/start");
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.deepEqual(
        operation.errors?.map(error => error.type),
        ["zrok_timeout_stop_unconfirmed"]
    );
    assert.doesNotMatch(JSON.stringify(byName("admin-activate-lan").errors), /zrok_timeout_stop_unconfirmed/);
    assert.equal((await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth)).status, 403);
    assert.equal(
        (await executeOperation(operation, { input: { token: "PRIVATE_ZROK_INPUT_CANARY" }, trusted: true }, ctx, auth))
            .status,
        400
    );
    assert.equal(starts, 0);
    assert.equal(reads, 0);

    assert.deepEqual(await executeOperation(operation, { input: {}, trusted: true }, ctx, auth), {
        status: 200,
        message: "Success",
        data: {
            running: true,
            url: "https://share.example.test",
            available: true,
            readiness: "ready"
        }
    });
    assert.equal(starts, 1);
});

test("typed Zrok start contains malformed internal status without exposing its URL", async () => {
    const privateUrl = "https://private:PRIVATE_ZROK_TOKEN@share.example.test/private";
    const { byName } = setup(undefined, {
        networkTransitions: {
            activateLan: async () => ({
                success: true,
                serverAddress: "http://192.168.1.2:1234",
                proxyService: "lan-url",
                tunnelProvider: "none",
                restartRequired: true
            }),
            startZrok: async () => ({
                running: true,
                url: privateUrl,
                available: true,
                readiness: "ready"
            }),
            restartZrokIfRunning: async () => undefined
        }
    });

    const response = await executeOperation(byName("admin-start-zrok"), { input: {}, trusted: true }, ctx, auth);
    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_ZROK_TOKEN|private@|\/private/);
});

test("Zrok readiness timeout owns bounded cleanup and reports confirmed versus unconfirmed shutdown", async () => {
    const order: string[] = [];
    const stopGate = deferred<void>();
    let running = true;
    const coordinator = createNetworkTransitionCoordinator({
        configService: new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent),
        emit: () => undefined,
        getLanIpv4: () => "192.168.10.20",
        zrok: {
            start: async () => {
                order.push("start");
            },
            stop: async () => {
                order.push("stop-begin");
                await stopGate.promise;
                running = false;
                order.push("stop-end");
            },
            isRunning: () => running,
            currentUrl: () => null,
            isAvailable: () => true,
            readinessStatus: () => "ready",
            waitForReadiness: async () => {
                order.push("readiness");
                return { status: "timed_out" };
            }
        }
    });
    let settled = false;
    const pending = coordinator.startZrok().then(result => {
        settled = true;
        order.push("return");
        return result;
    });
    let queuedSettled = false;
    // Any later transition waits on the same FIFO; this one does nothing once Zrok has stopped.
    const queued = coordinator.restartZrokIfRunning().then(() => {
        queuedSettled = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(order, ["start", "readiness", "stop-begin"]);
    assert.equal(settled, false, "the result cannot outrun tunnel shutdown");
    assert.equal(queuedSettled, false, "the timeout cleanup retains the coordinator's FIFO fence");
    stopGate.resolve();
    assert.deepEqual(await pending, {
        running: false,
        url: null,
        available: true,
        readiness: "timed_out"
    });
    await queued;
    assert.equal(queuedSettled, true);
    assert.deepEqual(order, ["start", "readiness", "stop-begin", "stop-end", "return"]);

    const privateCanary = "PRIVATE_ZROK_STOP_CANARY /Users/private/.zrok";
    let failedStopCalls = 0;
    const failed = createNetworkTransitionCoordinator({
        configService: new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent),
        emit: () => undefined,
        zrok: {
            start: async () => undefined,
            stop: async () => {
                failedStopCalls += 1;
                throw new Error(privateCanary);
            },
            isRunning: () => true,
            currentUrl: () => null,
            isAvailable: () => true,
            readinessStatus: () => "error",
            waitForReadiness: async () => ({ status: "timed_out" })
        }
    });
    await assert.rejects(failed.startZrok(), error => {
        assert.equal((error as { type?: unknown }).type, "zrok_timeout_stop_unconfirmed");
        assert.equal((error as { retryable?: unknown }).retryable, false);
        assert.match((error as Error).message, /may still be publicly reachable/);
        assert.doesNotMatch((error as Error).message, /PRIVATE_ZROK_STOP_CANARY|Users\/private/);
        return true;
    });

    for (const postStop of [
        { running: true, url: null, privateCanary: "PRIVATE_ZROK_LIVE_PROCESS_CANARY" },
        {
            running: false,
            url: "https://PRIVATE_ZROK_STALE_URL_CANARY.example.test",
            privateCanary: "PRIVATE_ZROK_STALE_URL_CANARY"
        }
    ] as const) {
        let resolvedStopCalls = 0;
        const unconfirmed = createNetworkTransitionCoordinator({
            configService: new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent),
            emit: () => undefined,
            zrok: {
                start: async () => undefined,
                stop: async () => {
                    resolvedStopCalls += 1;
                },
                isRunning: () => postStop.running,
                currentUrl: () => postStop.url,
                isAvailable: () => true,
                readinessStatus: () => "timed_out",
                waitForReadiness: async () => ({ status: "timed_out" })
            }
        });
        await assert.rejects(unconfirmed.startZrok(), error => {
            assert.equal((error as { type?: unknown }).type, "zrok_timeout_stop_unconfirmed");
            assert.equal((error as { retryable?: unknown }).retryable, false);
            assert.match((error as Error).message, /may still be publicly reachable/);
            assert.doesNotMatch((error as Error).message, new RegExp(postStop.privateCanary));
            return true;
        });
        assert.equal(resolvedStopCalls, 1, "a resolved stop still requires a live-state postcondition");
    }

    const failedOperation = buildAdminOperations({
        configService: new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent),
        emit: () => undefined,
        version: "2.0.0",
        startedAt: 0,
        networkTransitions: failed
    }).find(operation => operation.name === "admin-start-zrok")!;
    const response = await executeOperation(failedOperation, { input: {}, trusted: true }, ctx, auth);
    assert.equal(response.status, 503);
    assert.deepEqual(response.error, {
        message:
            "Zrok did not become ready, and its shutdown could not be confirmed. " +
            "The tunnel may still be publicly reachable; review the local Zrok process before trying again.",
        type: "zrok_timeout_stop_unconfirmed",
        retryable: false
    });
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_ZROK_STOP_CANARY|Users\/private/);
    assert.equal(failedStopCalls, 2, "the coordinator queue releases and retries after a contained failure");
});

test("Zrok start captures the awaited readiness outcome and never stops a ready or failed launch", async () => {
    for (const fixture of [
        {
            observed: "ready" as const,
            expected: "ready" as const,
            running: true,
            url: "https://share.example.test",
            available: true
        },
        { observed: "error" as const, expected: "error" as const, running: true, url: null, available: false },
        { observed: "idle" as const, expected: "error" as const, running: false, url: null, available: true }
    ]) {
        let stops = 0;
        const coordinator = createNetworkTransitionCoordinator({
            configService: new ConfigService(new InMemoryConfigStore(), new EventBus<ConfigEvents>(), silent),
            emit: () => undefined,
            zrok: {
                start: async () => undefined,
                stop: async () => {
                    stops += 1;
                },
                isRunning: () => fixture.running,
                currentUrl: () => fixture.url,
                isAvailable: () => fixture.available,
                readinessStatus: () => (fixture.observed === "ready" ? "error" : "ready"),
                waitForReadiness: async () => ({ status: fixture.observed })
            }
        });
        assert.deepEqual(await coordinator.startZrok(), {
            running: fixture.running,
            url: fixture.url,
            available: fixture.available,
            readiness: fixture.expected
        });
        assert.equal(stops, 0);
    }
});

test("LAN activation validates first, stops Zrok, and commits one exact restart-required transition", async () => {
    const store = new InMemoryConfigStore({
        socketPort: 4321,
        serverAddress: "https://old-zrok.example.test",
        proxyService: "Zrok",
        tunnelProvider: "zrok",
        enableZrok: true
    });
    const service = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
    const order: string[] = [];
    const emitted: CapturedAdminEvent[] = [];
    const coordinator = createNetworkTransitionCoordinator({
        configService: service,
        emit: (event, data) => emitted.push({ event, data }),
        getLanIpv4: () => "192.168.50.12",
        zrok: {
            start: async () => undefined,
            stop: async () => {
                order.push("stop");
            },
            isRunning: () => true,
            currentUrl: () => "https://old-zrok.example.test",
            isAvailable: () => true,
            readinessStatus: () => "ready",
            waitForReadiness: async () => ({ status: "ready" })
        }
    });
    const operations = buildAdminOperations({
        configService: service,
        emit: () => undefined,
        version: "2.0.0",
        startedAt: 0,
        networkTransitions: coordinator
    });
    const operation = operations.find(candidate => candidate.name === "admin-activate-lan")!;

    assert.ok(operation);
    assert.equal(operation.adminOnly, true);
    const response = await executeOperation(operation, { input: {}, trusted: true }, ctx, auth);

    assert.deepEqual(response, {
        status: 200,
        message: "Success",
        data: {
            success: true,
            serverAddress: "http://192.168.50.12:4321",
            proxyService: "lan-url",
            tunnelProvider: "none",
            restartRequired: true
        }
    });
    assert.deepEqual(order, ["stop"]);
    assert.equal(store.getConfig().serverAddress, "http://192.168.50.12:4321");
    assert.equal((store.getConfig() as Record<string, unknown>).proxyService, "lan-url");
    assert.equal(store.getConfig().tunnelProvider, "none");
    assert.equal((store.getConfig() as Record<string, unknown>).enableZrok, false);
    assertConfigSnapshots(emitted, 1);
});

test("LAN activation rejects non-RFC1918 addresses before stopping or writing", async () => {
    for (const address of [null, "8.8.8.8", "169.254.1.2", "192.168.001.2", "PRIVATE_CANARY"]) {
        const store = new InMemoryConfigStore({
            serverAddress: "https://old-zrok.example.test",
            tunnelProvider: "zrok",
            enableZrok: true
        });
        let stops = 0;
        let writes = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            writes += 1;
            return originalSetConfig(patch);
        };
        const service = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
        const coordinator = createNetworkTransitionCoordinator({
            configService: service,
            emit: () => undefined,
            getLanIpv4: () => address,
            zrok: {
                start: async () => undefined,
                stop: async () => {
                    stops += 1;
                },
                isRunning: () => true,
                currentUrl: () => null,
                isAvailable: () => true,
                readinessStatus: () => "ready",
                waitForReadiness: async () => ({ status: "ready" })
            }
        });
        await assert.rejects(
            () => coordinator.activateLan(),
            error => {
                assert.equal((error as { type?: string }).type, "lan_address_unavailable");
                return true;
            }
        );
        assert.equal(stops, 0, String(address));
        assert.equal(writes, 0, String(address));
        assert.equal(store.getConfig().serverAddress, "https://old-zrok.example.test");
    }
});

test("LAN activation uses the latest port after stop and reports stop versus commit failures honestly", async () => {
    const makeZrok = (stop: () => Promise<void>) => ({
        start: async () => undefined,
        stop,
        isRunning: () => true,
        currentUrl: () => "https://old-zrok.example.test",
        isAvailable: () => true,
        readinessStatus: () => "ready" as const,
        waitForReadiness: async () => ({ status: "ready" as const })
    });

    let resolveStop!: () => void;
    const stopGate = new Promise<void>(resolve => {
        resolveStop = resolve;
    });
    const store = new InMemoryConfigStore({
        socketPort: 1234,
        serverAddress: "https://old-zrok.example.test",
        tunnelProvider: "zrok",
        enableZrok: true
    });
    const service = new ConfigService(store, new EventBus<ConfigEvents>(), silent);
    const events: CapturedAdminEvent[] = [];
    const coordinator = createNetworkTransitionCoordinator({
        configService: service,
        emit: (event, data) => events.push({ event, data }),
        getLanIpv4: () => "10.20.30.40",
        zrok: makeZrok(() => stopGate)
    });
    const pending = coordinator.activateLan();
    await service.update({ socketPort: 8765 });
    resolveStop();
    const result = await pending;
    assert.equal(result.serverAddress, "http://10.20.30.40:8765", "the patch is built after stop from latest config");
    assertConfigSnapshots(events, 1);

    const stopFailureStore = new InMemoryConfigStore({ serverAddress: "https://before.test" });
    let stopFailureWrites = 0;
    const originalStopFailureSet = stopFailureStore.setConfig.bind(stopFailureStore);
    stopFailureStore.setConfig = async patch => {
        stopFailureWrites += 1;
        return originalStopFailureSet(patch);
    };
    const stopFailureEvents: unknown[] = [];
    const stopFailure = createNetworkTransitionCoordinator({
        configService: new ConfigService(stopFailureStore, new EventBus<ConfigEvents>(), silent),
        emit: (event, data) => stopFailureEvents.push({ event, data }),
        getLanIpv4: () => "172.16.0.5",
        zrok: makeZrok(async () => {
            throw new Error("PRIVATE_STOP_CANARY");
        })
    });
    await assert.rejects(
        () => stopFailure.activateLan(),
        error => {
            assert.equal((error as { type?: string }).type, "zrok_stop_failed");
            assert.doesNotMatch((error as Error).message, /PRIVATE_STOP_CANARY/);
            return true;
        }
    );
    assert.equal(stopFailureWrites, 0);
    assert.deepEqual(stopFailureEvents, []);

    const commitFailureEvents: unknown[] = [];
    const commitFailure = createNetworkTransitionCoordinator({
        configService: {
            updateFromCurrent: async () => {
                throw new Error("PRIVATE_STORE_CANARY");
            }
        } as unknown as ConfigService,
        emit: (event, data) => commitFailureEvents.push({ event, data }),
        getLanIpv4: () => "192.168.2.9",
        zrok: makeZrok(async () => undefined)
    });
    await assert.rejects(
        () => commitFailure.activateLan(),
        error => {
            assert.equal((error as { type?: string }).type, "lan_activation_partial");
            assert.match((error as Error).message, /Zrok was stopped/);
            assert.doesNotMatch((error as Error).message, /rolled back|restored|unchanged|PRIVATE_STORE_CANARY/i);
            return true;
        }
    );
    assert.deepEqual(commitFailureEvents, []);
});

test("a config snapshot failure cannot turn a durable LAN commit into a partial failure", async () => {
    const privateCanary = "PRIVATE_COMPAT_EVENT_CANARY /Users/private/socket";
    const logs: string[] = [];
    const logger = {
        warn: (message: string) => {
            logs.push(message);
            throw new Error("PRIVATE_LOGGER_CANARY /Users/private/logger");
        }
    } as unknown as ReturnType<typeof createConsoleLogger>;
    const store = new InMemoryConfigStore({
        socketPort: 4321,
        serverAddress: "https://before.example.test",
        tunnelProvider: "zrok",
        enableZrok: true
    });
    let writes = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writes += 1;
        return originalSetConfig(patch);
    };
    let publicationAttempts = 0;
    const deps = {
        configService: new ConfigService(store, new EventBus<ConfigEvents>(), silent),
        emit: () => {
            publicationAttempts += 1;
            throw new Error(privateCanary);
        },
        getLanIpv4: () => "10.20.30.40",
        zrok: {
            start: async () => undefined,
            stop: async () => undefined,
            isRunning: () => true,
            currentUrl: () => "https://before.example.test",
            isAvailable: () => true,
            readinessStatus: () => "ready" as const,
            waitForReadiness: async () => ({ status: "ready" as const })
        },
        logger
    };
    const coordinator = createNetworkTransitionCoordinator(deps);

    await assert.doesNotReject(async () => {
        assert.deepEqual(await coordinator.activateLan(), {
            success: true,
            serverAddress: "http://10.20.30.40:4321",
            proxyService: "lan-url",
            tunnelProvider: "none",
            restartRequired: true
        });
    });
    assert.equal(writes, 1);
    assert.equal(publicationAttempts, 1, "the committed config snapshot is attempted once");
    assert.equal(store.getConfig().serverAddress, "http://10.20.30.40:4321");
    assert.deepEqual(logs, ["network transition config snapshot publication failed"]);
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_(?:COMPAT_EVENT|LOGGER)_CANARY/);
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
    const ops = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: () => undefined
    });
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

test("admin-update-config refuses a new local port below 1024 with the fixed 400, while a stored one still loads", async () => {
    for (const socketPort of [80, 1023]) {
        const { svc, emitted, byName } = setup();
        const before = structuredClone(svc.get());
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: { socketPort }, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 400, `${socketPort}: refused`);
        assert.deepEqual(response.error, {
            message: "configuration patch validation failed",
            type: "validation",
            retryable: false
        });
        assert.deepEqual(svc.get(), before, `${socketPort}: nothing saved`);
        assert.deepEqual(emitted, [], `${socketPort}: no config event`);
    }

    const lowest = setup();
    const saved = await executeOperation(
        lowest.byName("admin-update-config"),
        { input: { socketPort: 1024 }, credential: "pw", trusted: true },
        ctx,
        auth
    );
    assert.equal(saved.status, 200, "1024 is the lowest port a new save may choose");
    assert.equal(lowest.svc.get().socketPort, 1024);

    // An older build may have stored port 80: it still loads, other settings still save around it,
    // and the answer (which the output schema checks) still carries it.
    const stored = setup({ socketPort: 80 });
    assert.equal(stored.svc.get().socketPort, 80);
    const unrelated = await executeOperation(
        stored.byName("admin-update-config"),
        { input: { autoCaffeinate: true }, credential: "pw", trusted: true },
        ctx,
        auth
    );
    assert.equal(unrelated.status, 200);
    assert.equal((unrelated.data as Record<string, unknown>).socketPort, 80);
    assert.equal(stored.svc.get().socketPort, 80);
    assert.equal(stored.svc.get().autoCaffeinate, true);
});

test("admin-update-config maps tutorialIsDone writes to authoritative setupState", async () => {
    const { svc, byName } = setup();

    for (const [tutorialIsDone, expectedState] of [
        [true, "complete"],
        [false, "required"]
    ] as const) {
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: { tutorialIsDone }, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200);
        assert.equal(svc.get().setupState, expectedState);
        assert.equal(svc.get().tutorialIsDone, undefined, "the flag itself is never stored");
        assert.equal((response.data as Record<string, unknown>).configSchemaVersion, 1);
        assert.equal((response.data as Record<string, unknown>).setupState, expectedState);
        assert.equal((response.data as Record<string, unknown>).tutorialIsDone, tutorialIsDone);
    }

    const malformed = await executeOperation(
        byName("admin-update-config"),
        { input: { tutorialIsDone: "yes" }, credential: "pw", trusted: true },
        ctx,
        auth
    );
    assert.equal(malformed.status, 400, "a non-boolean flag is rejected as an invalid setupState");
    assert.equal(svc.get().setupState, "required");

    const snakeCase = await executeOperation(
        byName("admin-update-config"),
        { input: { tutorial_is_done: true }, credential: "pw", trusted: true },
        ctx,
        auth
    );
    assert.equal(snakeCase.status, 400, "the snake_case flag is an unknown key");
    assert.equal(svc.get().setupState, "required");
});

test("admin-update-config gives explicit setup state precedence independent of property order", async () => {
    const fixtures = [
        [{ tutorialIsDone: false, setupState: "complete" }, "complete"],
        [{ setupState: "required", tutorialIsDone: true }, "required"]
    ] as const;

    for (const [input, expectedState] of fixtures) {
        const { svc, byName } = setup();
        const response = await executeOperation(
            byName("admin-update-config"),
            { input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200);
        assert.equal(svc.get().setupState, expectedState);
        assert.equal((response.data as Record<string, unknown>).setupState, expectedState);
    }
});

test("admin-update-config rejects invalid config metadata and unsafe SMB URLs without mutating configuration", async () => {
    const privateCanary = "ADMIN_SMB_URL_PRIVATE_CANARY";
    const fixtures = [
        { setupState: "done" },
        { tutorialIsDone: "true" },
        { configSchemaVersion: 2 },
        { messageBackupSmbUrl: `smb://user:${privateCanary}@nas/share` }
    ];

    for (const input of fixtures) {
        const { svc, emitted, byName } = setup();
        const before = structuredClone(svc.get());
        const response = await executeOperation(
            byName("admin-update-config"),
            { input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 400);
        assert.deepEqual(response.error, {
            message: "configuration patch validation failed",
            type: "validation",
            retryable: false
        });
        assert.equal(JSON.stringify(response).includes(privateCanary), false);
        assert.deepEqual(svc.get(), before);
        assert.deepEqual(emitted, [], "a rejected update must not publish a config event");
    }
});

test("admin-update-config rejects every own retired identity, Zrok and Auto Lock spelling without side effects", async () => {
    const retiredKeys = [
        "computerId",
        "computer_id",
        "detectedImessage",
        "detected_imessage",
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name",
        "autoLockMac",
        "auto_lock_mac"
    ] as const;
    // These were stored as booleans, so `true` is the value an older client would still send.
    const booleanRetiredKeys: readonly string[] = [
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "autoLockMac",
        "auto_lock_mac"
    ];

    for (const key of retiredKeys) {
        const privateCanary = `PRIVATE_RETIRED_CONFIG_${key}_CANARY`;
        const validHistoricalValue = booleanRetiredKeys.includes(key) ? true : privateCanary;
        for (const value of [validHistoricalValue, undefined]) {
            const passwordCanary = `PRIVATE_RETIRED_CONFIG_PASSWORD_${key}_CANARY`;
            const { svc, bus, emitted, byName } = setup({ password: "before-password", autoCaffeinate: false });
            const changes: unknown[] = [];
            bus.on("config-changed", change => changes.push(change));
            const before = structuredClone(svc.get());
            const input = {
                autoCaffeinate: true,
                password: passwordCanary,
                [key]: value
            };
            const operation = byName("admin-update-config");
            const contractResult = operation.input.safeParse(input);
            assert.equal(contractResult.success, false, `${key}: the contract rejects the retired own field`);
            if (!contractResult.success) {
                assert.equal(
                    contractResult.error.issues.some(issue => issue.path[0] === key),
                    true,
                    `${key}: the contract reports the retired field path`
                );
            }

            const response = await executeOperation(
                operation,
                {
                    input,
                    credential: "pw",
                    trusted: true
                },
                ctx,
                auth
            );

            const fixture = `${key}=${value === undefined ? "own undefined" : "canary"}`;
            assert.equal(response.status, 400, `${fixture}: the retired field is rejected`);
            assert.deepEqual(
                response.error,
                {
                    message: "configuration patch validation failed",
                    type: "validation",
                    retryable: false
                },
                `${fixture}: the fixed validation response is returned`
            );
            assert.equal(JSON.stringify(response).includes(privateCanary), false, `${fixture}: value is not reflected`);
            assert.equal(
                JSON.stringify(response).includes(passwordCanary),
                false,
                `${fixture}: secret is not reflected`
            );
            assert.deepEqual(svc.get(), before, `${fixture}: the mixed patch remains atomic`);
            assert.deepEqual(changes, [], `${fixture}: no config-changed event is published`);
            assert.deepEqual(emitted, [], `${fixture}: no config event is published`);
        }
    }
});

test("admin-update-config saves each setting group and rejects its malformed values atomically", async () => {
    const privateCanary = "ADMIN_SETTING_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_SETTING_PASSWORD_CANARY";
    const malformedObject = { marker: privateCanary };
    // [setting, a valid new value, malformed values]. Each malformed write also carries a new password,
    // which must not be saved either.
    const cases: ReadonlyArray<readonly [string, unknown, readonly unknown[]]> = [
        ["cloudflareDdnsZone", "  Current.Example.TEST.  ", [malformedObject, 1, null]],
        ["rcsDiscoveryMinutes", 1, [0, 1.5, "5", malformedObject]],
        ["rcsReconcileEnabled", false, ["false", 0, malformedObject]],
        ["autoStart", true, ["true", malformedObject]],
        ["encryptComs", true, ["true", malformedObject]],
        ["messageBackupEnabled", true, ["true", malformedObject]],
        ["messageBackupDestinationType", "smb", ["ftp", malformedObject]],
        ["messageBackupFolderPath", "/Volumes/Backups", [malformedObject, 1]],
        ["messageBackupRetainSnapshots", 11, [0, "7", malformedObject]],
        ["messageBackupSmbUrl", "smb://nas/backups", [`smb://user:${privateCanary}@nas/share`, malformedObject]],
        ["startViaTerminal", true, [privateCanary, malformedObject]],
        ["useCustomCertificate", true, [privateCanary, malformedObject]],
        ["hideDockIcon", true, [privateCanary, malformedObject]],
        ["startMinimized", true, [privateCanary, malformedObject]],
        ["facetimeCalling", true, [privateCanary, malformedObject]],
        ["tunnelProvider", "zrok", ["ngrok", malformedObject]],
        ["tlsEnabled", true, ["true", malformedObject]],
        ["tlsPort", 8443, [0, 65_536, "8443", malformedObject]],
        ["tlsMode", "custom", ["unknown", malformedObject]],
        ["tlsCertPath", "  ./current/Certificate File.pem  ", [false, malformedObject]],
        ["tlsKeyPath", "./current/Private Key.pem\n", [true, malformedObject]],
        ["proxyService", "Dynamic DNS", [42, [privateCanary], malformedObject]],
        ["serverAddress", "https://next.example.test", [`http://admin:${privateCanary}@public.example.test`, 1]]
    ];

    for (const [key, valid, malformed] of cases) {
        for (const value of malformed) {
            const label = `${key}:${JSON.stringify(value)}`;
            const logs: string[] = [];
            const logger = createConsoleLogger("admin-setting-groups-test", {
                level: "trace",
                sink: (_level, line) => logs.push(line)
            });
            const store = new InMemoryConfigStore({ password: "before-password" });
            let committedWrites = 0;
            const originalSetConfig = store.setConfig.bind(store);
            store.setConfig = async patch => {
                const committed = await originalSetConfig(patch);
                committedWrites += 1;
                return committed;
            };
            const bus = new EventBus<ConfigEvents>();
            const changes: unknown[] = [];
            bus.on("config-changed", event => changes.push(event));
            const svc = new ConfigService(store, bus, logger);
            const emitted: Array<{ event: string; data: unknown }> = [];
            const operation = buildAdminOperations({
                configService: svc,
                version: "2.0.0",
                startedAt: 0,
                emit: (event, data) => emitted.push({ event, data })
            }).find(candidate => candidate.name === "admin-update-config")!;
            const before = structuredClone(svc.get());

            const response = await executeOperation(
                operation,
                { input: { [key]: value, password: passwordCanary }, credential: "pw", trusted: true },
                { logger },
                auth
            );

            assert.equal(response.status, 400, label);
            assert.deepEqual(
                response.error,
                { message: "configuration patch validation failed", type: "validation", retryable: false },
                label
            );
            assert.equal(committedWrites, 0, `${label}: the rejected write never commits`);
            assert.deepEqual(svc.get(), before, `${label}: the whole mixed patch stays uncommitted`);
            assert.deepEqual(changes, [], `${label}: no config-changed event is published`);
            assert.deepEqual(emitted, [], `${label}: no config event is published`);
            assert.deepEqual(logs, [], `${label}: a reviewed validation failure is not logged`);
            const observable = JSON.stringify({ response, changes, emitted, logs, stored: svc.get() });
            assert.equal(observable.includes(privateCanary), false, `${label}: input is not reflected`);
            assert.equal(observable.includes(passwordCanary), false, `${label}: the password is not reflected`);
        }

        const { svc, emitted, byName } = setup();
        const saved = await executeOperation(
            byName("admin-update-config"),
            { input: { [key]: valid }, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(saved.status, 200, `${key}: the valid save succeeds`);
        assert.deepEqual((svc.get() as unknown as Record<string, unknown>)[key], valid, `${key}: stored exactly`);
        assert.deepEqual((saved.data as Record<string, unknown>)[key], valid, `${key}: returned exactly`);
        assertConfigSnapshots(emitted, 1, `${key}: the save publishes one snapshot`);
    }
});

test("admin-update-config allows Private API disablement but rejects re-enablement", async () => {
    for (const key of ["enablePrivateApi", "enableFtPrivateApi"] as const) {
        const { svc, emitted, byName } = setup({ [key]: false });
        const disabled = await executeOperation(
            byName("admin-update-config"),
            { input: { [key]: false }, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(disabled.status, 200, `${key}: turning the retired switch off is allowed`);

        for (const value of [true, "true", { enabled: true }]) {
            const before = structuredClone(svc.get());
            const rejected = await executeOperation(
                byName("admin-update-config"),
                { input: { [key]: value }, credential: "pw", trusted: true },
                ctx,
                auth
            );
            assert.equal(rejected.status, 400, `${key}:${JSON.stringify(value)}`);
            assert.equal(rejected.error?.type, "validation", `${key}:${JSON.stringify(value)}`);
            assert.deepEqual(svc.get(), before, `${key}:${JSON.stringify(value)}: nothing is saved`);
        }
        assert.equal(svc.get()[key], false);
        assertConfigSnapshots(emitted, 1, `${key}: only the accepted write publishes a snapshot`);
    }
});

test("admin-update-config repairs the auto-start methods older builds stored", async () => {
    for (const [stored, repaired] of [
        ["launch-agent", "login-item"],
        ["none", "unset"]
    ] as const) {
        const { svc, byName } = setup({ autoStartMethod: stored === "none" ? "login-item" : "unset" });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: { autoStartMethod: stored }, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(response.status, 200, stored);
        assert.equal(svc.get().autoStartMethod, repaired, `${stored} keeps its historical safe coercion`);
        assert.equal((response.data as Record<string, unknown>).autoStartMethod, repaired);
    }
});

test("admin-update-config rejects malformed proxy values before mixed-field persistence or events", async () => {
    const privateCanary = "ADMIN_PROXY_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_PROXY_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "number",
            input: { proxyService: 42, password: passwordCanary }
        },
        {
            name: "array",
            input: { proxyService: [privateCanary], password: passwordCanary }
        },
        {
            name: "object",
            input: { proxyService: { marker: privateCanary }, password: passwordCanary }
        }
    ];

    for (const fixture of fixtures) {
        const { svc, bus, emitted, byName } = setup({
            password: "before-password",
            proxyService: "Dynamic DNS"
        });
        const before = structuredClone(svc.get());
        const changes: unknown[] = [];
        bus.on("config-changed", event => changes.push(event));

        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 400, fixture.name);
        assert.deepEqual(
            response.error,
            {
                message: "configuration patch validation failed",
                type: "validation",
                retryable: false
            },
            fixture.name
        );
        assert.deepEqual(svc.get(), before, `${fixture.name}: the whole mixed patch stays uncommitted`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config event is published`);
        const observable = JSON.stringify({ response, changes, emitted, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: proxy input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password input is not reflected`);
    }
});

test("admin-update-config rejects unsafe server addresses without persistence, events, or reflected input", async () => {
    const credentialCanary = "ADMIN_SERVER_ADDRESS_CREDENTIAL_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "camel-case public HTTP",
            input: { serverAddress: "http://public.example.test:1234" }
        },
        {
            name: "mixed-case public HTTP",
            input: { serverAddress: "HtTp://public.example.test:1234" }
        },
        {
            name: "private-prefix DNS lookalike",
            input: { serverAddress: "http://10.attacker.example.test:1234" }
        },
        {
            name: "IPv6-prefix single-label DNS lookalike",
            input: { serverAddress: "http://fd12:1234" }
        },
        {
            name: "IPv4-mapped public HTTP",
            input: { serverAddress: "http://[::ffff:8.8.8.8]:1234" }
        },
        {
            name: "leading-whitespace public HTTP",
            input: { serverAddress: "  http://public.example.test:1234" }
        },
        {
            name: "malformed URL",
            input: { serverAddress: "/Users/example/ADMIN_SERVER_ADDRESS_PATH_CANARY" }
        },
        {
            name: "embedded control character",
            input: { serverAddress: "https://public.example.\ntest" }
        },
        {
            name: "non-HTTP scheme",
            input: { serverAddress: "ftp://public.example.test/config" }
        },
        {
            name: "public HTTPS userinfo",
            input: { serverAddress: `https://admin:${credentialCanary}@public.example.test` }
        },
        {
            name: "private HTTP userinfo",
            input: { serverAddress: `http://admin:${credentialCanary}@192.168.1.5:1234` }
        },
        {
            name: "empty userinfo marker",
            input: { serverAddress: "https://@public.example.test" }
        }
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-server-address-test", {
            level: "debug",
            sink: (_level, line) => logs.push(line)
        });
        const { svc, bus, byName } = setup({ serverAddress: "https://before.example.test" });
        const before = structuredClone(svc.get());
        const changes: unknown[] = [];
        bus.on("config-changed", event => changes.push(event));
        const submittedAddress = String(Object.values(fixture.input)[0]);

        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            { logger },
            auth
        );

        assert.equal(response.status, 400, fixture.name);
        assert.deepEqual(
            response.error,
            {
                message: "configuration patch validation failed",
                type: "validation",
                retryable: false
            },
            fixture.name
        );
        assert.deepEqual(svc.get(), before, `${fixture.name}: rejected input must not mutate config`);
        assert.deepEqual(changes, [], `${fixture.name}: rejected input must not publish config-changed`);
        const observable = JSON.stringify({ response, logs, changes });
        assert.equal(observable.includes(submittedAddress), false, `${fixture.name}: input must not be reflected`);
        assert.equal(
            observable.includes(credentialCanary),
            false,
            `${fixture.name}: credential canary must stay private`
        );
    }
});

test("admin-update-config accepts public HTTPS and private or loopback HTTP server addresses", async () => {
    const fixtures: Array<{ name: string; input: Record<string, unknown>; expected: string }> = [
        {
            name: "cleared address",
            input: { serverAddress: "" },
            expected: ""
        },
        {
            name: "public HTTPS",
            input: { serverAddress: "https://public.example.test:1234" },
            expected: "https://public.example.test:1234"
        },
        {
            name: "mixed-case public HTTPS",
            input: { serverAddress: "HtTpS://PUBLIC.example.test:1234" },
            expected: "HtTpS://PUBLIC.example.test:1234"
        },
        {
            name: "loopback HTTP",
            input: { serverAddress: "http://localhost:1234" },
            expected: "http://localhost:1234"
        },
        {
            name: "private HTTP with an upper-case scheme",
            input: { serverAddress: "HTTP://192.168.1.5:1234" },
            expected: "HTTP://192.168.1.5:1234"
        },
        {
            name: "IPv6 loopback HTTP",
            input: { serverAddress: "http://[::1]:1234" },
            expected: "http://[::1]:1234"
        },
        {
            name: "IPv6 unique-local HTTP",
            input: { serverAddress: "http://[fd12:3456::1]:1234" },
            expected: "http://[fd12:3456::1]:1234"
        },
        {
            name: "IPv4-mapped private HTTP",
            input: { serverAddress: "http://[::ffff:192.168.1.5]:1234" },
            expected: "http://[::ffff:192.168.1.5]:1234"
        }
    ];

    for (const fixture of fixtures) {
        const { svc, bus, byName } = setup({ serverAddress: "https://before.example.test" });
        const changes: string[][] = [];
        bus.on("config-changed", event => changes.push(event.map(change => change.key)));

        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(svc.get().serverAddress, fixture.expected, fixture.name);
        assert.equal((response.data as Record<string, unknown>).serverAddress, fixture.expected, fixture.name);
        assert.deepEqual(changes, [["serverAddress"]], `${fixture.name}: one authoritative change event`);
    }
});

