import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ZodError } from "zod";
import {
    buildAdminOperations as buildAdminOperationsWithRequiredHealth,
    buildTlsIssuanceOperations,
    createHelperReinjectCoordinator,
    createNetworkTransitionCoordinator,
    createTlsIssuanceCoordinator,
    type AdminOperationDeps
} from "../src/api/operations/adminOperations";
import type { HelperReinjectTargetsResult } from "../src/host-platform/HelperInjector";
import { executeOperation } from "../src/api/execute";
import { mountFastify } from "../src/api/fastifyAdapter";
import { OperationRegistry } from "../src/api/registry";
import { ConfigService, type ConfigEvents } from "../src/config/ConfigService";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { EventBus } from "../src/core/bus";
import type { HealthStatus } from "../src/core/lifecycle";
import { createConsoleLogger } from "../src/core/logger";
import { ADMIN_PATH_PREFIX } from "../src/api/socketAdapter";
import { toLegacyConfigResponse } from "../src/config/configCompatibility";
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

function configUpdateEvents(events: readonly CapturedAdminEvent[]): CapturedAdminEvent[] {
    const updates = events.filter(event => event.event === "config-update");
    assertConfigPublicationPairs(events, updates.length);
    return updates;
}

function assertConfigPublicationPairs(
    events: readonly CapturedAdminEvent[],
    expectedCommits: number,
    message?: string
): void {
    assert.equal(events.length, expectedCommits * 2, message);
    let previousRevision = 0;
    let generation: string | undefined;
    for (let index = 0; index < expectedCommits; index += 1) {
        const legacy = events[index * 2];
        const snapshot = events[index * 2 + 1];
        assert.equal(legacy?.event, "config-update", `commit ${index + 1} publishes the legacy view first`);
        assert.equal(snapshot?.event, "config-snapshot", `commit ${index + 1} publishes the canonical snapshot second`);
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

test("admin-update-config keeps its canonical response and emits validated legacy and canonical views", async () => {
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
    const legacyEvent = toLegacyConfigResponse(data);
    assert.equal(data["socketPort"], 7777, "the first-class response stays canonical");
    assert.equal(legacyEvent["socket_port"], 7777, "the shared socket event keeps legacy snake_case");
    assert.equal(Object.hasOwn(legacyEvent, "socketPort"), false);
    assertConfigPublicationPairs(emitted, 1);
    assert.deepEqual(configUpdateEvents(emitted), [{ event: "config-update", data: legacyEvent }]);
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
        { input: { server_address: "http://public.example.test" }, trusted: true },
        ctx,
        auth
    );
    assert.equal(rejected.status, 400);
    assert.deepEqual(rotations, [], "a rejected address never reaches devices");

    const saved = await executeOperation(
        operation,
        { input: { server_address: "https://next.example.test" }, trusted: true },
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

test("helper reinjection is strict, local-admin-only, and truthful when no helper exists", async () => {
    let effects = 0;
    const helperReinjection = createHelperReinjectCoordinator({
        helperInjector: {
            isAvailable: () => false,
            refresh: () => Promise.resolve(),
            reinject: async () => {
                effects += 1;
                return { injected: ["Messages"], skipped: [] };
            }
        }
    });
    const { byName, ops } = setup(undefined, { helperReinjection });
    const operation = byName("admin-reinject-helper");

    assert.equal(ops.length, 16, "the admin builder has every reviewed first-class operation");
    assert.ok(operation);
    assert.equal(operation.path, "/api/v1/admin/private-api/reinject");
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);

    assert.equal((await executeOperation(operation, { input: {}, credential: "pw" }, ctx, auth)).status, 403);
    assert.equal(
        (
            await executeOperation(
                operation,
                { input: { privatePath: "PRIVATE_HELPER_INPUT_CANARY" }, trusted: true },
                ctx,
                auth
            )
        ).status,
        400
    );
    assert.equal(effects, 0, "authorization and strict input validation run before helper work");

    assert.deepEqual(await executeOperation(operation, { input: {}, trusted: true }, ctx, auth), {
        status: 200,
        message: "Success",
        data: {
            success: false,
            injected: [],
            skipped: [],
            unavailable_reason: "trusted_helper_unavailable"
        }
    });
    assert.equal(effects, 0, "an unavailable build never asks the injector to relaunch apps");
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
    assert.equal(setup().ops.length, 16, "the existing broad admin builder count stays unchanged");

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
            data: { version: "2.0.0", uptimeMs: 5000 }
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
        tls_enabled: false,
        tls_mode: "custom",
        acme_email: "stale@example.test",
        tls_domain: "stale.example.test",
        acme_staging: false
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
    assert.deepEqual(order, ["config-update", "config-snapshot", "issue"]);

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
    assert.deepEqual(order, ["config-update", "config-snapshot", "issue", "status"]);
    assert.equal(store.getConfig().tlsEnabled, true);
    assert.equal(store.getConfig().tlsMode, "letsencrypt");
    assert.equal(store.getConfig().acmeEmail, "owner@example.test");
    assert.equal(store.getConfig().tlsDomain, "bb.example.test");
    assert.equal(store.getConfig().acmeStaging, true);
    assert.equal(store.getConfig().tlsCertPath, "/kept/custom-cert.pem");
    assert.equal(store.getConfig().tlsKeyPath, "/kept/custom-key.pem");
    for (const staleAlias of ["tls_enabled", "tls_mode", "acme_email", "tls_domain", "acme_staging"]) {
        assert.equal(
            (store.getConfig() as unknown as Record<string, unknown>)[staleAlias],
            undefined,
            `${staleAlias} is tombstoned so it cannot override the committed canonical value`
        );
    }
    assert.equal(emitted.length, 2);
    assert.equal(ConfigSnapshotResultSchema.safeParse(emitted[1]).success, true);
    assert.deepEqual(
        Object.fromEntries(
            Object.entries(emitted[0] as Record<string, unknown>).filter(([key]) =>
                ["tls_enabled", "tls_mode", "acme_email", "tls_domain", "acme_staging"].includes(key)
            )
        ),
        {
            tls_enabled: true,
            tls_mode: "letsencrypt",
            acme_email: "owner@example.test",
            tls_domain: "bb.example.test",
            acme_staging: true
        },
        "the compatibility event projects the canonical commit instead of stale passthrough aliases"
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

test("helper reinjection single-flights overlap and recovers after a fixed private failure", async () => {
    const first = deferred<HelperReinjectTargetsResult>();
    let calls = 0;
    const helperReinjection = createHelperReinjectCoordinator({
        helperInjector: {
            isAvailable: () => true,
            refresh: () => Promise.resolve(),
            reinject: (): Promise<HelperReinjectTargetsResult> => {
                calls += 1;
                if (calls === 1) return first.promise;
                if (calls === 2) {
                    throw new Error("PRIVATE_HELPER_PROCESS_CANARY /Users/alice/helper.dylib");
                }
                return Promise.resolve({ injected: ["FaceTime"], skipped: ["Messages"] });
            }
        }
    });
    const { byName } = setup(undefined, { helperReinjection });
    const operation = byName("admin-reinject-helper");

    const one = helperReinjection.reinject();
    const two = helperReinjection.reinject();
    assert.equal(one, two, "overlapping callers retain the exact same owned work");
    await Promise.resolve();
    assert.equal(calls, 1);
    first.resolve({ injected: ["Messages"], skipped: ["FaceTime"] });
    assert.deepEqual(await one, {
        success: true,
        injected: ["Messages"],
        skipped: ["FaceTime"],
        unavailable_reason: null
    });
    assert.deepEqual(await two, await one);

    const failed = await executeOperation(operation, { input: {}, trusted: true }, ctx, auth);
    assert.equal(failed.status, 503);
    assert.equal(failed.error?.type, "helper_reinject_failed");
    assert.equal(failed.error?.retryable, true);
    assert.equal(JSON.stringify(failed).includes("PRIVATE_HELPER_PROCESS_CANARY"), false);
    assert.equal(JSON.stringify(failed).includes("/Users/alice"), false);

    const recovered = await executeOperation(operation, { input: {}, trusted: true }, ctx, auth);
    assert.deepEqual(recovered.data, {
        success: true,
        injected: ["FaceTime"],
        skipped: ["Messages"],
        unavailable_reason: null
    });
    assert.equal(calls, 3, "a rejected owner is released so the next request can recover");
});

test("helper reinjection rejects malformed internal target sets without reflecting them", async () => {
    const helperReinjection = createHelperReinjectCoordinator({
        helperInjector: {
            isAvailable: () => true,
            reinject: async () => ({
                injected: ["Messages", "Messages", "PRIVATE_INTERNAL_TARGET_CANARY"],
                skipped: ["Messages"]
            })
        }
    } as never);
    const { byName } = setup(undefined, { helperReinjection });
    const response = await executeOperation(byName("admin-reinject-helper"), { input: {}, trusted: true }, ctx, auth);

    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(JSON.stringify(response).includes("PRIVATE_INTERNAL_TARGET_CANARY"), false);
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
    assertConfigPublicationPairs(emitted, 3, "save, OAuth, and clear each publish both config views");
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
    assert.equal(ACCEPTED_CONFIG_PATCH_KEYS.length, 100);
    for (const [name, input] of [
        ["current canonical", { socketPort: 4321 }],
        ["reviewed legacy alias", { socket_port: 4321 }],
        ["runtime-only canonical enable", { enableZrok: true }],
        ["runtime-only legacy enable", { enable_zrok: false }]
    ] as const) {
        assert.equal(operation.input.safeParse(input).success, true, name);
    }
    for (const [name, input] of [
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
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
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
    assert.deepEqual(r.data, { version: "2.0.0", uptimeMs: 5000 });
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
    assertConfigPublicationPairs(emitted, 1);
    assert.equal(JSON.stringify(emitted).includes("NEW_PRIVATE"), false);

    const subjectResponse = await executeOperation(
        setSubject,
        { input: { subject: "https://example.test/contact" }, trusted: true },
        ctx,
        auth
    );
    assert.deepEqual(subjectResponse.data, { success: true });
    assert.equal(store.getConfig().notifications.webpush.vapidSubject, "https://example.test/contact");
    assertConfigPublicationPairs(emitted, 1, "subject-only updates retain the no-commit behavior");

    const disabledResponse = await executeOperation(disable, { input: {}, trusted: true }, ctx, auth);
    assert.deepEqual(disabledResponse.data, { success: true });
    assert.equal(store.getConfig().notifications.webpush.enabled, false);
    assertConfigPublicationPairs(emitted, 2, "disable publishes both views of its config commit");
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
        disableZrok: async () => ({}),
        saveLanUrl: async () => ({}),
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
            disableZrok: async () => ({}),
            saveLanUrl: async () => ({}),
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
    const queued = coordinator.saveLanUrl().then(result => {
        queuedSettled = true;
        return result;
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
    assertConfigPublicationPairs(emitted, 1);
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
    assertConfigPublicationPairs(events, 1);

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

test("every coordinator config patch retires the conflicting legacy aliases it owns", async t => {
    const fixtures = [
        {
            name: "activate LAN",
            run: (coordinator: ReturnType<typeof createNetworkTransitionCoordinator>) => coordinator.activateLan(),
            expected: {
                server_address: "http://192.168.40.5:4321",
                proxy_service: "lan-url",
                tunnel_provider: "none",
                enable_zrok: undefined
            }
        },
        {
            name: "save LAN URL",
            run: (coordinator: ReturnType<typeof createNetworkTransitionCoordinator>) => coordinator.saveLanUrl(),
            expected: { server_address: "http://192.168.40.5:4321" }
        },
        {
            name: "disable Zrok",
            run: (coordinator: ReturnType<typeof createNetworkTransitionCoordinator>) => coordinator.disableZrok(),
            expected: { tunnel_provider: "none", enable_zrok: undefined }
        }
    ] as const;

    for (const fixture of fixtures) {
        await t.test(fixture.name, async () => {
            const store = new InMemoryConfigStore({
                socketPort: 4321,
                serverAddress: "https://canonical-before.example.test",
                proxyService: "Zrok",
                tunnelProvider: "zrok",
                enableZrok: true,
                server_address: "https://stale-server-alias.example.test",
                proxy_service: "stale-proxy-alias",
                tunnel_provider: "lan",
                enable_zrok: true
            });
            const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
            const coordinator = createNetworkTransitionCoordinator({
                configService: new ConfigService(store, new EventBus<ConfigEvents>(), silent),
                emit: (event, data) => emitted.push({ event, data }),
                getLanIpv4: () => "192.168.40.5",
                zrok: {
                    start: async () => undefined,
                    stop: async () => undefined,
                    isRunning: () => true,
                    currentUrl: () => "https://canonical-before.example.test",
                    isAvailable: () => true,
                    readinessStatus: () => "ready",
                    waitForReadiness: async () => ({ status: "ready" })
                }
            });

            await fixture.run(coordinator);

            assertConfigPublicationPairs(emitted, 1);
            const committed = store.getConfig() as Record<string, unknown>;
            for (const [alias, expected] of Object.entries(fixture.expected)) {
                assert.equal(committed[alias], undefined, `${alias} is retired in the same durable write`);
                assert.equal(emitted[0]?.data[alias], expected, `${alias} event reflects the canonical commit`);
            }
            if (Object.hasOwn(fixture.expected, "enable_zrok")) {
                assert.equal(committed.enableZrok, false, "the durable canonical Zrok setting is disabled");
                assert.equal(
                    Object.hasOwn(emitted[0]?.data ?? {}, "enable_zrok"),
                    false,
                    "the internal Zrok toggle stays absent from the sanitized compatibility event"
                );
            }
        });
    }
});

test("a compatibility event failure cannot turn a durable LAN commit into a partial failure", async () => {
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
    assert.equal(publicationAttempts, 2, "both committed config views are attempted independently");
    assert.equal(store.getConfig().serverAddress, "http://10.20.30.40:4321");
    assert.deepEqual(logs, ["network transition compatibility event publication failed"]);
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

test("admin-update-config maps legacy tutorial writes to authoritative setupState", async () => {
    const { svc, byName } = setup();

    for (const [tutorialIsDone, expectedState] of [
        [true, "complete"],
        [false, "required"]
    ] as const) {
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: { tutorial_is_done: tutorialIsDone }, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200);
        assert.equal(svc.get().setupState, expectedState);
        assert.equal(svc.get().tutorialIsDone, undefined);
        assert.equal((svc.get() as Record<string, unknown>).tutorial_is_done, undefined);
        assert.equal((response.data as Record<string, unknown>).configSchemaVersion, 1);
        assert.equal((response.data as Record<string, unknown>).setupState, expectedState);
        assert.equal((response.data as Record<string, unknown>).tutorial_is_done, tutorialIsDone);
    }
});

test("admin-update-config gives explicit setup state precedence independent of property order", async () => {
    const fixtures = [
        [{ tutorialIsDone: false, setup_state: "complete" }, "complete"],
        [{ setupState: "required", tutorial_is_done: true }, "required"]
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
        { setup_state: "done" },
        { tutorial_is_done: "true" },
        { config_schema_version: 2 },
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
        assert.deepEqual(emitted, [], "a rejected update must not publish config-update");
    }
});

test("admin-update-config rejects every own retired identity and Zrok spelling without side effects", async () => {
    const retiredKeys = [
        "computerId",
        "computer_id",
        "detectedImessage",
        "detected_imessage",
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name"
    ] as const;

    for (const key of retiredKeys) {
        const privateCanary = `PRIVATE_RETIRED_CONFIG_${key}_CANARY`;
        const validHistoricalValue =
            key === "zrokReserveTunnel" || key === "zrok_reserve_tunnel" ? true : privateCanary;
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
            assert.deepEqual(emitted, [], `${fixture}: no config-update event is published`);
        }
    }
});

test("admin-update-config preserves Cloudflare DDNS zone compatibility and rejects malformed winners", async () => {
    const canonicalZone = "  Canonical.Example.TEST.  ";
    const legacyZone = "  Legacy.Example.TEST.  ";
    const collision = setup({
        cloudflareDdnsZone: canonicalZone,
        cloudflare_ddns_zone: legacyZone
    });
    const projectedResponse = await executeOperation(
        collision.byName("admin-update-config"),
        {
            input: { autoCaffeinate: true },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(projectedResponse.status, 200);
    const projectedData = projectedResponse.data as Record<string, unknown>;
    assert.equal(projectedData.cloudflareDdnsZone, canonicalZone, "the canonical response remains exact");
    assert.equal(projectedData.cloudflare_ddns_zone, legacyZone, "the old alias remains independently visible");
    assertConfigPublicationPairs(collision.emitted, 1, "the unrelated accepted write publishes both config views");
    const projectedLegacyEvent = collision.emitted[0]?.data as Record<string, unknown>;
    assert.equal(
        projectedLegacyEvent.cloudflare_ddns_zone,
        legacyZone,
        "an explicit response alias wins the legacy projection independent of source order"
    );
    assert.equal(Object.hasOwn(projectedLegacyEvent, "cloudflareDdnsZone"), false);
    assert.deepEqual(configUpdateEvents(collision.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(projectedData) }
    ]);

    const malformedLoser = setup({ cloudflareDdnsZone: "before.example.test" });
    const aliasWinner = "  Alias-Winner.Example.TEST.  ";
    const acceptedResponse = await executeOperation(
        malformedLoser.byName("admin-update-config"),
        {
            input: {
                cloudflareDdnsZone: { marker: "earlier-malformed-loser" },
                cloudflare_ddns_zone: aliasWinner
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(
        acceptedResponse.status,
        200,
        "the generic request boundary keeps its established earlier-malformed-loser behavior"
    );
    assert.equal(malformedLoser.svc.get().cloudflareDdnsZone, aliasWinner, "the later valid alias wins exactly");
    assert.equal(
        Object.hasOwn(malformedLoser.svc.get(), "cloudflare_ddns_zone"),
        false,
        "the accepted alias write retires its persisted spelling"
    );
    const acceptedData = acceptedResponse.data as Record<string, unknown>;
    assert.equal(acceptedData.cloudflareDdnsZone, aliasWinner);
    assert.equal(Object.hasOwn(acceptedData, "cloudflare_ddns_zone"), false);
    assert.deepEqual(configUpdateEvents(malformedLoser.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(acceptedData) }
    ]);
    assert.equal(
        (malformedLoser.emitted[0]?.data as Record<string, unknown>).cloudflare_ddns_zone,
        aliasWinner,
        "the confirmation uses the fixed legacy spelling"
    );

    const privateCanary = "ADMIN_CLOUDFLARE_DDNS_ZONE_REJECTION_CANARY";
    const tokenCanary = "ADMIN_CLOUDFLARE_DDNS_ZONE_TOKEN_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-cloudflare-ddns-zone-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        cloudflareDdnsZone: "before.example.test",
        cloudflareDdnsApiToken: "before-token"
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                cloudflareDdnsZone: "accepted-loser.example.test",
                cloudflare_ddns_zone: { marker: privateCanary },
                cloudflareDdnsApiToken: tokenCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed alias remains the effective winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().cloudflareDdnsApiToken, "before-token", "the Cloudflare token remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed zone is not reflected");
    assert.equal(observable.includes(tokenCanary), false, "the mixed token is not reflected");
});

test("admin-update-config preserves RCS discovery cadence and generic last-spelling validation", async () => {
    const accepted = setup({
        rcsDiscoveryMinutes: 5,
        rcs_discovery_minutes: 9
    });
    const acceptedChanges: unknown[] = [];
    accepted.bus.on("config-changed", changes => acceptedChanges.push(changes));
    const unboundedCadence = Number.MAX_VALUE;
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: {
                rcsDiscoveryMinutes: 0,
                rcs_discovery_minutes: unboundedCadence
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(
        acceptedResponse.status,
        200,
        "the generic boundary keeps its established earlier-malformed-loser behavior"
    );
    assert.equal(
        accepted.svc.get().rcsDiscoveryMinutes,
        unboundedCadence,
        "the later valid alias wins without an invented upper bound"
    );
    assert.equal(
        Object.hasOwn(accepted.svc.get(), "rcs_discovery_minutes"),
        false,
        "the accepted write retires the persisted alias"
    );
    const acceptedData = acceptedResponse.data as Record<string, unknown>;
    assert.equal(acceptedData.rcsDiscoveryMinutes, unboundedCadence, "the response remains canonical");
    assert.equal(Object.hasOwn(acceptedData, "rcs_discovery_minutes"), false);
    assert.equal(acceptedChanges.length, 1, "the commit publishes one canonical config event");
    assert.deepEqual(
        (acceptedChanges[0] as Array<{ key: string }>).map(change => change.key).sort(),
        ["rcsDiscoveryMinutes", "rcs_discovery_minutes"],
        "the event covers only the canonical change and alias deletion"
    );
    assertConfigPublicationPairs(accepted.emitted, 1, "the commit publishes both config views");
    assert.equal(accepted.emitted[0]?.event, "config-update");
    assert.equal(
        (accepted.emitted[0]?.data as Record<string, unknown>).rcs_discovery_minutes,
        unboundedCadence,
        "the compatibility event uses the fixed legacy spelling"
    );
    assert.equal(Object.hasOwn(accepted.emitted[0]?.data as Record<string, unknown>, "rcsDiscoveryMinutes"), false);
    assert.deepEqual(configUpdateEvents(accepted.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(acceptedData) }
    ]);

    const privateCanary = "ADMIN_RCS_DISCOVERY_REJECTION_CANARY";
    const passwordCanary = "ADMIN_RCS_DISCOVERY_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-rcs-discovery-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        rcsDiscoveryMinutes: 5,
        rcs_discovery_minutes: 9
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                rcs_discovery_minutes: 1,
                rcsDiscoveryMinutes: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed canonical spelling remains the winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the mixed password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed cadence is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
});

test("admin-update-config canonicalizes the RCS reconcile flag and rejects malformed effective winners", async () => {
    const accepted = setup({
        rcsReconcileEnabled: false,
        rcs_reconcile_enabled: true
    });
    const acceptedChanges: unknown[] = [];
    accepted.bus.on("config-changed", changes => acceptedChanges.push(changes));
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: {
                rcsReconcileEnabled: "earlier-malformed-loser",
                rcs_reconcile_enabled: true
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(
        acceptedResponse.status,
        200,
        "the generic boundary keeps its established earlier-malformed-loser behavior"
    );
    assert.equal(accepted.svc.get().rcsReconcileEnabled, true, "the later valid alias wins exactly");
    assert.equal(
        Object.hasOwn(accepted.svc.get(), "rcs_reconcile_enabled"),
        false,
        "the accepted alias write retires its persisted spelling"
    );
    const acceptedData = acceptedResponse.data as Record<string, unknown>;
    assert.equal(acceptedData.rcsReconcileEnabled, true, "the response remains canonical");
    assert.equal(Object.hasOwn(acceptedData, "rcs_reconcile_enabled"), false);
    assert.equal(acceptedChanges.length, 1, "the commit publishes one canonical config event");
    assert.deepEqual(
        (acceptedChanges[0] as Array<{ key: string }>).map(change => change.key).sort(),
        ["rcsReconcileEnabled", "rcs_reconcile_enabled"],
        "the event covers only the canonical change and alias deletion"
    );
    assertConfigPublicationPairs(accepted.emitted, 1, "the commit publishes both config views");
    assert.equal(accepted.emitted[0]?.event, "config-update");
    assert.equal(
        (accepted.emitted[0]?.data as Record<string, unknown>).rcs_reconcile_enabled,
        true,
        "the compatibility event uses the fixed legacy spelling"
    );
    assert.equal(Object.hasOwn(accepted.emitted[0]?.data as Record<string, unknown>, "rcsReconcileEnabled"), false);
    assert.deepEqual(configUpdateEvents(accepted.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(acceptedData) }
    ]);

    const privateCanary = "ADMIN_RCS_RECONCILE_REJECTION_CANARY";
    const passwordCanary = "ADMIN_RCS_RECONCILE_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-rcs-reconcile-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        rcsReconcileEnabled: false,
        rcs_reconcile_enabled: true
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                rcs_reconcile_enabled: true,
                rcsReconcileEnabled: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed canonical spelling remains the winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the mixed password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed flag is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
});

test("admin-update-config canonicalizes auto_start without promoting its method and rejects malformed winners", async () => {
    const acceptedLoserCanary = "ADMIN_AUTO_START_ACCEPTED_LOSER_CANARY";
    const accepted = setup({
        autoStart: false,
        autoStartMethod: "unset",
        auto_start: true
    });
    const acceptedChanges: unknown[] = [];
    accepted.bus.on("config-changed", changes => acceptedChanges.push(changes));
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: {
                autoStart: { marker: acceptedLoserCanary },
                auto_start: true
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(acceptedResponse.status, 200, "the established earlier-malformed-loser behavior remains");
    assert.equal(accepted.svc.get().autoStart, true, "the later valid alias becomes the canonical toggle");
    assert.equal(accepted.svc.get().autoStartMethod, "unset", "the existing method remains authoritative");
    assert.equal(Object.hasOwn(accepted.svc.get(), "auto_start"), false, "the alias is retired");
    const acceptedData = acceptedResponse.data as Record<string, unknown>;
    assert.equal(acceptedData.autoStart, true, "the response remains canonical");
    assert.equal(acceptedData.autoStartMethod, "unset", "the response reports the unchanged method");
    assert.equal(Object.hasOwn(acceptedData, "auto_start"), false);
    assert.equal(acceptedChanges.length, 1, "the commit publishes one canonical config event");
    assert.deepEqual(
        (acceptedChanges[0] as Array<{ key: string }>).map(change => change.key).sort(),
        ["autoStart", "auto_start"],
        "the event covers only the canonical change and alias deletion"
    );
    assertConfigPublicationPairs(accepted.emitted, 1, "the commit publishes both config views");
    assert.equal(accepted.emitted[0]?.event, "config-update");
    assert.equal(
        (accepted.emitted[0]?.data as Record<string, unknown>).auto_start,
        true,
        "the compatibility event uses the fixed legacy spelling"
    );
    assert.equal(Object.hasOwn(accepted.emitted[0]?.data as Record<string, unknown>, "autoStart"), false);
    assert.deepEqual(configUpdateEvents(accepted.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(acceptedData) }
    ]);
    assert.equal(
        JSON.stringify({ response: acceptedResponse, stored: accepted.svc.get(), emitted: accepted.emitted }).includes(
            acceptedLoserCanary
        ),
        false,
        "the discarded malformed loser is not reflected"
    );

    const privateCanary = "ADMIN_AUTO_START_REJECTION_CANARY";
    const passwordCanary = "ADMIN_AUTO_START_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-auto-start-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        autoStart: false,
        autoStartMethod: "unset",
        auto_start: true
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                auto_start: true,
                autoStart: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed canonical spelling remains the winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the mixed password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed flag is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
});

test("admin-update-config allows FaceTime Private API disablement but rejects re-enablement and malformed winners", async () => {
    for (const input of [{ enableFtPrivateApi: true }, { enable_ft_private_api: true }]) {
        const rejectedEnable = setup({ enableFtPrivateApi: false, enable_ft_private_api: false });
        const before = structuredClone(rejectedEnable.svc.get());
        const response = await executeOperation(
            rejectedEnable.byName("admin-update-config"),
            { input, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(response.status, 400);
        assert.deepEqual(rejectedEnable.svc.get(), before);
        assert.deepEqual(rejectedEnable.emitted, []);
    }

    const aliasLast = setup({
        enableFtPrivateApi: true,
        enable_ft_private_api: true
    });
    const aliasLastChanges: unknown[] = [];
    aliasLast.bus.on("config-changed", changes => aliasLastChanges.push(changes));
    const aliasLastResponse = await executeOperation(
        aliasLast.byName("admin-update-config"),
        {
            input: {
                enableFtPrivateApi: false,
                enable_ft_private_api: false
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(aliasLastResponse.status, 200, "the later snake spelling remains effective");
    assert.equal(aliasLast.svc.get().enableFtPrivateApi, false, "the alias is canonicalized before commit");
    assert.equal(Object.hasOwn(aliasLast.svc.get(), "enable_ft_private_api"), false, "the alias is retired");
    const aliasLastData = aliasLastResponse.data as Record<string, unknown>;
    assert.equal(aliasLastData.enableFtPrivateApi, false, "the response reports canonical runtime state");
    assert.equal(Object.hasOwn(aliasLastData, "enable_ft_private_api"), false);
    assert.deepEqual(
        (aliasLastChanges[0] as Array<{ key: string }>).map(change => change.key).sort(),
        ["enableFtPrivateApi", "enable_ft_private_api"],
        "one event covers canonical disablement and alias retirement"
    );
    assert.deepEqual(configUpdateEvents(aliasLast.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(aliasLastData) }
    ]);
    assert.equal(
        (aliasLast.emitted[0]?.data as Record<string, unknown>).enable_ft_private_api,
        false,
        "the compatibility event projects the committed canonical value"
    );

    const canonicalLast = setup({
        enableFtPrivateApi: true,
        enable_ft_private_api: true
    });
    const canonicalLastResponse = await executeOperation(
        canonicalLast.byName("admin-update-config"),
        {
            input: {
                enable_ft_private_api: false,
                enableFtPrivateApi: false
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(canonicalLastResponse.status, 200, "the later canonical spelling remains effective");
    assert.equal(canonicalLast.svc.get().enableFtPrivateApi, false);
    assert.equal(Object.hasOwn(canonicalLast.svc.get(), "enable_ft_private_api"), false);

    const loserCanary = "ADMIN_FT_PRIVATE_API_ACCEPTED_LOSER_CANARY";
    const malformedLoser = setup({
        enableFtPrivateApi: false,
        enable_ft_private_api: false
    });
    const malformedLoserResponse = await executeOperation(
        malformedLoser.byName("admin-update-config"),
        {
            input: {
                enableFtPrivateApi: { marker: loserCanary },
                enable_ft_private_api: false
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(malformedLoserResponse.status, 200, "the established earlier-malformed-loser gap remains unchanged");
    assert.equal(malformedLoser.svc.get().enableFtPrivateApi, false, "the later valid alias wins exactly");
    assert.equal(Object.hasOwn(malformedLoser.svc.get(), "enable_ft_private_api"), false);
    assert.equal(
        JSON.stringify({
            response: malformedLoserResponse,
            stored: malformedLoser.svc.get(),
            emitted: malformedLoser.emitted
        }).includes(loserCanary),
        false,
        "the discarded malformed loser is not reflected"
    );

    const privateCanary = "ADMIN_FT_PRIVATE_API_REJECTION_CANARY";
    const passwordCanary = "ADMIN_FT_PRIVATE_API_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-ft-private-api-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        enableFtPrivateApi: false,
        enable_ft_private_api: true
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                enable_ft_private_api: false,
                enableFtPrivateApi: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed canonical spelling is the effective winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch remains atomic");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the mixed password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed flag is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
});

test("admin-update-config allows Messages Private API disablement but rejects re-enablement and malformed winners", async () => {
    for (const input of [{ enablePrivateApi: true }, { enable_private_api: true }]) {
        const rejectedEnable = setup({ enablePrivateApi: false, enable_private_api: false });
        const before = structuredClone(rejectedEnable.svc.get());
        const response = await executeOperation(
            rejectedEnable.byName("admin-update-config"),
            { input, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(response.status, 400);
        assert.deepEqual(rejectedEnable.svc.get(), before);
        assert.deepEqual(rejectedEnable.emitted, []);
    }

    const aliasLast = setup({
        enablePrivateApi: true,
        enable_private_api: true
    });
    const aliasLastChanges: unknown[] = [];
    aliasLast.bus.on("config-changed", changes => aliasLastChanges.push(changes));
    const aliasLastResponse = await executeOperation(
        aliasLast.byName("admin-update-config"),
        {
            input: {
                enablePrivateApi: false,
                enable_private_api: false
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(aliasLastResponse.status, 200, "the later snake spelling remains effective");
    assert.equal(aliasLast.svc.get().enablePrivateApi, false, "the alias is canonicalized before commit");
    assert.equal(Object.hasOwn(aliasLast.svc.get(), "enable_private_api"), false, "the alias is retired");
    const aliasLastData = aliasLastResponse.data as Record<string, unknown>;
    assert.equal(aliasLastData.enablePrivateApi, false, "the response reports canonical runtime state");
    assert.equal(Object.hasOwn(aliasLastData, "enable_private_api"), false);
    assert.deepEqual(
        (aliasLastChanges[0] as Array<{ key: string }>).map(change => change.key).sort(),
        ["enablePrivateApi", "enable_private_api"],
        "one event covers canonical disablement and alias retirement"
    );
    assert.deepEqual(configUpdateEvents(aliasLast.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(aliasLastData) }
    ]);
    assert.equal(
        (aliasLast.emitted[0]?.data as Record<string, unknown>).enable_private_api,
        false,
        "the compatibility event projects the committed canonical value"
    );

    const canonicalLast = setup({
        enablePrivateApi: true,
        enable_private_api: true
    });
    const canonicalLastResponse = await executeOperation(
        canonicalLast.byName("admin-update-config"),
        {
            input: {
                enable_private_api: false,
                enablePrivateApi: false
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(canonicalLastResponse.status, 200, "the later canonical spelling remains effective");
    assert.equal(canonicalLast.svc.get().enablePrivateApi, false);
    assert.equal(Object.hasOwn(canonicalLast.svc.get(), "enable_private_api"), false);

    const loserCanary = "ADMIN_MESSAGES_PRIVATE_API_ACCEPTED_LOSER_CANARY";
    const malformedLoser = setup({
        enablePrivateApi: false,
        enable_private_api: false
    });
    const malformedLoserResponse = await executeOperation(
        malformedLoser.byName("admin-update-config"),
        {
            input: {
                enablePrivateApi: { marker: loserCanary },
                enable_private_api: false
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(malformedLoserResponse.status, 200, "the established earlier-malformed-loser gap remains unchanged");
    assert.equal(malformedLoser.svc.get().enablePrivateApi, false, "the later valid alias wins exactly");
    assert.equal(Object.hasOwn(malformedLoser.svc.get(), "enable_private_api"), false);
    assert.equal(
        JSON.stringify({
            response: malformedLoserResponse,
            stored: malformedLoser.svc.get(),
            emitted: malformedLoser.emitted
        }).includes(loserCanary),
        false,
        "the discarded malformed loser is not reflected"
    );

    const privateCanary = "ADMIN_MESSAGES_PRIVATE_API_REJECTION_CANARY";
    const passwordCanary = "ADMIN_MESSAGES_PRIVATE_API_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-messages-private-api-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        enablePrivateApi: false,
        enable_private_api: true
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                enable_private_api: false,
                enablePrivateApi: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed canonical spelling is the effective winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch remains atomic");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the mixed password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed flag is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
});

test("admin-update-config canonicalizes auto_start_method with shipped coercion and fixed output", async () => {
    const accepted = setup({
        autoStartMethod: "unset",
        auto_start_method: "none"
    });
    const acceptedChanges: unknown[] = [];
    accepted.bus.on("config-changed", changes => acceptedChanges.push(changes));
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: {
                autoStartMethod: "none",
                auto_start_method: "launch-agent"
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(acceptedResponse.status, 200, "the later legacy alias remains the effective spelling");
    assert.equal(accepted.svc.get().autoStartMethod, "login-item", "launch-agent keeps its canonical migration");
    assert.equal(Object.hasOwn(accepted.svc.get(), "auto_start_method"), false, "the alias is retired");
    const acceptedData = acceptedResponse.data as Record<string, unknown>;
    assert.equal(acceptedData.autoStartMethod, "login-item");
    assert.equal(Object.hasOwn(acceptedData, "auto_start_method"), false);
    assert.deepEqual(
        (acceptedChanges[0] as Array<{ key: string }>).map(change => change.key).sort(),
        ["autoStartMethod", "auto_start_method"],
        "one event covers the canonical method and alias deletion"
    );
    assert.deepEqual(configUpdateEvents(accepted.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(acceptedData) }
    ]);
    assert.equal(
        (accepted.emitted[0]?.data as Record<string, unknown>).auto_start_method,
        "login-item",
        "legacy projection reports the effective canonical method after retirement"
    );

    const canary = "ADMIN_AUTO_START_METHOD_FAIL_SAFE_CANARY";
    const failSafe = setup({ autoStartMethod: "login-item", auto_start_method: "launch-agent" });
    const failSafeChanges: unknown[] = [];
    failSafe.bus.on("config-changed", changes => failSafeChanges.push(changes));
    const failSafeResponse = await executeOperation(
        failSafe.byName("admin-update-config"),
        {
            input: { auto_start_method: { marker: canary } },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(failSafeResponse.status, 200, "generic unknown values retain canonical fail-safe coercion");
    assert.equal(failSafe.svc.get().autoStartMethod, "unset", "unknown effective method disables auto-start");
    assert.equal(Object.hasOwn(failSafe.svc.get(), "auto_start_method"), false, "the alias is retired");
    assert.deepEqual((failSafeChanges[0] as Array<{ key: string }>).map(change => change.key).sort(), [
        "autoStartMethod",
        "auto_start_method"
    ]);
    assert.equal(
        JSON.stringify({ response: failSafeResponse, stored: failSafe.svc.get(), emitted: failSafe.emitted }).includes(
            canary
        ),
        false,
        "the discarded unknown value is not reflected"
    );

    const canonicalLast = setup({ autoStartMethod: "unset", auto_start_method: "none" });
    const canonicalLastResponse = await executeOperation(
        canonicalLast.byName("admin-update-config"),
        {
            input: { auto_start_method: "none", autoStartMethod: "login-item" },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(canonicalLastResponse.status, 200);
    assert.equal(canonicalLast.svc.get().autoStartMethod, "login-item", "later canonical spelling still wins");
    assert.equal(Object.hasOwn(canonicalLast.svc.get(), "auto_start_method"), false);
});

test("admin-update-config canonicalizes encryption and rejects malformed effective winners without reflection", async () => {
    const acceptedLoserCanary = "ADMIN_ENCRYPT_COMS_ACCEPTED_LOSER_CANARY";
    const accepted = setup({
        encryptComs: false,
        encrypt_coms: true
    });
    const acceptedChanges: unknown[] = [];
    accepted.bus.on("config-changed", changes => acceptedChanges.push(changes));
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: {
                encryptComs: { marker: acceptedLoserCanary },
                encrypt_coms: true
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );

    assert.equal(
        acceptedResponse.status,
        200,
        "the generic boundary keeps its established earlier-malformed-loser behavior"
    );
    assert.equal(accepted.svc.get().encryptComs, true, "the later valid alias enables encryption exactly");
    assert.equal(
        Object.hasOwn(accepted.svc.get(), "encrypt_coms"),
        false,
        "the accepted alias write retires its persisted spelling"
    );
    const acceptedData = acceptedResponse.data as Record<string, unknown>;
    assert.equal(acceptedData.encryptComs, true, "the response remains canonical");
    assert.equal(Object.hasOwn(acceptedData, "encrypt_coms"), false);
    assert.equal(acceptedChanges.length, 1, "the commit publishes one canonical config event");
    assert.deepEqual(
        (acceptedChanges[0] as Array<{ key: string }>).map(change => change.key).sort(),
        ["encryptComs", "encrypt_coms"],
        "the event covers only the canonical change and alias deletion"
    );
    assertConfigPublicationPairs(accepted.emitted, 1, "the commit publishes both config views");
    assert.equal(accepted.emitted[0]?.event, "config-update");
    assert.equal(
        (accepted.emitted[0]?.data as Record<string, unknown>).encrypt_coms,
        true,
        "the compatibility event uses the fixed legacy spelling"
    );
    assert.equal(Object.hasOwn(accepted.emitted[0]?.data as Record<string, unknown>, "encryptComs"), false);
    assert.deepEqual(configUpdateEvents(accepted.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(acceptedData) }
    ]);
    assert.equal(
        JSON.stringify({ response: acceptedResponse, stored: accepted.svc.get(), emitted: accepted.emitted }).includes(
            acceptedLoserCanary
        ),
        false,
        "the discarded malformed loser is not reflected"
    );

    const privateCanary = "ADMIN_ENCRYPT_COMS_REJECTION_CANARY";
    const passwordCanary = "ADMIN_ENCRYPT_COMS_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-encrypt-coms-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        encryptComs: false,
        encrypt_coms: true
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                encrypt_coms: true,
                encryptComs: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed canonical spelling remains the winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the mixed password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed flag is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the mixed password is not reflected");
});

test("admin-update-config preserves message-backup retain-snapshot compatibility and rejects malformed winners", async () => {
    const valid = setup({
        messageBackupRetainSnapshots: 7,
        message_backup_retain_snapshots: 9
    });
    const validResponse = await executeOperation(
        valid.byName("admin-update-config"),
        {
            input: { message_backup_retain_snapshots: 11 },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(validResponse.status, 200, "a valid snake-case write succeeds");
    assert.equal(valid.svc.get().messageBackupRetainSnapshots, 11, "the write commits the canonical value");
    assert.equal(
        Object.hasOwn(valid.svc.get(), "message_backup_retain_snapshots"),
        false,
        "the committed write retires the alias"
    );
    const validData = validResponse.data as Record<string, unknown>;
    assert.equal(validData.messageBackupRetainSnapshots, 11, "the response remains canonical");
    assert.equal(Object.hasOwn(validData, "message_backup_retain_snapshots"), false);
    assertConfigPublicationPairs(valid.emitted, 1, "the commit publishes both config views");
    assert.equal(valid.emitted[0]?.event, "config-update");
    const validLegacyEvent = valid.emitted[0]?.data as Record<string, unknown>;
    assert.equal(validLegacyEvent.message_backup_retain_snapshots, 11, "the event keeps the fixed legacy key");
    assert.equal(Object.hasOwn(validLegacyEvent, "messageBackupRetainSnapshots"), false);
    assert.deepEqual(configUpdateEvents(valid.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(validData) }
    ]);

    const malformedLoser = setup({ messageBackupRetainSnapshots: 7 });
    const malformedLoserResponse = await executeOperation(
        malformedLoser.byName("admin-update-config"),
        {
            input: {
                messageBackupRetainSnapshots: 0,
                message_backup_retain_snapshots: 13
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(
        malformedLoserResponse.status,
        200,
        "the generic boundary keeps its established earlier-malformed-loser gap"
    );
    assert.equal(malformedLoser.svc.get().messageBackupRetainSnapshots, 13, "the later valid alias wins");
    assertConfigPublicationPairs(malformedLoser.emitted, 1, "the accepted effective value publishes both config views");
    assert.equal((malformedLoser.emitted[0]?.data as Record<string, unknown>).message_backup_retain_snapshots, 13);

    const privateCanary = "ADMIN_MESSAGE_BACKUP_RETAIN_SNAPSHOTS_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_MESSAGE_BACKUP_RETAIN_SNAPSHOTS_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-message-backup-retain-snapshots-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        messageBackupRetainSnapshots: 7,
        message_backup_retain_snapshots: 9
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                messageBackupRetainSnapshots: 11,
                message_backup_retain_snapshots: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed alias remains the effective winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed value is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the password is not reflected");
});

test("admin-update-config preserves message-backup destination-type compatibility and rejects malformed winners", async () => {
    const valid = setup({
        messageBackupDestinationType: "folder",
        message_backup_destination_type: "folder"
    });
    const validResponse = await executeOperation(
        valid.byName("admin-update-config"),
        {
            input: { message_backup_destination_type: "smb" },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(validResponse.status, 200, "a valid snake-case write succeeds");
    assert.equal(valid.svc.get().messageBackupDestinationType, "smb", "the write commits the canonical value");
    assert.equal(
        Object.hasOwn(valid.svc.get(), "message_backup_destination_type"),
        false,
        "the committed write retires the alias"
    );
    const validData = validResponse.data as Record<string, unknown>;
    assert.equal(validData.messageBackupDestinationType, "smb", "the response remains canonical");
    assert.equal(Object.hasOwn(validData, "message_backup_destination_type"), false);
    assertConfigPublicationPairs(valid.emitted, 1, "the commit publishes both config views");
    assert.equal(valid.emitted[0]?.event, "config-update");
    const validLegacyEvent = valid.emitted[0]?.data as Record<string, unknown>;
    assert.equal(validLegacyEvent.message_backup_destination_type, "smb", "the event keeps the fixed legacy key");
    assert.equal(Object.hasOwn(validLegacyEvent, "messageBackupDestinationType"), false);
    assert.deepEqual(configUpdateEvents(valid.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(validData) }
    ]);

    const malformedLoser = setup({ messageBackupDestinationType: "folder" });
    const malformedLoserResponse = await executeOperation(
        malformedLoser.byName("admin-update-config"),
        {
            input: {
                messageBackupDestinationType: "ftp",
                message_backup_destination_type: "smb"
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(
        malformedLoserResponse.status,
        200,
        "the generic boundary keeps its established earlier-malformed-loser gap"
    );
    assert.equal(malformedLoser.svc.get().messageBackupDestinationType, "smb", "the later valid alias wins");
    assertConfigPublicationPairs(malformedLoser.emitted, 1, "the accepted effective value publishes both config views");
    assert.equal((malformedLoser.emitted[0]?.data as Record<string, unknown>).message_backup_destination_type, "smb");

    const privateCanary = "ADMIN_MESSAGE_BACKUP_DESTINATION_TYPE_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_MESSAGE_BACKUP_DESTINATION_TYPE_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-message-backup-destination-type-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        messageBackupDestinationType: "folder",
        message_backup_destination_type: "smb"
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                messageBackupDestinationType: "folder",
                message_backup_destination_type: { marker: privateCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed alias remains the effective winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateCanary), false, "the malformed value is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the password is not reflected");
});

test("admin-update-config preserves message-backup folder-path compatibility and rejects malformed winners", async () => {
    const valid = setup({
        messageBackupFolderPath: "/Volumes/Canonical Backups",
        message_backup_folder_path: "/Volumes/Legacy Backups"
    });
    const updatedPath = "/Volumes/Current Backups";
    const validResponse = await executeOperation(
        valid.byName("admin-update-config"),
        {
            input: { message_backup_folder_path: updatedPath },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(validResponse.status, 200, "a valid snake-case write succeeds");
    assert.equal(valid.svc.get().messageBackupFolderPath, updatedPath, "the write commits the canonical value");
    assert.equal(
        Object.hasOwn(valid.svc.get(), "message_backup_folder_path"),
        false,
        "the committed write retires the alias"
    );
    const validData = validResponse.data as Record<string, unknown>;
    assert.equal(validData.messageBackupFolderPath, updatedPath, "the response remains canonical");
    assert.equal(Object.hasOwn(validData, "message_backup_folder_path"), false);
    assertConfigPublicationPairs(valid.emitted, 1, "the commit publishes both config views");
    assert.equal(valid.emitted[0]?.event, "config-update");
    const validLegacyEvent = valid.emitted[0]?.data as Record<string, unknown>;
    assert.equal(validLegacyEvent.message_backup_folder_path, updatedPath, "the event keeps the fixed legacy key");
    assert.equal(Object.hasOwn(validLegacyEvent, "messageBackupFolderPath"), false);
    assert.deepEqual(configUpdateEvents(valid.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(validData) }
    ]);

    const malformedLoser = setup({ messageBackupFolderPath: "/Volumes/Before" });
    const winningAliasPath = "/Volumes/Alias Winner";
    const malformedLoserResponse = await executeOperation(
        malformedLoser.byName("admin-update-config"),
        {
            input: {
                messageBackupFolderPath: { path: 42 },
                message_backup_folder_path: winningAliasPath
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(
        malformedLoserResponse.status,
        200,
        "the generic boundary keeps its established earlier-malformed-loser gap"
    );
    assert.equal(malformedLoser.svc.get().messageBackupFolderPath, winningAliasPath, "the later valid alias wins");
    assertConfigPublicationPairs(malformedLoser.emitted, 1, "the accepted effective value publishes both config views");
    assert.equal(
        (malformedLoser.emitted[0]?.data as Record<string, unknown>).message_backup_folder_path,
        winningAliasPath
    );
    const privatePathCanary = "/Users/private/ADMIN_MESSAGE_BACKUP_FOLDER_PATH_REJECTION_CANARY";
    const passwordCanary = "ADMIN_MESSAGE_BACKUP_FOLDER_PATH_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-message-backup-folder-path-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        messageBackupFolderPath: "/Volumes/Canonical Backups",
        message_backup_folder_path: "/Volumes/Legacy Backups"
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                messageBackupFolderPath: "/Volumes/Accepted Loser",
                message_backup_folder_path: { path: privatePathCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed alias remains the effective winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privatePathCanary), false, "the malformed private path is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the password is not reflected");
});

test("admin-update-config preserves message-backup enabled compatibility and rejects malformed winners", async () => {
    const valid = setup({
        messageBackupEnabled: false,
        message_backup_enabled: false
    });
    const validResponse = await executeOperation(
        valid.byName("admin-update-config"),
        {
            input: { message_backup_enabled: true },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(validResponse.status, 200, "a valid snake-case write succeeds");
    assert.equal(valid.svc.get().messageBackupEnabled, true, "the write commits the canonical value");
    assert.equal(
        Object.hasOwn(valid.svc.get(), "message_backup_enabled"),
        false,
        "the committed write retires the alias"
    );
    const validData = validResponse.data as Record<string, unknown>;
    assert.equal(validData.messageBackupEnabled, true, "the response remains canonical");
    assert.equal(Object.hasOwn(validData, "message_backup_enabled"), false);
    assertConfigPublicationPairs(valid.emitted, 1, "the commit publishes both config views");
    assert.equal(valid.emitted[0]?.event, "config-update");
    const validLegacyEvent = valid.emitted[0]?.data as Record<string, unknown>;
    assert.equal(validLegacyEvent.message_backup_enabled, true, "the event keeps the fixed legacy key");
    assert.equal(Object.hasOwn(validLegacyEvent, "messageBackupEnabled"), false);
    assert.deepEqual(configUpdateEvents(valid.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(validData) }
    ]);

    const orderFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        expected: boolean;
    }> = [
        {
            name: "later alias wins",
            input: { messageBackupEnabled: true, message_backup_enabled: false },
            expected: false
        },
        {
            name: "later canonical wins",
            input: { message_backup_enabled: false, messageBackupEnabled: true },
            expected: true
        }
    ];
    for (const fixture of orderFixtures) {
        const ordered = setup({ messageBackupEnabled: !fixture.expected, message_backup_enabled: !fixture.expected });
        const response = await executeOperation(
            ordered.byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );
        assert.equal(response.status, 200, fixture.name);
        assert.equal(ordered.svc.get().messageBackupEnabled, fixture.expected, `${fixture.name}: canonical winner`);
        assert.equal(
            Object.hasOwn(ordered.svc.get(), "message_backup_enabled"),
            false,
            `${fixture.name}: alias retired`
        );
        assertConfigPublicationPairs(ordered.emitted, 1, `${fixture.name}: both config views`);
        assert.equal(
            (ordered.emitted[0]?.data as Record<string, unknown>).message_backup_enabled,
            fixture.expected,
            `${fixture.name}: legacy event winner`
        );
    }

    const malformedLoser = setup({ messageBackupEnabled: false });
    const malformedLoserResponse = await executeOperation(
        malformedLoser.byName("admin-update-config"),
        {
            input: {
                messageBackupEnabled: { enabled: "malformed" },
                message_backup_enabled: true
            },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(
        malformedLoserResponse.status,
        200,
        "the generic boundary keeps its established earlier-malformed-loser gap"
    );
    assert.equal(malformedLoser.svc.get().messageBackupEnabled, true, "the later valid alias wins");
    assert.equal(Object.hasOwn(malformedLoser.svc.get(), "message_backup_enabled"), false, "the alias is retired");
    assertConfigPublicationPairs(malformedLoser.emitted, 1, "the accepted effective value publishes both config views");
    assert.equal((malformedLoser.emitted[0]?.data as Record<string, unknown>).message_backup_enabled, true);

    const privateFlagCanary = "ADMIN_MESSAGE_BACKUP_ENABLED_REJECTION_CANARY";
    const passwordCanary = "ADMIN_MESSAGE_BACKUP_ENABLED_PASSWORD_CANARY";
    const logs: string[] = [];
    const logger = createConsoleLogger("admin-message-backup-enabled-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });
    const store = new InMemoryConfigStore({
        password: "before-password",
        messageBackupEnabled: false,
        message_backup_enabled: true
    });
    let writeAttempts = 0;
    let committedWrites = 0;
    const originalSetConfig = store.setConfig.bind(store);
    store.setConfig = async patch => {
        writeAttempts += 1;
        const committed = await originalSetConfig(patch);
        committedWrites += 1;
        return committed;
    };
    const bus = new EventBus<ConfigEvents>();
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const svc = new ConfigService(store, bus, logger);
    const emitted: Array<{ event: string; data: unknown }> = [];
    let postCommitEffects = 0;
    const operation = buildAdminOperations({
        configService: svc,
        version: "2.0.0",
        startedAt: 0,
        emit: (event, data) => {
            postCommitEffects += 1;
            emitted.push({ event, data });
        }
    }).find(candidate => candidate.name === "admin-update-config")!;
    const before = structuredClone(svc.get());

    const rejectedResponse = await executeOperation(
        operation,
        {
            input: {
                messageBackupEnabled: true,
                message_backup_enabled: { marker: privateFlagCanary },
                password: passwordCanary
            },
            credential: "pw",
            trusted: true
        },
        { logger },
        auth
    );

    assert.equal(rejectedResponse.status, 400, "the later malformed alias remains the effective winner");
    assert.deepEqual(rejectedResponse.error, {
        message: "configuration patch validation failed",
        type: "validation",
        retryable: false
    });
    assert.equal(writeAttempts, 1, "the typed store boundary checks the effective value");
    assert.equal(committedWrites, 0, "the rejected patch never commits");
    assert.deepEqual(svc.get(), before, "the whole mixed patch stays uncommitted");
    assert.deepEqual(changes, [], "no config-changed event is published");
    assert.deepEqual(emitted, [], "no config-update event is published");
    assert.equal(postCommitEffects, 0, "no post-commit publisher is admitted");
    assert.deepEqual(logs, [], "the fixed validation rejection is not logged");
    assert.equal(svc.get().password, "before-password", "the password remains unchanged");
    const observable = JSON.stringify({ response: rejectedResponse, changes, emitted, logs, stored: svc.get() });
    assert.equal(observable.includes(privateFlagCanary), false, "the malformed flag is not reflected");
    assert.equal(observable.includes(passwordCanary), false, "the password is not reflected");
});

test("admin-update-config preserves SMB URL compatibility and rejects unsafe effective winners", async () => {
    function observedSetup(initial: unknown) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-message-backup-smb-url-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore(initial);
        const effects = { writeAttempts: 0, committedWrites: 0, postCommit: 0 };
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            effects.writeAttempts += 1;
            const committed = await originalSetConfig(patch);
            effects.committedWrites += 1;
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
            emit: (event, data) => {
                effects.postCommit += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        return { svc, effects, changes, emitted, logs, logger, operation };
    }

    const safeSnakeUrl = "//nas/Team Backups";
    const valid = observedSetup({
        messageBackupSmbUrl: "smb://canonical-before/backup",
        message_backup_smb_url: "//legacy-before/backup"
    });
    const validResponse = await executeOperation(
        valid.operation,
        { input: { message_backup_smb_url: safeSnakeUrl }, credential: "pw", trusted: true },
        { logger: valid.logger },
        auth
    );
    assert.equal(validResponse.status, 200, "a safe snake-case URL write succeeds");
    assert.equal(valid.svc.get().messageBackupSmbUrl, safeSnakeUrl, "the exact value moves to canonical storage");
    assert.equal(Object.hasOwn(valid.svc.get(), "message_backup_smb_url"), false, "the alias is retired");
    const validData = validResponse.data as Record<string, unknown>;
    assert.equal(validData.messageBackupSmbUrl, safeSnakeUrl, "the response stays canonical and exact");
    assert.equal(Object.hasOwn(validData, "message_backup_smb_url"), false);
    assert.deepEqual(configUpdateEvents(valid.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(validData) }
    ]);
    assert.equal(
        (valid.emitted[0]?.data as Record<string, unknown>).message_backup_smb_url,
        safeSnakeUrl,
        "the compatibility event uses the safe legacy key"
    );
    assert.equal(Object.hasOwn(valid.emitted[0]?.data as object, "messageBackupSmbUrl"), false);

    const unsafeLoserCanary = "ADMIN_MESSAGE_BACKUP_SMB_URL_UNSAFE_LOSER_CANARY";
    const orderFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        expected: string;
        canaries?: string[];
    }> = [
        {
            name: "later safe alias wins",
            input: {
                messageBackupSmbUrl: "smb://canonical-loser/backup",
                message_backup_smb_url: "//alias-winner/backup"
            },
            expected: "//alias-winner/backup"
        },
        {
            name: "later safe canonical wins",
            input: {
                message_backup_smb_url: "//alias-loser/backup",
                messageBackupSmbUrl: "smb://canonical-winner/backup"
            },
            expected: "smb://canonical-winner/backup"
        },
        {
            name: "earlier unsafe canonical loser is discarded",
            input: {
                messageBackupSmbUrl: `smb://user:${unsafeLoserCanary}@nas/backup`,
                message_backup_smb_url: "//safe-alias-winner/backup"
            },
            expected: "//safe-alias-winner/backup",
            canaries: [unsafeLoserCanary]
        }
    ];
    for (const fixture of orderFixtures) {
        const ordered = observedSetup({
            messageBackupSmbUrl: "smb://before/backup",
            message_backup_smb_url: "//before-legacy/backup"
        });
        const response = await executeOperation(
            ordered.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: ordered.logger },
            auth
        );
        assert.equal(response.status, 200, fixture.name);
        assert.equal(ordered.svc.get().messageBackupSmbUrl, fixture.expected, `${fixture.name}: winner`);
        assert.equal(
            Object.hasOwn(ordered.svc.get(), "message_backup_smb_url"),
            false,
            `${fixture.name}: alias retired`
        );
        assert.equal(ordered.effects.writeAttempts, 1, `${fixture.name}: one write attempted`);
        assert.equal(ordered.effects.committedWrites, 1, `${fixture.name}: one write committed`);
        assert.equal(ordered.changes.length, 1, `${fixture.name}: one config-change publication`);
        assertConfigPublicationPairs(ordered.emitted, 1, `${fixture.name}: both config views`);
        assert.equal(ordered.effects.postCommit, 2, `${fixture.name}: both config views publish after commit`);
        const responseData = response.data as Record<string, unknown>;
        assert.equal(responseData.messageBackupSmbUrl, fixture.expected, `${fixture.name}: canonical response`);
        assert.equal(
            (ordered.emitted[0]?.data as Record<string, unknown>).message_backup_smb_url,
            fixture.expected,
            `${fixture.name}: legacy event`
        );
        const observable = JSON.stringify({
            response,
            stored: ordered.svc.get(),
            emitted: ordered.emitted,
            logs: ordered.logs
        });
        for (const canary of fixture.canaries ?? []) {
            assert.equal(observable.includes(canary), false, `${fixture.name}: unsafe loser is not reflected`);
        }
    }

    const collisionCanonical = "smb://canonical-collision/backup";
    const collisionAlias = "//legacy-collision/backup";
    const collision = observedSetup({
        messageBackupSmbUrl: collisionCanonical,
        message_backup_smb_url: collisionAlias
    });
    const collisionResponse = await executeOperation(
        collision.operation,
        { input: { persist_logs: true }, credential: "pw", trusted: true },
        { logger: collision.logger },
        auth
    );
    assert.equal(collisionResponse.status, 200);
    const collisionData = collisionResponse.data as Record<string, unknown>;
    assert.equal(collisionData.messageBackupSmbUrl, collisionCanonical, "canonical response spelling stays exact");
    assert.equal(collisionData.message_backup_smb_url, collisionAlias, "safe persisted alias remains visible");
    assertConfigPublicationPairs(collision.emitted, 1);
    assert.equal(
        (collision.emitted[0]?.data as Record<string, unknown>).message_backup_smb_url,
        collisionAlias,
        "the explicit safe alias wins the legacy event projection"
    );
    assert.equal(Object.hasOwn(collision.emitted[0]?.data as object, "messageBackupSmbUrl"), false);
    assert.deepEqual(collision.emitted[0]?.data, toLegacyConfigResponse(collisionData));

    const credentialCanary = "ADMIN_MESSAGE_BACKUP_SMB_URL_CREDENTIAL_WINNER_CANARY";
    const sideDataCanary = "ADMIN_MESSAGE_BACKUP_SMB_URL_SIDE_DATA_WINNER_CANARY";
    const controlCanary = "ADMIN_MESSAGE_BACKUP_SMB_URL_CONTROL_WINNER_CANARY";
    const typeCanary = "ADMIN_MESSAGE_BACKUP_SMB_URL_TYPE_WINNER_CANARY";
    const rejectionFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        canaries: string[];
    }> = [
        {
            name: "later credential-bearing alias winner",
            input: {
                messageBackupSmbUrl: "smb://safe-loser/backup",
                message_backup_smb_url: `smb://user:${credentialCanary}@nas/backup`,
                message_backup_smb_password: "ADMIN_MESSAGE_BACKUP_SMB_URL_CREDENTIAL_PASSWORD_CANARY"
            },
            canaries: [credentialCanary, "ADMIN_MESSAGE_BACKUP_SMB_URL_CREDENTIAL_PASSWORD_CANARY"]
        },
        {
            name: "later side-data canonical winner",
            input: {
                message_backup_smb_url: "//safe-loser/backup",
                messageBackupSmbUrl: `smb://nas/backup?token=${sideDataCanary}`,
                message_backup_smb_password: "ADMIN_MESSAGE_BACKUP_SMB_URL_SIDE_DATA_PASSWORD_CANARY"
            },
            canaries: [sideDataCanary, "ADMIN_MESSAGE_BACKUP_SMB_URL_SIDE_DATA_PASSWORD_CANARY"]
        },
        {
            name: "later control-character alias winner",
            input: {
                messageBackupSmbUrl: "smb://safe-loser/backup",
                message_backup_smb_url: `smb://nas/backup\n${controlCanary}`,
                message_backup_smb_password: "ADMIN_MESSAGE_BACKUP_SMB_URL_CONTROL_PASSWORD_CANARY"
            },
            canaries: [controlCanary, "ADMIN_MESSAGE_BACKUP_SMB_URL_CONTROL_PASSWORD_CANARY"]
        },
        {
            name: "later non-string alias winner",
            input: {
                messageBackupSmbUrl: "smb://safe-loser/backup",
                message_backup_smb_url: { marker: typeCanary },
                message_backup_smb_password: "ADMIN_MESSAGE_BACKUP_SMB_URL_TYPE_PASSWORD_CANARY"
            },
            canaries: [typeCanary, "ADMIN_MESSAGE_BACKUP_SMB_URL_TYPE_PASSWORD_CANARY"]
        }
    ];
    for (const fixture of rejectionFixtures) {
        const rejected = observedSetup({
            messageBackupSmbUrl: "smb://before/backup",
            message_backup_smb_url: "//before-legacy/backup",
            messageBackupSmbPassword: "before-smb-password"
        });
        const before = structuredClone(rejected.svc.get());
        const response = await executeOperation(
            rejected.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: rejected.logger },
            auth
        );
        assert.equal(response.status, 400, `${fixture.name}: fixed validation status`);
        assert.deepEqual(response.error, {
            message: "configuration patch validation failed",
            type: "validation",
            retryable: false
        });
        assert.equal(rejected.effects.writeAttempts, 0, `${fixture.name}: validation precedes storage`);
        assert.equal(rejected.effects.committedWrites, 0, `${fixture.name}: nothing commits`);
        assert.deepEqual(rejected.svc.get(), before, `${fixture.name}: the mixed patch is atomic`);
        assert.deepEqual(rejected.changes, [], `${fixture.name}: no config event`);
        assert.deepEqual(rejected.emitted, [], `${fixture.name}: no legacy event`);
        assert.equal(rejected.effects.postCommit, 0, `${fixture.name}: no post-commit effect`);
        assert.deepEqual(rejected.logs, [], `${fixture.name}: fixed validation rejection is not logged`);
        assert.equal(rejected.svc.get().messageBackupSmbPassword, "before-smb-password");
        const observable = JSON.stringify({
            response,
            stored: rejected.svc.get(),
            changes: rejected.changes,
            emitted: rejected.emitted,
            logs: rejected.logs
        });
        for (const canary of fixture.canaries) {
            assert.equal(observable.includes(canary), false, `${fixture.name}: ${canary} is not reflected`);
        }
    }
});

test("admin-update-config keeps start-via-terminal response and event shapes for either input spelling", async () => {
    const fixtures: Array<{ name: string; input: Record<string, unknown>; expected: boolean }> = [
        { name: "canonical true", input: { startViaTerminal: true }, expected: true },
        { name: "canonical false", input: { startViaTerminal: false }, expected: false },
        { name: "legacy true", input: { start_via_terminal: true }, expected: true },
        { name: "legacy false", input: { start_via_terminal: false }, expected: false }
    ];

    for (const fixture of fixtures) {
        const { svc, emitted, byName } = setup({
            start_via_terminal: !fixture.expected
        });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(svc.get().startViaTerminal, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(svc.get(), "start_via_terminal"),
            false,
            `${fixture.name}: the successful write retires the legacy alias`
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.startViaTerminal, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "start_via_terminal"), false, fixture.name);
        assertConfigPublicationPairs(emitted, 1, fixture.name);
        const legacyEvent = emitted[0]?.data as Record<string, unknown>;
        assert.equal(legacyEvent.start_via_terminal, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(legacyEvent, "startViaTerminal"), false, fixture.name);
    }
});

test("admin-update-config rejects malformed start-via-terminal writes without any side effects", async () => {
    const privateCanary = "ADMIN_START_VIA_TERMINAL_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_START_VIA_TERMINAL_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "canonical spelling",
            input: { startViaTerminal: privateCanary, password: passwordCanary }
        },
        {
            name: "legacy spelling",
            input: { start_via_terminal: { marker: privateCanary }, password: passwordCanary }
        }
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-start-via-terminal-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore({
            password: "before-password",
            startViaTerminal: false
        });
        let writeAttempts = 0;
        let committedWrites = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            writeAttempts += 1;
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
        assert.equal(writeAttempts, 1, `${fixture.name}: the typed store boundary checks the new value`);
        assert.equal(committedWrites, 0, `${fixture.name}: the rejected write never commits`);
        assert.deepEqual(svc.get(), before, `${fixture.name}: the whole mixed patch stays uncommitted`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
        assert.deepEqual(logs, [], `${fixture.name}: a reviewed validation failure is not logged`);
        const observable = JSON.stringify({ response, changes, emitted, logs, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password is not reflected`);
    }
});

test("admin-update-config keeps Auto Lock response and event shapes for either input spelling", async () => {
    const fixtures: Array<{ name: string; input: Record<string, unknown>; expected: boolean }> = [
        { name: "canonical true", input: { autoLockMac: true }, expected: true },
        { name: "canonical false", input: { autoLockMac: false }, expected: false },
        { name: "legacy true", input: { auto_lock_mac: true }, expected: true },
        { name: "legacy false", input: { auto_lock_mac: false }, expected: false }
    ];

    for (const fixture of fixtures) {
        const { svc, emitted, byName } = setup({ auto_lock_mac: !fixture.expected });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(svc.get().autoLockMac, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(svc.get(), "auto_lock_mac"),
            false,
            `${fixture.name}: the successful write retires the legacy alias`
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.autoLockMac, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "auto_lock_mac"), false, fixture.name);
        assertConfigPublicationPairs(emitted, 1, fixture.name);
        const legacyEvent = emitted[0]?.data as Record<string, unknown>;
        assert.equal(legacyEvent.auto_lock_mac, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(legacyEvent, "autoLockMac"), false, fixture.name);
    }
});

test("admin-update-config rejects malformed Auto Lock writes without any side effects", async () => {
    const privateCanary = "ADMIN_AUTO_LOCK_MAC_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_AUTO_LOCK_MAC_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "canonical spelling",
            input: { autoLockMac: privateCanary, password: passwordCanary }
        },
        {
            name: "legacy spelling",
            input: { auto_lock_mac: { marker: privateCanary }, password: passwordCanary }
        }
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-auto-lock-mac-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore({
            password: "before-password",
            autoLockMac: false
        });
        let writeAttempts = 0;
        let committedWrites = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            writeAttempts += 1;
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
        assert.equal(writeAttempts, 1, `${fixture.name}: the typed store boundary checks the new value`);
        assert.equal(committedWrites, 0, `${fixture.name}: the rejected write never commits`);
        assert.deepEqual(svc.get(), before, `${fixture.name}: the whole mixed patch stays uncommitted`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
        assert.deepEqual(logs, [], `${fixture.name}: a reviewed validation failure is not logged`);
        const observable = JSON.stringify({ response, changes, emitted, logs, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password is not reflected`);
    }
});

test("admin-update-config preserves Auto Lock dual-key request-order validation", async () => {
    const accepted = setup({ autoLockMac: false });
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: { autoLockMac: "malformed-loser", auto_lock_mac: true },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(acceptedResponse.status, 200, "a later valid alias remains the generic write winner");
    assert.equal(accepted.svc.get().autoLockMac, true);
    assertConfigPublicationPairs(accepted.emitted, 1);

    const rejected = setup({ autoLockMac: false });
    const before = structuredClone(rejected.svc.get());
    const rejectedResponse = await executeOperation(
        rejected.byName("admin-update-config"),
        {
            input: { auto_lock_mac: true, autoLockMac: "malformed-winner" },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(rejectedResponse.status, 400, "a later malformed canonical value remains the winner");
    assert.deepEqual(rejected.svc.get(), before);
    assert.deepEqual(rejected.emitted, []);
});

test("admin-update-config preserves custom-certificate compatibility without changing current TLS settings", async () => {
    const fixtures: Array<{ name: string; input: Record<string, unknown>; expected: boolean }> = [
        { name: "canonical true", input: { useCustomCertificate: true }, expected: true },
        { name: "canonical false", input: { useCustomCertificate: false }, expected: false },
        { name: "legacy true", input: { use_custom_certificate: true }, expected: true },
        { name: "legacy false", input: { use_custom_certificate: false }, expected: false }
    ];

    for (const fixture of fixtures) {
        const { svc, emitted, byName } = setup({
            use_custom_certificate: !fixture.expected,
            tlsEnabled: true,
            tlsPort: 5443,
            tlsMode: "custom",
            tlsCertPath: "/kept/current-cert.pem",
            tlsKeyPath: "/kept/current-key.pem",
            tlsDomain: "kept.example.test"
        });
        const tlsBefore = {
            tlsEnabled: svc.get().tlsEnabled,
            tlsPort: svc.get().tlsPort,
            tlsMode: svc.get().tlsMode,
            tlsCertPath: svc.get().tlsCertPath,
            tlsKeyPath: svc.get().tlsKeyPath,
            tlsDomain: svc.get().tlsDomain
        };
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(svc.get().useCustomCertificate, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(svc.get(), "use_custom_certificate"),
            false,
            `${fixture.name}: the successful write retires the legacy alias`
        );
        assert.deepEqual(
            {
                tlsEnabled: svc.get().tlsEnabled,
                tlsPort: svc.get().tlsPort,
                tlsMode: svc.get().tlsMode,
                tlsCertPath: svc.get().tlsCertPath,
                tlsKeyPath: svc.get().tlsKeyPath,
                tlsDomain: svc.get().tlsDomain
            },
            tlsBefore,
            `${fixture.name}: the retired flag never maps onto current TLS configuration`
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.useCustomCertificate, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "use_custom_certificate"), false, fixture.name);
        assertConfigPublicationPairs(emitted, 1, fixture.name);
        const legacyEvent = emitted[0]?.data as Record<string, unknown>;
        assert.equal(legacyEvent.use_custom_certificate, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(legacyEvent, "useCustomCertificate"), false, fixture.name);
    }
});

test("admin-update-config rejects malformed custom-certificate writes without any side effects", async () => {
    const privateCanary = "ADMIN_USE_CUSTOM_CERTIFICATE_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_USE_CUSTOM_CERTIFICATE_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "canonical spelling",
            input: { useCustomCertificate: privateCanary, password: passwordCanary }
        },
        {
            name: "legacy spelling",
            input: { use_custom_certificate: { marker: privateCanary }, password: passwordCanary }
        }
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-use-custom-certificate-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore({
            password: "before-password",
            useCustomCertificate: false,
            tlsEnabled: false,
            tlsMode: "self-signed"
        });
        let writeAttempts = 0;
        let committedWrites = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            writeAttempts += 1;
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
        assert.equal(writeAttempts, 1, `${fixture.name}: the typed store boundary checks the new value`);
        assert.equal(committedWrites, 0, `${fixture.name}: the rejected write never commits`);
        assert.deepEqual(svc.get(), before, `${fixture.name}: the whole mixed patch stays uncommitted`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
        assert.deepEqual(logs, [], `${fixture.name}: a reviewed validation failure is not logged`);
        const observable = JSON.stringify({ response, changes, emitted, logs, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password is not reflected`);
    }
});

test("admin-update-config preserves custom-certificate dual-key request-order validation", async () => {
    const accepted = setup({ useCustomCertificate: false });
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: { useCustomCertificate: "malformed-loser", use_custom_certificate: true },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(acceptedResponse.status, 200, "a later valid alias remains the generic write winner");
    assert.equal(accepted.svc.get().useCustomCertificate, true);
    assertConfigPublicationPairs(accepted.emitted, 1);

    const rejected = setup({ useCustomCertificate: false });
    const before = structuredClone(rejected.svc.get());
    const rejectedResponse = await executeOperation(
        rejected.byName("admin-update-config"),
        {
            input: { use_custom_certificate: true, useCustomCertificate: "malformed-winner" },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(rejectedResponse.status, 400, "a later malformed canonical value remains the winner");
    assert.deepEqual(rejected.svc.get(), before);
    assert.deepEqual(rejected.emitted, []);
});

test("admin-update-config keeps Hide Dock response and event shapes for either input spelling", async () => {
    const fixtures: Array<{ name: string; input: Record<string, unknown>; expected: boolean }> = [
        { name: "canonical true", input: { hideDockIcon: true }, expected: true },
        { name: "canonical false", input: { hideDockIcon: false }, expected: false },
        { name: "legacy true", input: { hide_dock_icon: true }, expected: true },
        { name: "legacy false", input: { hide_dock_icon: false }, expected: false }
    ];

    for (const fixture of fixtures) {
        const { svc, emitted, byName } = setup({
            hide_dock_icon: !fixture.expected
        });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(svc.get().hideDockIcon, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(svc.get(), "hide_dock_icon"),
            false,
            `${fixture.name}: the successful write retires the legacy alias`
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.hideDockIcon, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "hide_dock_icon"), false, fixture.name);
        assertConfigPublicationPairs(emitted, 1, fixture.name);
        const legacyEvent = emitted[0]?.data as Record<string, unknown>;
        assert.equal(legacyEvent.hide_dock_icon, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(legacyEvent, "hideDockIcon"), false, fixture.name);
    }
});

test("admin-update-config rejects malformed Hide Dock writes without any side effects", async () => {
    const privateCanary = "ADMIN_HIDE_DOCK_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_HIDE_DOCK_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "canonical spelling",
            input: { hideDockIcon: privateCanary, password: passwordCanary }
        },
        {
            name: "legacy spelling",
            input: { hide_dock_icon: { marker: privateCanary }, password: passwordCanary }
        }
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-hide-dock-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore({
            password: "before-password",
            hideDockIcon: false
        });
        let writeAttempts = 0;
        let committedWrites = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            writeAttempts += 1;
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
        assert.equal(writeAttempts, 1, `${fixture.name}: the typed store boundary checks the new value`);
        assert.equal(committedWrites, 0, `${fixture.name}: the rejected write never commits`);
        assert.deepEqual(svc.get(), before, `${fixture.name}: the whole mixed patch stays uncommitted`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
        assert.deepEqual(logs, [], `${fixture.name}: a reviewed validation failure is not logged`);
        const observable = JSON.stringify({ response, changes, emitted, logs, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password is not reflected`);
    }
});

test("admin-update-config preserves Hide Dock dual-key request-order validation", async () => {
    const accepted = setup({ hideDockIcon: false });
    const acceptedResponse = await executeOperation(
        accepted.byName("admin-update-config"),
        {
            input: { hideDockIcon: "malformed-loser", hide_dock_icon: true },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(acceptedResponse.status, 200, "a later valid alias remains the generic write winner");
    assert.equal(accepted.svc.get().hideDockIcon, true);
    assertConfigPublicationPairs(accepted.emitted, 1);

    const rejected = setup({ hideDockIcon: false });
    const before = structuredClone(rejected.svc.get());
    const rejectedResponse = await executeOperation(
        rejected.byName("admin-update-config"),
        {
            input: { hide_dock_icon: true, hideDockIcon: "malformed-winner" },
            credential: "pw",
            trusted: true
        },
        ctx,
        auth
    );
    assert.equal(rejectedResponse.status, 400, "a later malformed canonical value remains the winner");
    assert.deepEqual(rejected.svc.get(), before);
    assert.deepEqual(rejected.emitted, []);
});

test("admin-update-config keeps start-minimized response and event shapes for either input spelling", async () => {
    const fixtures: Array<{ name: string; input: Record<string, unknown>; expected: boolean }> = [
        { name: "canonical true", input: { startMinimized: true }, expected: true },
        { name: "canonical false", input: { startMinimized: false }, expected: false },
        { name: "legacy true", input: { start_minimized: true }, expected: true },
        { name: "legacy false", input: { start_minimized: false }, expected: false }
    ];

    for (const fixture of fixtures) {
        const { svc, emitted, byName } = setup({
            start_minimized: !fixture.expected
        });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(svc.get().startMinimized, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(svc.get(), "start_minimized"),
            false,
            `${fixture.name}: the successful write retires the legacy alias`
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.startMinimized, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "start_minimized"), false, fixture.name);
        assertConfigPublicationPairs(emitted, 1, fixture.name);
        const legacyEvent = emitted[0]?.data as Record<string, unknown>;
        assert.equal(legacyEvent.start_minimized, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(legacyEvent, "startMinimized"), false, fixture.name);
    }
});

test("admin-update-config rejects malformed start-minimized writes without any side effects", async () => {
    const privateCanary = "ADMIN_START_MINIMIZED_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_START_MINIMIZED_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "canonical spelling",
            input: { startMinimized: privateCanary, password: passwordCanary }
        },
        {
            name: "legacy spelling",
            input: { start_minimized: { marker: privateCanary }, password: passwordCanary }
        }
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-start-minimized-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore({
            password: "before-password",
            startMinimized: false
        });
        let writeAttempts = 0;
        let committedWrites = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            writeAttempts += 1;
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
        assert.equal(writeAttempts, 1, `${fixture.name}: the typed store boundary checks the new value`);
        assert.equal(committedWrites, 0, `${fixture.name}: the rejected write never commits`);
        assert.deepEqual(svc.get(), before, `${fixture.name}: the whole mixed patch stays uncommitted`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
        assert.deepEqual(logs, [], `${fixture.name}: a reviewed validation failure is not logged`);
        const observable = JSON.stringify({ response, changes, emitted, logs, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password is not reflected`);
    }
});

test("admin-update-config keeps FaceTime-calling response and event shapes for either input spelling", async () => {
    const fixtures: Array<{ name: string; input: Record<string, unknown>; expected: boolean }> = [
        { name: "canonical true", input: { facetimeCalling: true }, expected: true },
        { name: "canonical false", input: { facetimeCalling: false }, expected: false },
        { name: "legacy true", input: { facetime_calling: true }, expected: true },
        { name: "legacy false", input: { facetime_calling: false }, expected: false }
    ];

    for (const fixture of fixtures) {
        const { svc, emitted, byName } = setup({
            facetime_calling: !fixture.expected
        });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(svc.get().facetimeCalling, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(svc.get(), "facetime_calling"),
            false,
            `${fixture.name}: the successful write retires the legacy alias`
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.facetimeCalling, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "facetime_calling"), false, fixture.name);
        assertConfigPublicationPairs(emitted, 1, fixture.name);
        const legacyEvent = emitted[0]?.data as Record<string, unknown>;
        assert.equal(legacyEvent.facetime_calling, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(legacyEvent, "facetimeCalling"), false, fixture.name);
    }
});

test("admin-update-config rejects malformed FaceTime-calling writes without any side effects", async () => {
    const privateCanary = "ADMIN_FACETIME_CALLING_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_FACETIME_CALLING_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "canonical spelling",
            input: { facetimeCalling: privateCanary, password: passwordCanary }
        },
        {
            name: "legacy spelling",
            input: { facetime_calling: { marker: privateCanary }, password: passwordCanary }
        }
    ];

    for (const fixture of fixtures) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-facetime-calling-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore({
            password: "before-password",
            facetimeCalling: false
        });
        let writeAttempts = 0;
        let committedWrites = 0;
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            writeAttempts += 1;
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
        assert.equal(writeAttempts, 1, `${fixture.name}: the typed store boundary checks the new value`);
        assert.equal(committedWrites, 0, `${fixture.name}: the rejected write never commits`);
        assert.deepEqual(svc.get(), before, `${fixture.name}: the whole mixed patch stays uncommitted`);
        assert.deepEqual(changes, [], `${fixture.name}: no config-changed event is published`);
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
        assert.deepEqual(logs, [], `${fixture.name}: a reviewed validation failure is not logged`);
        const observable = JSON.stringify({ response, changes, emitted, logs, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password is not reflected`);
    }
});

test("admin-update-config preserves tunnel-provider winner order and rejects malformed winners atomically", async () => {
    function observedSetup(initial: unknown) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-tunnel-provider-contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore(initial);
        const effects = { writeAttempts: 0, committedWrites: 0, postCommit: 0 };
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            effects.writeAttempts += 1;
            const committed = await originalSetConfig(patch);
            effects.committedWrites += 1;
            return committed;
        };
        const bus = new EventBus<ConfigEvents>();
        const changes: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", event => changes.push(event));
        const svc = new ConfigService(store, bus, logger);
        const emitted: Array<{ event: string; data: unknown }> = [];
        const operation = buildAdminOperations({
            configService: svc,
            version: "2.0.0",
            startedAt: 0,
            emit: (event, data) => {
                effects.postCommit += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        return { svc, effects, changes, emitted, logs, logger, operation };
    }

    const acceptedFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        expected: "zrok" | "lan" | "none";
        discardedCanary?: string;
    }> = [
        {
            name: "later snake spelling wins",
            input: { tunnelProvider: "lan", tunnel_provider: "zrok" },
            expected: "zrok"
        },
        {
            name: "later canonical spelling wins",
            input: { tunnel_provider: "zrok", tunnelProvider: "lan" },
            expected: "lan"
        },
        {
            name: "legacy Cloudflare selection is retired to none",
            input: { tunnel_provider: "cloudflare" },
            expected: "none"
        },
        {
            name: "an earlier malformed canonical loser keeps the established request behavior",
            input: {
                tunnelProvider: { marker: "ADMIN_TUNNEL_PROVIDER_DISCARDED_CANARY" },
                tunnel_provider: "zrok"
            },
            expected: "zrok",
            discardedCanary: "ADMIN_TUNNEL_PROVIDER_DISCARDED_CANARY"
        }
    ];

    for (const fixture of acceptedFixtures) {
        const observed = observedSetup({
            tunnelProvider: "none",
            tunnel_provider: "cloudflare"
        });
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(observed.svc.get().tunnelProvider, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(observed.svc.get(), "tunnel_provider"),
            false,
            `${fixture.name}: the compatibility alias is retired`
        );
        assert.deepEqual(
            observed.effects,
            {
                writeAttempts: 1,
                committedWrites: 1,
                postCommit: 2
            },
            fixture.name
        );
        assert.deepEqual(
            observed.changes.map(event => event.map(change => change.key).sort()),
            [fixture.expected === "none" ? ["tunnel_provider"] : ["tunnelProvider", "tunnel_provider"]],
            fixture.name
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.tunnelProvider, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "tunnel_provider"), false, fixture.name);
        assert.deepEqual(
            configUpdateEvents(observed.emitted),
            [{ event: "config-update", data: toLegacyConfigResponse(data) }],
            fixture.name
        );
        assert.equal(
            (observed.emitted[0]?.data as Record<string, unknown>).tunnel_provider,
            fixture.expected,
            fixture.name
        );
        if (fixture.discardedCanary) {
            assert.equal(
                JSON.stringify({
                    response,
                    stored: observed.svc.get(),
                    emitted: observed.emitted,
                    logs: observed.logs
                }).includes(fixture.discardedCanary),
                false,
                `${fixture.name}: the discarded malformed value is not reflected`
            );
        }
    }

    const malformedCanary = "ADMIN_TUNNEL_PROVIDER_MALFORMED_WINNER_CANARY";
    const passwordCanary = "ADMIN_TUNNEL_PROVIDER_PASSWORD_CANARY";
    for (const fixture of [
        {
            name: "later malformed canonical winner",
            input: {
                tunnel_provider: "zrok",
                tunnelProvider: { marker: malformedCanary },
                password: passwordCanary
            }
        },
        {
            name: "later unknown snake winner",
            input: {
                tunnelProvider: "zrok",
                tunnel_provider: "wireguard",
                password: passwordCanary
            }
        }
    ]) {
        const observed = observedSetup({
            password: "before-password",
            tunnelProvider: "lan",
            tunnel_provider: "cloudflare"
        });
        const before = structuredClone(observed.svc.get());
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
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
        assert.equal(observed.effects.writeAttempts, 1, `${fixture.name}: the store validates once`);
        assert.equal(observed.effects.committedWrites, 0, `${fixture.name}: no write commits`);
        assert.equal(observed.effects.postCommit, 0, `${fixture.name}: no compatibility publication runs`);
        assert.deepEqual(observed.svc.get(), before, `${fixture.name}: the mixed patch remains atomic`);
        assert.deepEqual(observed.changes, [], `${fixture.name}: no config event is published`);
        assert.deepEqual(observed.emitted, [], `${fixture.name}: no compatibility event is published`);
        assert.deepEqual(observed.logs, [], `${fixture.name}: the fixed validation failure is not logged`);
        const observable = JSON.stringify({ response, stored: observed.svc.get(), emitted: observed.emitted });
        assert.equal(observable.includes(malformedCanary), false, `${fixture.name}: malformed input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password input is not reflected`);
        assert.equal(observed.svc.get().password, "before-password", `${fixture.name}: password is unchanged`);
    }
});

test("admin-update-config preserves TLS-enable winner order and rejects malformed winners atomically", async () => {
    function observedSetup(initial: unknown) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-tls-enabled-contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore(initial);
        const effects = { writeAttempts: 0, committedWrites: 0, postCommit: 0 };
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            effects.writeAttempts += 1;
            const committed = await originalSetConfig(patch);
            effects.committedWrites += 1;
            return committed;
        };
        const bus = new EventBus<ConfigEvents>();
        const changes: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", event => changes.push(event));
        const svc = new ConfigService(store, bus, logger);
        const emitted: Array<{ event: string; data: unknown }> = [];
        const operation = buildAdminOperations({
            configService: svc,
            version: "2.0.0",
            startedAt: 0,
            emit: (event, data) => {
                effects.postCommit += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        return { svc, effects, changes, emitted, logs, logger, operation };
    }

    const discardedCanary = "ADMIN_TLS_ENABLED_DISCARDED_LOSER_CANARY";
    const acceptedFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        expected: boolean;
        expectedChanges: string[];
        discardedCanary?: string;
    }> = [
        {
            name: "later snake spelling wins",
            input: { tlsEnabled: false, tls_enabled: true },
            expected: true,
            expectedChanges: ["tlsEnabled", "tls_enabled"]
        },
        {
            name: "later canonical spelling wins",
            input: { tls_enabled: true, tlsEnabled: false },
            expected: false,
            expectedChanges: ["tls_enabled"]
        },
        {
            name: "an earlier malformed canonical loser keeps the established request behavior",
            input: {
                tlsEnabled: { marker: discardedCanary },
                tls_enabled: true
            },
            expected: true,
            expectedChanges: ["tlsEnabled", "tls_enabled"],
            discardedCanary
        }
    ];

    for (const fixture of acceptedFixtures) {
        const observed = observedSetup({
            tlsEnabled: false,
            tls_enabled: false
        });
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(observed.svc.get().tlsEnabled, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(observed.svc.get(), "tls_enabled"),
            false,
            `${fixture.name}: the compatibility alias is retired`
        );
        assert.deepEqual(
            observed.effects,
            {
                writeAttempts: 1,
                committedWrites: 1,
                postCommit: 2
            },
            fixture.name
        );
        assert.deepEqual(
            observed.changes.map(event => event.map(change => change.key).sort()),
            [fixture.expectedChanges],
            fixture.name
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.tlsEnabled, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "tls_enabled"), false, fixture.name);
        assert.deepEqual(
            configUpdateEvents(observed.emitted),
            [{ event: "config-update", data: toLegacyConfigResponse(data) }],
            fixture.name
        );
        assert.equal(
            (observed.emitted[0]?.data as Record<string, unknown>).tls_enabled,
            fixture.expected,
            `${fixture.name}: the compatibility event projects canonical runtime authority`
        );
        if (fixture.discardedCanary) {
            assert.equal(
                JSON.stringify({
                    response,
                    stored: observed.svc.get(),
                    emitted: observed.emitted,
                    logs: observed.logs
                }).includes(fixture.discardedCanary),
                false,
                `${fixture.name}: the discarded malformed value is not reflected`
            );
        }
    }

    const malformedCanary = "ADMIN_TLS_ENABLED_MALFORMED_WINNER_CANARY";
    const passwordCanary = "ADMIN_TLS_ENABLED_PASSWORD_CANARY";
    for (const fixture of [
        {
            name: "later malformed canonical winner",
            input: {
                tls_enabled: true,
                tlsEnabled: { marker: malformedCanary },
                password: passwordCanary
            }
        },
        {
            name: "later malformed snake winner",
            input: {
                tlsEnabled: true,
                tls_enabled: malformedCanary,
                password: passwordCanary
            }
        }
    ]) {
        const observed = observedSetup({
            password: "before-password",
            tlsEnabled: false,
            tls_enabled: true
        });
        const before = structuredClone(observed.svc.get());
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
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
        assert.equal(observed.effects.writeAttempts, 1, `${fixture.name}: the store validates once`);
        assert.equal(observed.effects.committedWrites, 0, `${fixture.name}: no write commits`);
        assert.equal(observed.effects.postCommit, 0, `${fixture.name}: no compatibility publication runs`);
        assert.deepEqual(observed.svc.get(), before, `${fixture.name}: the mixed patch remains atomic`);
        assert.deepEqual(observed.changes, [], `${fixture.name}: no config event is published`);
        assert.deepEqual(observed.emitted, [], `${fixture.name}: no compatibility event is published`);
        assert.deepEqual(observed.logs, [], `${fixture.name}: the fixed validation failure is not logged`);
        assert.equal(observed.svc.get().password, "before-password", `${fixture.name}: password is unchanged`);
        const observable = JSON.stringify({ response, stored: observed.svc.get(), emitted: observed.emitted });
        assert.equal(observable.includes(malformedCanary), false, `${fixture.name}: malformed input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password input is not reflected`);
    }
});

test("admin-update-config preserves TLS-port winner order and rejects malformed winners atomically", async () => {
    function observedSetup(initial: unknown) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-tls-port-contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore(initial);
        const effects = { writeAttempts: 0, committedWrites: 0, postCommit: 0 };
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            effects.writeAttempts += 1;
            const committed = await originalSetConfig(patch);
            effects.committedWrites += 1;
            return committed;
        };
        const bus = new EventBus<ConfigEvents>();
        const changes: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", event => changes.push(event));
        const svc = new ConfigService(store, bus, logger);
        const emitted: Array<{ event: string; data: unknown }> = [];
        const operation = buildAdminOperations({
            configService: svc,
            version: "2.0.0",
            startedAt: 0,
            emit: (event, data) => {
                effects.postCommit += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        return { svc, effects, changes, emitted, logs, logger, operation };
    }

    const discardedCanary = "ADMIN_TLS_PORT_DISCARDED_LOSER_CANARY";
    const acceptedFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        expected: number;
        discardedCanary?: string;
    }> = [
        {
            name: "later snake spelling wins",
            input: { tlsPort: 5443, tls_port: 6443 },
            expected: 6443
        },
        {
            name: "later canonical spelling wins",
            input: { tls_port: 6443, tlsPort: 5443 },
            expected: 5443
        },
        {
            name: "an earlier malformed canonical loser keeps the established request behavior",
            input: {
                tlsPort: { marker: discardedCanary },
                tls_port: 7443
            },
            expected: 7443,
            discardedCanary
        }
    ];

    for (const fixture of acceptedFixtures) {
        const observed = observedSetup({
            tlsPort: 1235,
            tls_port: 2235
        });
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(observed.svc.get().tlsPort, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(observed.svc.get(), "tls_port"),
            false,
            `${fixture.name}: the compatibility alias is retired`
        );
        assert.deepEqual(
            observed.effects,
            {
                writeAttempts: 1,
                committedWrites: 1,
                postCommit: 2
            },
            fixture.name
        );
        assert.deepEqual(
            observed.changes.map(event => event.map(change => change.key)),
            [["tlsPort", "tls_port"]],
            fixture.name
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.tlsPort, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "tls_port"), false, fixture.name);
        assert.deepEqual(
            configUpdateEvents(observed.emitted),
            [{ event: "config-update", data: toLegacyConfigResponse(data) }],
            fixture.name
        );
        assert.equal(
            (observed.emitted[0]?.data as Record<string, unknown>).tls_port,
            fixture.expected,
            `${fixture.name}: the compatibility event projects canonical runtime authority`
        );
        if (fixture.discardedCanary) {
            assert.equal(
                JSON.stringify({
                    response,
                    stored: observed.svc.get(),
                    emitted: observed.emitted,
                    logs: observed.logs
                }).includes(fixture.discardedCanary),
                false,
                `${fixture.name}: the discarded malformed value is not reflected`
            );
        }
    }

    const malformedCanary = "ADMIN_TLS_PORT_MALFORMED_WINNER_CANARY";
    const passwordCanary = "ADMIN_TLS_PORT_PASSWORD_CANARY";
    for (const fixture of [
        {
            name: "later malformed canonical winner",
            input: {
                tls_port: 8443,
                tlsPort: { marker: malformedCanary },
                password: passwordCanary
            }
        },
        {
            name: "later malformed snake winner",
            input: {
                tlsPort: 8443,
                tls_port: malformedCanary,
                password: passwordCanary
            }
        }
    ]) {
        const observed = observedSetup({
            password: "before-password",
            tlsPort: 1235,
            tls_port: 2235
        });
        const before = structuredClone(observed.svc.get());
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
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
        assert.equal(observed.effects.writeAttempts, 1, `${fixture.name}: the store validates once`);
        assert.equal(observed.effects.committedWrites, 0, `${fixture.name}: no write commits`);
        assert.equal(observed.effects.postCommit, 0, `${fixture.name}: no compatibility publication runs`);
        assert.deepEqual(observed.svc.get(), before, `${fixture.name}: the mixed patch remains atomic`);
        assert.deepEqual(observed.changes, [], `${fixture.name}: no config event is published`);
        assert.deepEqual(observed.emitted, [], `${fixture.name}: no compatibility event is published`);
        assert.deepEqual(observed.logs, [], `${fixture.name}: the fixed validation failure is not logged`);
        assert.equal(observed.svc.get().password, "before-password", `${fixture.name}: password is unchanged`);
        const observable = JSON.stringify({ response, stored: observed.svc.get(), emitted: observed.emitted });
        assert.equal(observable.includes(malformedCanary), false, `${fixture.name}: malformed input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password input is not reflected`);
    }
});

test("admin-update-config preserves TLS-mode winner order and rejects malformed winners atomically", async () => {
    function observedSetup(initial: unknown) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-tls-mode-contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore(initial);
        const effects = { writeAttempts: 0, committedWrites: 0, postCommit: 0 };
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            effects.writeAttempts += 1;
            const committed = await originalSetConfig(patch);
            effects.committedWrites += 1;
            return committed;
        };
        const bus = new EventBus<ConfigEvents>();
        const changes: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", event => changes.push(event));
        const svc = new ConfigService(store, bus, logger);
        const emitted: Array<{ event: string; data: unknown }> = [];
        const operation = buildAdminOperations({
            configService: svc,
            version: "2.0.0",
            startedAt: 0,
            emit: (event, data) => {
                effects.postCommit += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        return { svc, effects, changes, emitted, logs, logger, operation };
    }

    const discardedCanary = "ADMIN_TLS_MODE_DISCARDED_LOSER_CANARY";
    const acceptedFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        expected: "self-signed" | "letsencrypt" | "custom";
        discardedCanary?: string;
    }> = [
        {
            name: "later snake spelling wins",
            input: { tlsMode: "custom", tls_mode: "letsencrypt" },
            expected: "letsencrypt"
        },
        {
            name: "later canonical spelling wins",
            input: { tls_mode: "letsencrypt", tlsMode: "custom" },
            expected: "custom"
        },
        {
            name: "an earlier malformed canonical loser keeps the established request behavior",
            input: {
                tlsMode: { marker: discardedCanary },
                tls_mode: "custom"
            },
            expected: "custom",
            discardedCanary
        }
    ];

    for (const fixture of acceptedFixtures) {
        const observed = observedSetup({
            tlsMode: "self-signed",
            tls_mode: "custom"
        });
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(observed.svc.get().tlsMode, fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(observed.svc.get(), "tls_mode"),
            false,
            `${fixture.name}: the compatibility alias is retired`
        );
        assert.deepEqual(
            observed.effects,
            {
                writeAttempts: 1,
                committedWrites: 1,
                postCommit: 2
            },
            fixture.name
        );
        assert.deepEqual(
            observed.changes.map(event => event.map(change => change.key)),
            [["tlsMode", "tls_mode"]],
            fixture.name
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data.tlsMode, fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, "tls_mode"), false, fixture.name);
        assert.deepEqual(
            configUpdateEvents(observed.emitted),
            [{ event: "config-update", data: toLegacyConfigResponse(data) }],
            fixture.name
        );
        assert.equal(
            (observed.emitted[0]?.data as Record<string, unknown>).tls_mode,
            fixture.expected,
            `${fixture.name}: the compatibility event projects canonical runtime authority`
        );
        if (fixture.discardedCanary) {
            assert.equal(
                JSON.stringify({
                    response,
                    stored: observed.svc.get(),
                    emitted: observed.emitted,
                    logs: observed.logs
                }).includes(fixture.discardedCanary),
                false,
                `${fixture.name}: the discarded malformed value is not reflected`
            );
        }
    }

    const malformedCanary = "ADMIN_TLS_MODE_MALFORMED_WINNER_CANARY";
    const passwordCanary = "ADMIN_TLS_MODE_PASSWORD_CANARY";
    for (const fixture of [
        {
            name: "later malformed canonical winner",
            input: {
                tls_mode: "letsencrypt",
                tlsMode: { marker: malformedCanary },
                password: passwordCanary
            }
        },
        {
            name: "later malformed snake winner",
            input: {
                tlsMode: "custom",
                tls_mode: malformedCanary,
                password: passwordCanary
            }
        }
    ]) {
        const observed = observedSetup({
            password: "before-password",
            tlsMode: "self-signed",
            tls_mode: "custom"
        });
        const before = structuredClone(observed.svc.get());
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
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
        assert.equal(observed.effects.writeAttempts, 1, `${fixture.name}: the store validates once`);
        assert.equal(observed.effects.committedWrites, 0, `${fixture.name}: no write commits`);
        assert.equal(observed.effects.postCommit, 0, `${fixture.name}: no compatibility publication runs`);
        assert.deepEqual(observed.svc.get(), before, `${fixture.name}: the mixed patch remains atomic`);
        assert.deepEqual(observed.changes, [], `${fixture.name}: no config event is published`);
        assert.deepEqual(observed.emitted, [], `${fixture.name}: no compatibility event is published`);
        assert.deepEqual(observed.logs, [], `${fixture.name}: the fixed validation failure is not logged`);
        assert.equal(observed.svc.get().password, "before-password", `${fixture.name}: password is unchanged`);
        const observable = JSON.stringify({ response, stored: observed.svc.get(), emitted: observed.emitted });
        assert.equal(observable.includes(malformedCanary), false, `${fixture.name}: malformed input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password input is not reflected`);
    }
});

test("admin-update-config preserves independent TLS certificate-path order and atomic rejection", async () => {
    function observedSetup(initial: unknown) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-tls-certificate-path-contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore(initial);
        const effects = { writeAttempts: 0, committedWrites: 0, postCommit: 0 };
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            effects.writeAttempts += 1;
            const committed = await originalSetConfig(patch);
            effects.committedWrites += 1;
            return committed;
        };
        const bus = new EventBus<ConfigEvents>();
        const changes: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", event => changes.push(event));
        const svc = new ConfigService(store, bus, logger);
        const emitted: Array<{ event: string; data: unknown }> = [];
        const operation = buildAdminOperations({
            configService: svc,
            version: "2.0.0",
            startedAt: 0,
            emit: (event, data) => {
                effects.postCommit += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        return { svc, effects, changes, emitted, logs, logger, operation };
    }

    const discardedCanary = "ADMIN_TLS_CERTIFICATE_PATH_DISCARDED_LOSER_CANARY";
    const acceptedFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        canonicalKey: "tlsCertPath" | "tlsKeyPath";
        aliasKey: "tls_cert_path" | "tls_key_path";
        expected: string;
        discardedCanary?: string;
    }> = [
        {
            name: "certificate alias wins when it is later",
            input: { tlsCertPath: "/canonical/cert.pem", tls_cert_path: "  ../alias/Cert File.pem  " },
            canonicalKey: "tlsCertPath",
            aliasKey: "tls_cert_path",
            expected: "  ../alias/Cert File.pem  "
        },
        {
            name: "certificate canonical spelling wins when it is later",
            input: { tls_cert_path: "/alias/cert.pem", tlsCertPath: "./canonical/Cert File.pem\n" },
            canonicalKey: "tlsCertPath",
            aliasKey: "tls_cert_path",
            expected: "./canonical/Cert File.pem\n"
        },
        {
            name: "certificate malformed canonical loser keeps established request behavior",
            input: {
                tlsCertPath: { marker: discardedCanary },
                tls_cert_path: "certificate-only.pem"
            },
            canonicalKey: "tlsCertPath",
            aliasKey: "tls_cert_path",
            expected: "certificate-only.pem",
            discardedCanary
        },
        {
            name: "key alias wins when it is later",
            input: { tlsKeyPath: "/canonical/key.pem", tls_key_path: "  ../alias/Key File.pem  " },
            canonicalKey: "tlsKeyPath",
            aliasKey: "tls_key_path",
            expected: "  ../alias/Key File.pem  "
        },
        {
            name: "key canonical spelling wins when it is later",
            input: { tls_key_path: "/alias/key.pem", tlsKeyPath: "" },
            canonicalKey: "tlsKeyPath",
            aliasKey: "tls_key_path",
            expected: ""
        },
        {
            name: "key malformed canonical loser keeps established request behavior",
            input: {
                tlsKeyPath: { marker: discardedCanary },
                tls_key_path: "key-only.pem\n"
            },
            canonicalKey: "tlsKeyPath",
            aliasKey: "tls_key_path",
            expected: "key-only.pem\n",
            discardedCanary
        }
    ];

    for (const fixture of acceptedFixtures) {
        const observed = observedSetup({
            tlsCertPath: "/before/cert.pem",
            tls_cert_path: "/before/legacy-cert.pem",
            tlsKeyPath: "/before/key.pem",
            tls_key_path: "/before/legacy-key.pem"
        });
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
            auth
        );

        assert.equal(response.status, 200, fixture.name);
        assert.equal(observed.svc.get()[fixture.canonicalKey], fixture.expected, fixture.name);
        assert.equal(
            Object.hasOwn(observed.svc.get(), fixture.aliasKey),
            false,
            `${fixture.name}: the compatibility alias is retired`
        );
        const otherAlias = fixture.aliasKey === "tls_cert_path" ? "tls_key_path" : "tls_cert_path";
        assert.equal(
            observed.svc.get()[otherAlias],
            otherAlias === "tls_cert_path" ? "/before/legacy-cert.pem" : "/before/legacy-key.pem",
            `${fixture.name}: the independent path alias is untouched`
        );
        assert.deepEqual(
            observed.effects,
            {
                writeAttempts: 1,
                committedWrites: 1,
                postCommit: 2
            },
            fixture.name
        );
        assert.deepEqual(
            observed.changes.map(event => event.map(change => change.key).sort()),
            [[fixture.canonicalKey, fixture.aliasKey].sort()],
            fixture.name
        );
        const data = response.data as Record<string, unknown>;
        assert.equal(data[fixture.canonicalKey], fixture.expected, fixture.name);
        assert.equal(Object.hasOwn(data, fixture.aliasKey), false, fixture.name);
        assert.deepEqual(
            configUpdateEvents(observed.emitted),
            [{ event: "config-update", data: toLegacyConfigResponse(data) }],
            fixture.name
        );
        assert.equal(
            (observed.emitted[0]?.data as Record<string, unknown>)[fixture.aliasKey],
            fixture.expected,
            `${fixture.name}: compatibility projection preserves the exact canonical path`
        );
        if (fixture.discardedCanary) {
            assert.equal(
                JSON.stringify({
                    response,
                    stored: observed.svc.get(),
                    emitted: observed.emitted,
                    logs: observed.logs
                }).includes(fixture.discardedCanary),
                false,
                `${fixture.name}: the discarded malformed value is not reflected`
            );
        }
    }

    const malformedCanary = "ADMIN_TLS_CERTIFICATE_PATH_MALFORMED_WINNER_CANARY";
    const passwordCanary = "ADMIN_TLS_CERTIFICATE_PATH_PASSWORD_CANARY";
    for (const fixture of [
        {
            name: "later malformed canonical certificate winner",
            input: {
                tls_cert_path: "/valid/cert.pem",
                tlsCertPath: { marker: malformedCanary },
                password: passwordCanary
            }
        },
        {
            name: "later malformed certificate alias winner",
            input: {
                tlsCertPath: "/valid/cert.pem",
                tls_cert_path: { marker: malformedCanary },
                password: passwordCanary
            }
        },
        {
            name: "later malformed canonical key winner",
            input: {
                tls_key_path: "/valid/key.pem",
                tlsKeyPath: { marker: malformedCanary },
                password: passwordCanary
            }
        },
        {
            name: "later malformed key alias winner",
            input: {
                tlsKeyPath: "/valid/key.pem",
                tls_key_path: { marker: malformedCanary },
                password: passwordCanary
            }
        }
    ]) {
        const observed = observedSetup({
            password: "before-password",
            tlsCertPath: "/before/cert.pem",
            tls_cert_path: "/before/legacy-cert.pem",
            tlsKeyPath: "/before/key.pem",
            tls_key_path: "/before/legacy-key.pem"
        });
        const before = structuredClone(observed.svc.get());
        const response = await executeOperation(
            observed.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: observed.logger },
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
        assert.equal(observed.effects.writeAttempts, 1, `${fixture.name}: the store validates once`);
        assert.equal(observed.effects.committedWrites, 0, `${fixture.name}: no write commits`);
        assert.equal(observed.effects.postCommit, 0, `${fixture.name}: no compatibility publication runs`);
        assert.deepEqual(observed.svc.get(), before, `${fixture.name}: the mixed password patch remains atomic`);
        assert.deepEqual(observed.changes, [], `${fixture.name}: no config event is published`);
        assert.deepEqual(observed.emitted, [], `${fixture.name}: no compatibility event is published`);
        assert.deepEqual(observed.logs, [], `${fixture.name}: the fixed validation failure is not logged`);
        assert.equal(observed.svc.get().password, "before-password", `${fixture.name}: password is unchanged`);
        const observable = JSON.stringify({ response, stored: observed.svc.get(), emitted: observed.emitted });
        assert.equal(observable.includes(malformedCanary), false, `${fixture.name}: malformed input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password input is not reflected`);
    }
});

test("admin-update-config gives canonical proxy values precedence independent of request order", async () => {
    const fixtures: Array<{ input: Record<string, unknown>; expected: string | null }> = [
        { input: { proxyService: "Zrok" }, expected: "Zrok" },
        { input: { proxy_service: null }, expected: null },
        { input: { proxy_service: "" }, expected: "" },
        {
            input: { proxyService: "lan-url", proxy_service: "Zrok" },
            expected: "lan-url"
        },
        {
            input: { proxy_service: "Zrok", proxyService: "lan-url" },
            expected: "lan-url"
        },
        {
            input: { proxyService: null, proxy_service: "lan-url" },
            expected: null
        },
        {
            input: { proxy_service: "lan-url", proxyService: null },
            expected: null
        },
        {
            input: { proxyService: "", proxy_service: "lan-url" },
            expected: ""
        }
    ];

    for (const fixture of fixtures) {
        const { svc, emitted, byName } = setup({
            proxy_service: "stale-legacy-label"
        });
        const response = await executeOperation(
            byName("admin-update-config"),
            { input: fixture.input, credential: "pw", trusted: true },
            ctx,
            auth
        );

        assert.equal(response.status, 200);
        assert.equal(svc.get().proxyService, fixture.expected);
        assert.equal(Object.hasOwn(svc.get(), "proxy_service"), false, "a successful write removes the legacy alias");
        const data = response.data as Record<string, unknown>;
        assert.equal(data.proxyService, fixture.expected);
        assert.equal(Object.hasOwn(data, "proxy_service"), false);
        assertConfigPublicationPairs(emitted, 1);
        const legacyEvent = emitted[0]?.data as Record<string, unknown>;
        assert.equal(legacyEvent.proxy_service, fixture.expected);
        assert.equal(Object.hasOwn(legacyEvent, "proxyService"), false);
        const observable = JSON.stringify({ response, emitted, stored: svc.get() });
        assert.equal(observable.includes("stale-legacy-label"), false, "a valid write retires the old alias");
    }
});

test("admin-update-config rejects malformed proxy values before mixed-field persistence or events", async () => {
    const privateCanary = "ADMIN_PROXY_PRIVATE_CANARY";
    const passwordCanary = "ADMIN_PROXY_PASSWORD_CANARY";
    const fixtures: Array<{ name: string; input: Record<string, unknown> }> = [
        {
            name: "canonical proxy",
            input: { proxyService: 42, password: passwordCanary }
        },
        {
            name: "legacy proxy",
            input: { proxy_service: { marker: privateCanary }, password: passwordCanary }
        },
        {
            name: "legacy-first valid alias cannot hide malformed canonical",
            input: {
                proxy_service: "Zrok",
                proxyService: [privateCanary],
                password: passwordCanary
            }
        },
        {
            name: "canonical-first malformed value cannot be hidden by a valid alias",
            input: {
                proxyService: [privateCanary],
                proxy_service: "Zrok",
                password: passwordCanary
            }
        },
        {
            name: "canonical-first valid value cannot hide a malformed alias",
            input: {
                proxyService: "Zrok",
                proxy_service: { marker: privateCanary },
                password: passwordCanary
            }
        },
        {
            name: "legacy-first malformed alias cannot be hidden by a valid canonical value",
            input: {
                proxy_service: { marker: privateCanary },
                proxyService: "Zrok",
                password: passwordCanary
            }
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
        assert.deepEqual(emitted, [], `${fixture.name}: no config-update event is published`);
        const observable = JSON.stringify({ response, changes, emitted, stored: svc.get() });
        assert.equal(observable.includes(privateCanary), false, `${fixture.name}: proxy input is not reflected`);
        assert.equal(observable.includes(passwordCanary), false, `${fixture.name}: password input is not reflected`);
    }
});

test("admin-update-config canonicalizes safe server-address winners and rejects unsafe winners atomically", async () => {
    function observedSetup(initial: unknown) {
        const logs: string[] = [];
        const logger = createConsoleLogger("admin-server-address-contract-test", {
            level: "trace",
            sink: (_level, line) => logs.push(line)
        });
        const store = new InMemoryConfigStore(initial);
        const effects = { storageEntries: 0, committedWrites: 0, postCommit: 0 };
        const originalSetConfig = store.setConfig.bind(store);
        store.setConfig = async patch => {
            effects.storageEntries += 1;
            const committed = await originalSetConfig(patch);
            effects.committedWrites += 1;
            return committed;
        };
        const bus = new EventBus<ConfigEvents>();
        const changes: Array<Array<{ key: string }>> = [];
        bus.on("config-changed", event => changes.push(event));
        const svc = new ConfigService(store, bus, logger);
        const emitted: Array<{ event: string; data: unknown }> = [];
        const operation = buildAdminOperations({
            configService: svc,
            version: "2.0.0",
            startedAt: 0,
            emit: (event, data) => {
                effects.postCommit += 1;
                emitted.push({ event, data });
            }
        }).find(candidate => candidate.name === "admin-update-config")!;
        return { svc, effects, changes, emitted, logs, logger, operation };
    }

    const safeAliasWinner = "HTTP://192.168.50.12:4321";
    const healthy = observedSetup({
        serverAddress: "https://canonical-before.example.test",
        server_address: "https://legacy-before.example.test"
    });
    const healthyResponse = await executeOperation(
        healthy.operation,
        {
            input: {
                serverAddress: "https://safe-canonical-loser.example.test",
                server_address: safeAliasWinner
            },
            credential: "pw",
            trusted: true
        },
        { logger: healthy.logger },
        auth
    );

    assert.equal(healthyResponse.status, 200, "a safe effective alias write succeeds");
    assert.equal(
        healthy.svc.get().serverAddress,
        safeAliasWinner,
        "the effective alias moves exactly to canonical storage"
    );
    assert.equal(Object.hasOwn(healthy.svc.get(), "server_address"), false, "the persisted alias is retired");
    assert.equal(healthy.effects.storageEntries, 1, "the accepted patch enters storage exactly once");
    assert.equal(healthy.effects.committedWrites, 1, "the accepted patch commits exactly once");
    assert.deepEqual(
        healthy.changes.map(event => event.map(change => change.key).sort()),
        [["serverAddress", "server_address"]],
        "one config event reports only the canonical change and alias deletion"
    );
    const healthyData = healthyResponse.data as Record<string, unknown>;
    assert.equal(healthyData.serverAddress, safeAliasWinner, "the response stays canonical and exact");
    assert.equal(Object.hasOwn(healthyData, "server_address"), false, "the response omits the retired alias");
    assert.equal(healthy.effects.postCommit, 2, "both committed config views publish after commit");
    assert.deepEqual(configUpdateEvents(healthy.emitted), [
        { event: "config-update", data: toLegacyConfigResponse(healthyData) }
    ]);
    assert.equal(
        (healthy.emitted[0]?.data as Record<string, unknown>).server_address,
        safeAliasWinner,
        "the compatibility event uses the fixed legacy spelling"
    );
    assert.equal(Object.hasOwn(healthy.emitted[0]?.data as object, "serverAddress"), false);

    const malformedLoserCanary = "ADMIN_SERVER_ADDRESS_EARLIER_MALFORMED_LOSER_CANARY";
    const malformedLoser = observedSetup({
        serverAddress: "https://before.example.test",
        server_address: "https://legacy-before.example.test"
    });
    const malformedLoserWinner = "http://10.20.30.40:8765";
    const malformedLoserResponse = await executeOperation(
        malformedLoser.operation,
        {
            input: {
                serverAddress: { marker: malformedLoserCanary },
                server_address: malformedLoserWinner
            },
            credential: "pw",
            trusted: true
        },
        { logger: malformedLoser.logger },
        auth
    );

    assert.equal(
        malformedLoserResponse.status,
        200,
        "the generic request boundary keeps its established earlier-malformed-loser behavior"
    );
    assert.equal(malformedLoser.svc.get().serverAddress, malformedLoserWinner, "the later safe alias wins exactly");
    assert.equal(Object.hasOwn(malformedLoser.svc.get(), "server_address"), false, "the alias is retired");
    assert.equal(malformedLoser.effects.storageEntries, 1, "the effective safe value reaches storage once");
    assert.equal(malformedLoser.effects.committedWrites, 1, "the effective safe value commits once");
    assert.deepEqual(
        malformedLoser.changes.map(event => event.map(change => change.key).sort()),
        [["serverAddress", "server_address"]],
        "the accepted compatibility write emits one exact config event"
    );
    assertConfigPublicationPairs(malformedLoser.emitted, 1, "the accepted write publishes both config views");
    const malformedLoserObservable = JSON.stringify({
        response: malformedLoserResponse,
        stored: malformedLoser.svc.get(),
        emitted: malformedLoser.emitted,
        logs: malformedLoser.logs
    });
    assert.equal(
        malformedLoserObservable.includes(malformedLoserCanary),
        false,
        "the discarded malformed loser is not reflected"
    );

    const unsafeWinnerCanary = "ADMIN_SERVER_ADDRESS_UNSAFE_WINNER_CANARY";
    const typeWinnerCanary = "ADMIN_SERVER_ADDRESS_TYPE_WINNER_CANARY";
    const rejectionFixtures: Array<{
        name: string;
        input: Record<string, unknown>;
        canaries: string[];
    }> = [
        {
            name: "later unsafe alias winner",
            input: {
                serverAddress: "https://safe-loser.example.test",
                server_address: `http://${unsafeWinnerCanary}.example.test:1234`,
                password: "ADMIN_SERVER_ADDRESS_UNSAFE_PASSWORD_CANARY"
            },
            canaries: [unsafeWinnerCanary, "ADMIN_SERVER_ADDRESS_UNSAFE_PASSWORD_CANARY"]
        },
        {
            name: "later non-string canonical winner",
            input: {
                server_address: "https://safe-loser.example.test",
                serverAddress: { marker: typeWinnerCanary },
                password: "ADMIN_SERVER_ADDRESS_TYPE_PASSWORD_CANARY"
            },
            canaries: [typeWinnerCanary, "ADMIN_SERVER_ADDRESS_TYPE_PASSWORD_CANARY"]
        }
    ];

    for (const fixture of rejectionFixtures) {
        const rejected = observedSetup({
            password: "before-password",
            serverAddress: "https://before.example.test",
            server_address: "http://historical-public.example.test:1234"
        });
        const before = structuredClone(rejected.svc.get());
        const response = await executeOperation(
            rejected.operation,
            { input: fixture.input, credential: "pw", trusted: true },
            { logger: rejected.logger },
            auth
        );

        assert.equal(response.status, 400, `${fixture.name}: fixed validation status`);
        assert.deepEqual(response.error, {
            message: "configuration patch validation failed",
            type: "validation",
            retryable: false
        });
        assert.equal(
            rejected.effects.storageEntries,
            0,
            `${fixture.name}: validation precedes the Vault/storage boundary`
        );
        assert.equal(rejected.effects.committedWrites, 0, `${fixture.name}: nothing commits`);
        assert.deepEqual(rejected.svc.get(), before, `${fixture.name}: the mixed patch stays atomic`);
        assert.deepEqual(rejected.changes, [], `${fixture.name}: no config event`);
        assert.deepEqual(rejected.emitted, [], `${fixture.name}: no legacy event`);
        assert.equal(rejected.effects.postCommit, 0, `${fixture.name}: no post-commit publication`);
        assert.deepEqual(rejected.logs, [], `${fixture.name}: the fixed validation rejection is not logged`);
        assert.equal(rejected.svc.get().password, "before-password", `${fixture.name}: the password is unchanged`);
        const observable = JSON.stringify({
            response,
            stored: rejected.svc.get(),
            changes: rejected.changes,
            emitted: rejected.emitted,
            logs: rejected.logs
        });
        for (const canary of fixture.canaries) {
            assert.equal(observable.includes(canary), false, `${fixture.name}: private input is not reflected`);
        }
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
            name: "leading-whitespace legacy public HTTP",
            input: { server_address: "  http://public.example.test:1234" }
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
            input: { server_address: "ftp://public.example.test/config" }
        },
        {
            name: "public HTTPS userinfo",
            input: { serverAddress: `https://admin:${credentialCanary}@public.example.test` }
        },
        {
            name: "private HTTP userinfo",
            input: { server_address: `http://admin:${credentialCanary}@192.168.1.5:1234` }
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
            name: "private HTTP through legacy spelling",
            input: { server_address: "HTTP://192.168.1.5:1234" },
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

test("ConfigService validates both server-address aliases and permits an undefined legacy tombstone", async () => {
    const unsafeCanary = "CONFIG_SERVICE_SERVER_ADDRESS_CANARY";
    const mixedPatches = [
        {
            serverAddress: "https://safe.example.test",
            server_address: `https://admin:${unsafeCanary}@public.example.test`
        },
        {
            serverAddress: `http://${unsafeCanary}.public.example.test`,
            server_address: "http://192.168.1.5:1234"
        }
    ];

    for (const patch of mixedPatches) {
        const { svc, bus } = setup({ serverAddress: "https://before.example.test" });
        const before = structuredClone(svc.get());
        const changes: unknown[] = [];
        bus.on("config-changed", event => changes.push(event));

        await assert.rejects(() => svc.update(patch as unknown as Parameters<ConfigService["update"]>[0]), ZodError);

        assert.deepEqual(svc.get(), before, "neither conflicting alias may be persisted");
        assert.deepEqual(changes, [], "a rejected mixed-alias patch must not emit");
    }

    const { svc, bus } = setup({ serverAddress: "https://before.example.test" });
    const changes: unknown[] = [];
    bus.on("config-changed", event => changes.push(event));
    const after = await svc.update({ server_address: undefined } as unknown as Parameters<ConfigService["update"]>[0]);
    assert.equal(after.serverAddress, "https://before.example.test");
    assert.deepEqual(changes, [], "an undefined retired alias is an inert tombstone");
});
